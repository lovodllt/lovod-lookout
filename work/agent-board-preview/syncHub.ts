import { imageReceiver } from './imageRelay.ts';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { sendJsonGet, sendSnapshot } from './httpJson.ts';
import WebSocket, { WebSocketServer } from 'ws';
import {
  boardOrigin, compactSnapshot, limitedBytes, requestTask, sessionLaunchRoute, syncHeartbeat, taskRoute,
  SYNC_DEFLATE, SYNC_MAX_BODY, SYNC_MAX_FRAME, SYNC_ONLINE_MS, SYNC_POLL_MS, SYNC_SOCKET_PATH, TASK_STATUSES, SyncError,
  SYNC_DEVICE_REMOVED, SYNC_HEARTBEAT_MS, SYNC_PAIRING_REJECTED, SYNC_RECONNECTING_MS,
  SESSION_LAUNCH_BODY_LIMIT, SESSION_LAUNCH_HEADER,
  type BoardReply, type BoardRequest, type DeviceStatus,
} from './syncProtocol.ts';
import { limitTimeline, parseTimelineBytes } from './timelineBudget.ts';
import { compactQuotas } from './quotaSnapshot.ts';
import { createDelegations } from './delegations.ts';
import { defaultProjectRoot } from './teamWorkspace.ts';
import { createTeamProjects } from './teamProjects.ts';
import { createSessionMeta, readSessionPatch, sessionMetaId } from './sessionMeta.ts';
import { lookoutBuild } from './buildInfo.mjs';
import type { SessionModelDetails, Snapshot, Step, ToolQuotas } from './types.ts';

const hubBuild = lookoutBuild();
const origin = boardOrigin(process.env.BOARD_SYNC_BOARD);
const port = Number(process.env.BOARD_SYNC_PORT ?? 4781);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('BOARD_SYNC_PORT 无效。');
const viewPort = process.env.BOARD_SYNC_VIEW_PORT ? Number(process.env.BOARD_SYNC_VIEW_PORT) : undefined;
if (viewPort !== undefined && (!Number.isInteger(viewPort) || viewPort < 1 || viewPort > 65535 || viewPort === port)) {
  throw new Error('BOARD_SYNC_VIEW_PORT 需要是与同步端口不同的有效端口。');
}
const owner = process.env.BOARD_SYNC_OWNER?.trim();
function privateOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password || !owner) {
    throw new Error('私网入口需要 HTTPS 地址和 BOARD_SYNC_OWNER。');
  }
  return url;
}
const publicURL = process.env.BOARD_SYNC_URL ? privateOrigin(process.env.BOARD_SYNC_URL) : undefined;
const privateAddresses = [
  ...(publicURL ? [publicURL] : []),
  ...(process.env.BOARD_SYNC_ALIASES ?? '').split(',').map(address => address.trim()).filter(Boolean).map(privateOrigin),
];
const hostName = process.env.BOARD_SYNC_NAME?.trim() || hostname();
const storage = process.env.BOARD_SYNC_STATE || fileURLToPath(new URL('../../logs/sync-devices.json', import.meta.url));
const sessionMeta = createSessionMeta(storage);
const delegations = createDelegations(storage);
const bundle = process.env.BOARD_SYNC_BUNDLE;
const pairTTL = 10 * 60_000;
const devicePattern = /^[\da-f-]{36}$/;

type Registered = { id: string; name: string; secret: string };
type Remote = {
  socket: WebSocket;
  pending: Map<string, { resolve: (reply: BoardReply) => void; reject: (error: Error) => void; part?: ReturnType<typeof imageReceiver> }>;
  heartbeat: ReturnType<typeof syncHeartbeat>;
  receivedSnapshot: boolean;
  snapshotRefresh?: boolean;
};
type Seen = { snapshot: Snapshot; at: number; lastSeen?: number };

function readRegistry() {
  try {
    const devices = JSON.parse(readFileSync(storage, 'utf8')) as Registered[];
    return new Map(devices.map(device => [device.id, device]));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map<string, Registered>();
    throw error;
  }
}
let registered = readRegistry();
const connections = new Map<string, Remote>();
const observed = new Map<string, Seen>();
let pair: { code: string; expiresAt: number } | undefined;

function persist(devices: Map<string, Registered>) {
  mkdirSync(dirname(storage), { recursive: true, mode: 0o700 });
  const temp = storage + '.' + process.pid + '.tmp';
  writeFileSync(temp, JSON.stringify([...devices.values()]), { mode: 0o600 });
  renameSync(temp, storage);
  registered = devices;
}

const secretHash = (secret: string) => createHash('sha256').update(secret).digest('hex');
function matches(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function online(id: string) {
  const seen = observed.get(id);
  if (id === 'local') return !!seen && Date.now() - seen.at < SYNC_ONLINE_MS;
  const link = connections.get(id);
  return !!seen && !!link?.receivedSnapshot && link.socket.readyState === WebSocket.OPEN;
}

function deviceList(): DeviceStatus[] {
  const now = Date.now();
  return [{ id: 'local', name: hostName }, ...registered.values()].map(({ id, name }) => {
    const seen = observed.get(id);
    const lastSeen = seen?.lastSeen ?? seen?.at;
    const isOnline = online(id);
    const reconnecting = !isOnline && lastSeen !== undefined && now - lastSeen < SYNC_RECONNECTING_MS;
    const stale = isOnline && !!seen && now - seen.at >= SYNC_ONLINE_MS;
    const link = connections.get(id);
    return { id, name, local: id === 'local', online: isOnline, lastSeen, stale: stale || undefined, reconnecting: reconnecting || undefined,
      collectorBuild: seen?.snapshot.collectorBuild, connectorBuild: seen?.snapshot.connectorBuild,
      awaitingSnapshot: link?.socket.readyState === WebSocket.OPEN && !link.receivedSnapshot || undefined,
      launchers: isOnline ? seen?.snapshot.launchers : undefined };
  });
}

function address(request: IncomingMessage) {
  const host = request.headers.host?.toLowerCase();
  if (!host) return;
  const local = /^(?:lovod-lookout\.localhost|localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
  if (local && !request.headers['x-forwarded-for'] && !request.headers['x-forwarded-proto'] && !request.headers['tailscale-user-login']) {
    return 'http://' + host;
  }
  const privateURL = privateAddresses.find(url => host === url.host || (!url.port && host === url.hostname + ':443'));
  return privateURL?.origin;
}

function browserAllowed(request: IncomingMessage, incoming: string) {
  return incoming.startsWith('http:') || (owner && request.headers['tailscale-user-login'] === owner);
}

function headers(response: ServerResponse) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('X-Frame-Options', 'DENY');
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function mutation(request: IncomingMessage, incoming: string, header: string, expected: string) {
  if (request.method !== 'POST' || request.headers.origin !== incoming
    || !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')
    || request.headers[header] !== expected) throw new SyncError(403, '请在同步看板内操作。');
}

function aggregate() {
  const devices = deviceList().map(device => ({
    ...device, quotas: device.online ? compactQuotas(observed.get(device.id)?.snapshot.quotas) : undefined,
  }));
  const quotas = devices.reduceRight<ToolQuotas>((merged, device) => Object.assign(merged, device.quotas), {});
  const tools = new Map<string, Snapshot['tools'][number]>();
  const tasks = devices.flatMap(device => {
    const snapshot = observed.get(device.id)?.snapshot;
    if (!snapshot) return [];
    for (const tool of snapshot.tools) {
      const current = tools.get(tool.id);
      if (current) current.surfaces = [...new Set([...current.surfaces, ...tool.surfaces])];
      else tools.set(tool.id, { ...tool, counts: Object.fromEntries(TASK_STATUSES.map(status => [status, 0])) as typeof tool.counts });
    }
    return snapshot.tasks.map(task => ({
      ...task, id: device.id + '|' + task.id, attachedTo: task.attachedTo ? device.id + '|' + task.attachedTo : undefined,
      deviceId: device.id, deviceName: device.name, deviceOnline: device.online, deviceReconnecting: device.reconnecting,
      deviceDataStale: device.stale,
    }));
  });
  tasks.sort((left, right) => Number(right.deviceOnline) - Number(left.deviceOnline)
    || TASK_STATUSES.indexOf(left.status) - TASK_STATUSES.indexOf(right.status) || right.updatedAt - left.updatedAt);
  for (const task of tasks) {
    const tool = tools.get(task.tool);
    if (tool) tool.counts[task.status]++;
  }
  return {
    generatedAt: Date.now(), hubBuild, devices, tasks, tools: [...tools.values()],
    quotas: Object.keys(quotas).length ? quotas : undefined,
    summarizer: observed.get('local')?.snapshot.summarizer ?? { mode: 'rules' },
  };
}

async function serveSnapshot(request: IncomingMessage, response: ServerResponse, readOnly: boolean) {
  const aggregateData = aggregate();
  const labeled = readOnly ? undefined : sessionMeta.snapshot(aggregateData.tasks);
  const snapshot = labeled ? { ...aggregateData, ...labeled, capabilities: { ...labeled.capabilities, delegations: true, teams: true } }
    : { ...aggregateData, readOnly: true };
  await sendSnapshot(request, response, snapshot);
}

function splitId(id: string) {
  const separator = id.indexOf('|');
  if (separator < 0) return { device: 'local', native: id };
  return { device: id.slice(0, separator), native: id.slice(separator + 1) };
}

function remoteRequest(device: string, request: BoardRequest, signal?: AbortSignal) {
  const remote = connections.get(device);
  if (!remote || !online(device)) throw new SyncError(503, '这台电脑离线。');
  return new Promise<BoardReply>((resolve, reject) => {
    const id = randomUUID();
    const done = (error?: Error, reply?: BoardReply) => {
      clearTimeout(timer);
      remote.pending.delete(id);
      signal?.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve(reply!);
    };
    const aborted = () => done(new SyncError(504, '未收到这台电脑的回执。'));
    const imageParts = request.method === 'GET' && request.path.includes('/chat-image?');
    const timer = setTimeout(aborted, imageParts ? 110_000 : 13_500);
    remote.pending.set(id, { resolve: reply => done(undefined, reply), reject: done, part:imageParts ? imageReceiver() : undefined });
    signal?.addEventListener('abort', aborted, { once: true });
    remote.socket.send(JSON.stringify({ type: 'request', id, request, imageParts:imageParts || undefined }), error => {
      if (error) done(new SyncError(503, '设备连接已中断。'));
    });
  });
}

function rewriteChatImages(data: unknown, native: string, visibleId: string) {
  const value = data as { conversation?: { images?: (string | null)[] }[]; conversationClipped?: boolean; previousCursor?: string; modelDetails?: SessionModelDetails };
  const original = '/api/v2/tasks/' + encodeURIComponent(native) + '/chat-image?';
  const revised = '/api/v2/tasks/' + encodeURIComponent(visibleId) + '/chat-image?';
  if (Array.isArray(value?.conversation)) {
    for (const entry of value.conversation) if (Array.isArray(entry.images)) {
      entry.images = entry.images.map(image => typeof image === 'string' && image.startsWith(original) ? revised + image.slice(original.length) : null);
    }
  }
  return value;
}

async function forwardSessionLaunch(request: IncomingMessage, response: ServerResponse, url: URL, incoming: string) {
  const route = sessionLaunchRoute(url.pathname + url.search);
  if (!route) return false;
  if (!online(route.device)) throw new SyncError(503, '这台电脑离线。');
  if (request.method !== 'GET' && request.method !== 'POST') throw new SyncError(405, '此操作不支持当前请求。');
  const readingReceipt = request.method === 'GET' && url.searchParams.has('requestId');
  if (!readingReceipt && !observed.get(route.device)?.snapshot.launchers?.includes(route.tool)) {
    throw new SyncError(409, '这台电脑暂不支持从看板启动此工具。');
  }
  let raw: string | undefined;
  if (request.method === 'POST') {
    mutation(request, incoming, 'x-agent-lookout-action', SESSION_LAUNCH_HEADER);
    raw = (await limitedBytes(request.iterator({ destroyOnReturn: false }), SESSION_LAUNCH_BODY_LIMIT)).toString('utf8');
  }
  const send: BoardRequest = { path: '/api/v2/session-launch/local/' + route.tool + route.search, method: request.method, body: raw };
  const controller = new AbortController();
  response.on('close', () => controller.abort());
  const reply = route.device === 'local' ? await requestTask(origin, send, controller.signal) : await remoteRequest(route.device, send, controller.signal);
  const data = JSON.parse(Buffer.from(reply.body, 'base64').toString('utf8'));
  if (typeof data?.taskId === 'string') data.taskId = route.device + '|' + data.taskId;
  json(response, reply.status, data);
  return true;
}

async function forwardTask(request: IncomingMessage, response: ServerResponse, url: URL, incoming: string, readOnly: boolean) {
  const route = taskRoute(url.pathname + url.search);
  if (!route) return false;
  const { device, native } = splitId(route.id);
  const timelineBytes = route.detail === 'timeline' && device !== 'local' ? parseTimelineBytes(url.searchParams.get('maxBytes')) : null;
  if (timelineBytes === undefined) throw new SyncError(400, '无效的执行记录长度上限。');
  const target = observed.get(device)?.snapshot.tasks.find(task => task.id === native);
  if (!target) throw new SyncError(404, '设备上找不到这条会话。');
  if (!online(device)) throw new SyncError(503, '这台电脑离线。');
  if (request.method !== 'GET' && (request.method !== 'POST' || route.detail !== 'messages')) throw new SyncError(405, '此操作不支持当前请求。');
  let raw: string | undefined;
  if (request.method === 'POST') {
    mutation(request, incoming, 'x-agent-lookout-action', 'board-session-message');
    raw = (await limitedBytes(request.iterator({ destroyOnReturn: false }), SYNC_MAX_BODY)).toString('utf8');
  }
  const send: BoardRequest = {
    path: '/api/v2/tasks/' + encodeURIComponent(native) + '/' + route.detail + route.search,
    method: request.method, body: raw,
  };
  const controller = new AbortController();
  response.on('close', () => controller.abort());
  const reply = device === 'local' ? await requestTask(origin, send, controller.signal) : await remoteRequest(device, send, controller.signal);
  const body = Buffer.from(reply.body, 'base64');
  if (timelineBytes !== null && reply.status === 200) {
    const data = JSON.parse(body.toString('utf8')) as { steps?: Step[]; limitedByLength?: boolean; truncated?: boolean };
    if (!Array.isArray(data.steps)) throw new SyncError(502, '远端执行记录格式不完整。');
    const limited = limitTimeline(data.steps, timelineBytes);
    await sendJsonGet(request, response, { ...data, steps: limited.steps, limitedByLength: data.limitedByLength || limited.limitedByLength,
      truncated: data.truncated || limited.limitedByLength });
  } else if (route.detail === 'messages' && request.method === 'GET' && reply.status === 200) {
    const data = rewriteChatImages(JSON.parse(body.toString('utf8')), native, route.id);
    await sendJsonGet(request, response, readOnly ? {
      conversation: data.conversation,
      conversationClipped: data.conversationClipped,
      previousCursor: data.previousCursor,
      modelDetails: data.modelDetails,
      messages: [], reason: '当前入口仅支持查看。',
    } : data);
  } else if (route.detail === 'timeline' && reply.status === 200) {
    await sendJsonGet(request, response, body, true);
  } else {
    const type = route.detail === 'chat-image' && /^image\/(png|jpeg|gif|webp)$/i.test(reply.type)
      ? reply.type : 'application/json; charset=utf-8';
    response.writeHead(reply.status, { 'Content-Type': type });
    response.end(body);
  }
  return true;
}

async function localFile(request: IncomingMessage, response: ServerResponse, path: string, incoming: string) {
  const settings = /^\/api\/v2\/settings\/summarizer(?:\/(models|test))?$/.test(path);
  if (!settings && (request.method !== 'GET' || path.startsWith('/api/'))) throw new SyncError(404, '页面不存在。');
  const relay: Record<string, string> = {};
  let body: string | undefined;
  if (request.method === 'POST') {
    mutation(request, incoming, 'x-board-settings', '1');
    Object.assign(relay, { Origin: origin, 'X-Board-Settings': '1', 'Content-Type': 'application/json' });
    body = (await limitedBytes(request.iterator({ destroyOnReturn: false }), 16 * 1024)).toString('utf8');
  }
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new SyncError(404, '页面不存在。');
  const result = await fetch(url, { method: request.method, headers: relay, body, redirect: 'error', signal: AbortSignal.timeout(13_000) });
  response.writeHead(result.status, {
    'Content-Type': path === '/manifest.webmanifest' && result.ok
      ? 'application/manifest+json' : result.headers.get('content-type') || 'application/octet-stream',
  });
  if (result.body) await pipeline(Readable.fromWeb(result.body as any), response);
  else response.end();
}

async function serve(request: IncomingMessage, response: ServerResponse, viewHost?: string) {
  headers(response);
  const readOnly = viewHost !== undefined;
  const incoming = viewHost ? 'http://' + viewHost : address(request);
  if (!incoming || (viewHost ? request.headers.host !== viewHost : !browserAllowed(request, incoming))) {
    json(response, 403, { error: '请从已配置的入口打开看板。' }); return;
  }
  try {
    const path = request.url ?? '/';
    const url = new URL(path, 'http://127.0.0.1');
    if (!path.startsWith('/') || url.host !== '127.0.0.1') throw new SyncError(404, '页面不存在。');
    if (url.pathname.startsWith('/api/') && request.headers['sec-fetch-site'] === 'cross-site') throw new SyncError(403, '请在同步看板内操作。');
    if (readOnly && request.method !== 'GET') throw new SyncError(405, '当前入口仅支持查看。');
    if (url.pathname === '/api/v2/snapshot' && request.method === 'GET') {
      await serveSnapshot(request, response, readOnly); return;
    }
    if (readOnly) {
      if (await forwardTask(request, response, url, incoming, true)) return;
      if (url.pathname !== '/' && !/^\/(?:manifest\.webmanifest|board-(?:192|512)\.png|(?:assets|tool-icons)\/[\w.-]+)$/.test(url.pathname)) {
        throw new SyncError(404, '页面不存在。');
      }
      await localFile(request, response, url.pathname, incoming); return;
    }
    if (publicURL && incoming.startsWith('https:') && incoming !== publicURL.origin
      && request.method === 'GET' && url.pathname === '/') {
      response.writeHead(307, { Location: publicURL.origin + '/' + url.search });
      response.end();
      return;
    }
    if (url.pathname === '/api/sync/devices' && request.method === 'GET') {
      json(response, 200, { hubBuild, devices: deviceList(), url: publicURL?.origin ?? incoming, bundle: bundle ? '/api/sync/download' : undefined }); return;
    }
    if (url.pathname === '/api/sync/download' && request.method === 'GET' && bundle) {
      const size = (await stat(bundle)).size;
      response.writeHead(200, {
        'Content-Type': 'application/zip', 'Content-Length': size,
        'Content-Disposition': 'attachment; filename="lovod-lookout-computer.zip"',
      });
      await pipeline(createReadStream(bundle), response);
      return;
    }
    if (url.pathname === '/api/sync/pair') {
      mutation(request, incoming, 'x-board-sync', '1');
      await limitedBytes(request.iterator({ destroyOnReturn: false }), 1024);
      pair = { code: randomBytes(6).toString('hex').toUpperCase(), expiresAt: Date.now() + pairTTL };
      json(response, 200, { ...pair, url: publicURL?.origin ?? incoming }); return;
    }
    const remove = /^\/api\/sync\/devices\/([^/]+)\/remove$/.exec(url.pathname);
    if (remove) {
      mutation(request, incoming, 'x-board-sync', '1');
      await limitedBytes(request.iterator({ destroyOnReturn: false }), 1024);
      const next = new Map(registered);
      if (!next.delete(remove[1])) throw new SyncError(404, '找不到这台配对电脑。');
      persist(next);
      observed.delete(remove[1]);
      connections.get(remove[1])?.socket.close(1008, SYNC_DEVICE_REMOVED);
      json(response, 200, { devices: deviceList() }); return;
    }
    if (url.pathname.startsWith('/api/v2/delegations/teams')) {
      const result = await teams.handle(request, url, incoming);
      if (request.method === 'GET') await sendJsonGet(request, response, result);
      else json(response, 200, result);
      return;
    }
    if (url.pathname.startsWith('/api/v2/delegations')) {
      const result = await delegations.handle(request, url, incoming, {
        tasks: aggregate().tasks,
        transfer: (device, call) => device === 'local' ? requestTask(origin, call) : remoteRequest(device, call),
      });
      if (request.method === 'GET') await sendJsonGet(request, response, result);
      else json(response, 200, result);
      return;
    }
    const metaId = sessionMetaId(url);
    if (metaId !== undefined) {
      const patch = await readSessionPatch(request, incoming);
      const { device, native } = splitId(metaId);
      if (!observed.get(device)?.snapshot.tasks.some(task => task.id === native)) throw new SyncError(404, '设备上找不到这条会话。');
      json(response, 200, { meta: sessionMeta.save(device + '|' + native, patch) });
      return;
    }
    if (await forwardSessionLaunch(request, response, url, incoming)) return;
    if (await forwardTask(request, response, url, incoming, false)) return;
    await localFile(request, response, url.pathname, incoming);
  } catch (error) {
    if (response.headersSent) { response.end(); return; }
    if (error instanceof SyncError) json(response, error.status, { error: error.message });
    else json(response, 502, { error: '同步服务暂时无法读取设备响应。' });
  }
}

const teams = createTeamProjects(join(dirname(storage), 'teams-hub.sqlite'), {
  projectRoot: defaultProjectRoot(),
  tasks: () => aggregate().tasks,
  exchange(id, query, body) {
    const { device, native } = splitId(id);
    const call: BoardRequest = { method: body ? 'POST' : 'GET', path: '/api/v2/tasks/' + encodeURIComponent(native) + '/messages' + query, body };
    return device === 'local' ? requestTask(origin, call) : remoteRequest(device, call);
  },
});
const server = createServer((request, response) => void serve(request, response));
const websocket = new WebSocketServer({ noServer: true, maxPayload: SYNC_MAX_FRAME, perMessageDeflate: SYNC_DEFLATE });
server.on('upgrade', (request, socket, head) => {
  const incoming = address(request);
  if (!incoming || request.url !== SYNC_SOCKET_PATH || (request.headers.origin && request.headers.origin !== incoming)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  websocket.handleUpgrade(request, socket, head, ws => websocket.emit('connection', ws));
});

websocket.on('connection', ws => {
  let device: Registered | undefined;
  const link: Remote = { socket: ws, pending: new Map(), heartbeat: syncHeartbeat(), receivedSnapshot: false };
  const expiry = setTimeout(() => ws.close(1008, 'Pairing required'), 3500);
  ws.on('pong', () => {
    link.heartbeat.pong();
    if (!device || !link.receivedSnapshot || connections.get(device.id) !== link) return;
    const seen = observed.get(device.id);
    if (seen) seen.lastSeen = Date.now();
  });
  ws.on('error', () => ws.terminate());
  ws.on('message', raw => {
    try {
      const message = JSON.parse(raw.toString());
      if (!device) {
        if (message?.type !== 'hello') { ws.close(1008, 'Pairing required'); return; }
        const name = typeof message.name === 'string' ? message.name.trim().slice(0, 60) : '';
        const key = message.id && typeof message.id === 'string' && devicePattern.test(message.id) ? registered.get(message.id) : undefined;
        let newSecret: string | undefined;
        if (key && typeof message.secret === 'string' && message.secret.length === 64 && matches(key.secret, secretHash(message.secret))) {
          device = key;
        } else if (!message.id && name && pair && Date.now() < pair.expiresAt && typeof message.code === 'string' && matches(pair.code, message.code.trim().toUpperCase())) {
          newSecret = randomBytes(32).toString('hex');
          device = { id: randomUUID(), name, secret: secretHash(newSecret) };
          persist(new Map(registered).set(device.id, device));
          pair = undefined;
        } else {
          ws.close(1008, SYNC_PAIRING_REJECTED);
          return;
        }
        clearTimeout(expiry);
        connections.get(device.id)?.socket.close(4009, 'Device session replaced');
        connections.set(device.id, link);
        link.snapshotRefresh = message.snapshotRefresh === true;
        ws.send(JSON.stringify({ type: 'welcome', id: device.id, secret: newSecret, snapshotRefresh: link.snapshotRefresh || undefined }), { compress: false });
        return;
      }
      if (!registered.has(device.id)) { ws.close(1008, SYNC_DEVICE_REMOVED); return; }
      if (connections.get(device.id) !== link) { ws.close(4009, 'Device session replaced'); return; }
      if (message.type === 'snapshot') {
        observed.set(device.id, { snapshot: compactSnapshot(message.snapshot), at: Date.now() });
        link.receivedSnapshot = true;
      }
      if (message.type === 'snapshot-fresh' && link.snapshotRefresh && link.receivedSnapshot) {
        const seen = observed.get(device.id);
        if (seen) seen.lastSeen = seen.at = Date.now();
      }
      if (message.type === 'image-part' && typeof message.id === 'string') {
        const pending = link.pending.get(message.id);
        if (!pending?.part) return;
        const part = pending.part(message);
        if (part === undefined) pending.reject(new SyncError(502,'图片分块不完整。'));
        else if (typeof part === 'number') ws.send(JSON.stringify({ type:'image-next',id:message.id,offset:part }));
        else pending.resolve(part);
        return;
      }
      if (message.type === 'reply' && typeof message.id === 'string') {
        const reply = message.reply as BoardReply | undefined;
        if (reply && Number.isInteger(reply.status) && reply.status >= 200 && reply.status <= 599
          && typeof reply.type === 'string' && typeof reply.body === 'string') link.pending.get(message.id)?.resolve(reply);
      }
    } catch {
      ws.close(1008, 'Invalid device message');
    }
  });
  ws.on('close', () => {
    clearTimeout(expiry);
    if (device && connections.get(device.id) === link) connections.delete(device.id);
    for (const pending of link.pending.values()) pending.reject(new SyncError(503, '设备连接已中断。'));
  });
});

setInterval(() => {
  for (const link of connections.values()) {
    if (link.socket.readyState !== WebSocket.OPEN) continue;
    if (link.heartbeat.canPing()) link.socket.ping();
    else link.socket.terminate();
  }
}, SYNC_HEARTBEAT_MS).unref();

let localRevision: string | undefined;
async function refreshLocal() {
  try {
    const previous = observed.get('local');
    const headers: Record<string, string> = { 'Accept-Encoding': 'identity' };
    if (previous && localRevision) headers['If-None-Match'] = localRevision;
    const result = await fetch(origin + '/api/v2/snapshot', { headers, signal: AbortSignal.timeout(3000) });
    if (result.status === 304 && previous && localRevision) previous.at = Date.now();
    else if (result.ok) {
      observed.set('local', { snapshot: compactSnapshot(await result.json()), at: Date.now() });
      localRevision = result.headers.get('etag') ?? undefined;
    }
  } catch { /* Keep the last snapshot while the local board restarts. */ }
  setTimeout(refreshLocal, SYNC_POLL_MS).unref();
}
void refreshLocal();
server.listen(port, '127.0.0.1', () => {
  const bound = server.address();
  if (bound && typeof bound !== 'string') console.log('lovod-lookout 同步服务 http://127.0.0.1:' + bound.port);
});
if (viewPort !== undefined) {
  const viewHost = '127.0.0.1:' + viewPort;
  const viewServer = createServer((request, response) => void serve(request, response, viewHost));
  viewServer.listen(viewPort, '127.0.0.1', () => console.log('lovod-lookout 只读入口 http://' + viewHost));
}
