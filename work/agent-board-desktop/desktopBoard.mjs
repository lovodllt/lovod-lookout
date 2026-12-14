import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { readSyncSnapshot, snapshotTimesHeader, SyncResponseError, syncFailureMessage } from './snapshotFetch.mjs';
import { defaultProjectRoot } from '../agent-board-preview/teamWorkspace.ts';
import { createTeamProjects } from '../agent-board-preview/teamProjects.ts';
import { requestTask, SyncError } from '../agent-board-preview/syncProtocol.ts';
import { sendJsonGet } from '../agent-board-preview/httpJson.ts';

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function requestDeadline(ms, clientSignal) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
  timer.unref();
  return {
    signal: clientSignal ? AbortSignal.any([clientSignal, deadline.signal]) : deadline.signal,
    expired: () => deadline.signal.aborted,
    clear: () => clearTimeout(timer),
  };
}

const frontendTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
};

async function serveFrontend(root, pathname, method, response) {
  const filename = pathname === '/' ? 'index.html' : pathname.slice(1);
  const type = Object.hasOwn(frontendTypes, extname(filename)) && frontendTypes[extname(filename)];
  const file = type && /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.[a-z0-9]+$/.test(filename)
    && await readFile(join(root, filename)).catch(() => undefined);
  if (!file) { json(response, 404, { error: '页面不存在。' }); return; }
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': file.length });
  response.end(method === 'HEAD' ? undefined : file);
}

const reconnectGrace = 30_000;

function combine(snapshot, connection, synced) {
  const remote = synced.snapshot;
  const syncStatus = synced.lastSeen !== undefined && Date.now() - synced.lastSeen >= reconnectGrace
    ? 'offline' : synced.status;
  const online = syncStatus === 'online';
  const reconnecting = syncStatus === 'reconnecting';
  const recent = online || reconnecting;
  const device = remote?.devices.find(item => item.id === connection.id)
    ?? { id: connection.id, name: hostname(), local: false };
  const devices = [...(remote?.devices.filter(item => item.id !== device.id) ?? []).map(item => ({
    ...item, online: online && item.online,
    reconnecting: ((reconnecting && item.online) || (recent && item.reconnecting)) || undefined,
    quotas: online && item.online ? item.quotas : undefined,
    launchers: online && item.online ? item.launchers : undefined,
  })), { ...device, online: true, reconnecting: undefined, stale: undefined, quotas: snapshot.quotas, launchers: snapshot.launchers,
    collectorBuild: snapshot.collectorBuild, syncReportOnline: online ? device.online ?? false : undefined }];
  const quotas = Object.assign({}, ...devices.map(item => item.quotas));
  // A paired desktop displays its own live collector, but the hub owns the shared labels.
  const shared = remote?.capabilities?.sessionMeta;
  const localMeta = new Map(remote?.tasks.filter(task => task.deviceId === device.id).map(task => [task.id, task.meta]));
  const tasks = [
    ...snapshot.tasks.map(task => ({ ...task, deviceId: device.id, deviceName: device.name, deviceOnline: true,
      meta: shared ? localMeta.get(device.id + '|' + task.id) : task.meta })),
    ...(remote?.tasks.filter(task => task.deviceId !== device.id) ?? []).map(task => ({
      ...task, deviceOnline: online && task.deviceOnline !== false,
      deviceReconnecting: ((reconnecting && task.deviceOnline !== false) || (recent && task.deviceReconnecting)) || undefined,
    })),
  ];
  const tools = new Map(snapshot.tools.map(tool => [tool.id, tool]));
  for (const tool of remote?.tools ?? []) {
    const local = tools.get(tool.id);
    tools.set(tool.id, local ? { ...local, surfaces: [...new Set([...local.surfaces, ...tool.surfaces])] } : tool);
  }
  return { ...snapshot, devices, tasks, capabilities: { ...snapshot.capabilities, sessionMeta: !!shared && online,
    delegations: !!remote?.capabilities?.delegations && online, teams: !!remote?.capabilities?.teams && online }, tools: [...tools.values()],
    quotas: Object.keys(quotas).length ? quotas : undefined, syncStatus, syncLastSeen: synced.lastSeen,
    hubBuild: remote?.hubBuild, syncIssue: synced.issue };
}

async function preferredPort(file) {
  try {
    const { port } = JSON.parse(await readFile(file, 'utf8'));
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
  } catch { /* First launch or unreadable preference. */ }
  return 0;
}

async function rememberPort(file, port) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify({ port }), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    console.warn('[desktop-board] 无法保存桌面端口，下次启动可能会更换地址。');
  }
}

export async function openDesktopBoard(collector, paired, request = fetch, { hub, frontend, stateDirectory, projectRoot = defaultProjectRoot(), requestTimeout = 20_000 } = {}) {
  let origin;
  let state;
  let localTeams;
  let binding;

  // A desktop-owned project keeps running with an older hub. Never hand it to another pairing.
  function teamsFor(connection) {
    if (!stateDirectory || hub || !connection) return;
    const key = createHash('sha256').update(JSON.stringify([connection.origin, connection.id])).digest('hex');
    if (binding === key) return localTeams;
    localTeams?.close();
    binding = key;
    function ensureBound() {
      const current = paired();
      if (current?.id !== connection.id || current?.origin !== connection.origin) throw new SyncError(409, '配对已变化。');
    }
    localTeams = createTeamProjects(join(stateDirectory, 'teams-' + key + '.sqlite'), {
      projectRoot,
      async tasks() {
        ensureBound();
        const synced = refresh(connection);
        const result = await request(collector + '/api/v2/snapshot', { redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (!result.ok) throw new SyncError(503, '本机会话暂不可用。');
        return combine(await result.json(), connection, synced).tasks.map(t =>
          t.deviceId === connection.id ? { ...t, id: connection.id + '|' + t.id } : t);
      },
      exchange(id, query, body) {
        ensureBound();
        const own = id.startsWith(connection.id + '|');
        const task = own ? id.slice(connection.id.length + 1) : id;
        return requestTask(own ? collector : connection.origin, {
          path: '/api/v2/tasks/' + encodeURIComponent(task) + '/messages' + query, method: body ? 'POST' : 'GET', body,
        });
      },
    });
    return localTeams;
  }

  function refresh(connection) {
    if (state?.origin !== connection.origin || state?.id !== connection.id) {
      state = { ...connection, status: 'connecting', attemptedAt: 0 };
    }
    const current = state;
    if (!current.pending && Date.now() - current.attemptedAt >= 2200) {
      current.attemptedAt = Date.now();
      current.pending = (async () => {
        const deadline = requestDeadline(10_000);
        try {
          const { snapshot, etag } = await readSyncSnapshot(headers => request(current.origin + '/api/v2/snapshot', {
            headers, redirect: 'error', signal: deadline.signal,
          }), current.snapshot && current);
          if (!Array.isArray(snapshot.devices)) throw new SyncResponseError();
          current.snapshot = snapshot;
          current.etag = etag;
          current.lastSeen = Date.now();
          current.status = 'online';
          current.issue = undefined;
        } catch (error) {
          current.status = current.snapshot ? 'reconnecting' : 'offline';
          current.issue = syncFailureMessage(error);
        } finally {
          deadline.clear();
          current.pending = undefined;
        }
      })();
    }
    return current;
  }

  const server = createServer(async (incoming, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const client = new AbortController();
    response.once('close', () => {
      if (!response.writableFinished) client.abort();
    });
    let deadline;
    let failure = '看板暂时无法读取任务。';
    try {
      const path = incoming.url ?? '/';
      const url = new URL(path, origin);
      if (incoming.headers.host !== new URL(origin).host || !path.startsWith('/') || url.origin !== origin
        || incoming.headers['sec-fetch-site'] === 'cross-site') {
        json(response, 403, { error: '请在桌面看板内操作。' });
        return;
      }
      const meta = incoming.method === 'PATCH' && /^\/api\/v2\/tasks\/[^/]+\/meta$/.test(url.pathname);
      const write = incoming.method === 'POST' || meta;
      if ((write && incoming.headers.origin !== origin) || (!write && incoming.method !== 'GET' && incoming.method !== 'HEAD')) {
        json(response, 403, { error: '请在桌面看板内操作。' });
        return;
      }
      if (hub && !url.pathname.startsWith('/api/')) {
        if (write) json(response, 404, { error: '页面不存在。' });
        else await serveFrontend(frontend, url.pathname, incoming.method, response);
        return;
      }
      const connection = paired();
      if (url.pathname === '/api/v2/teams' || url.pathname.startsWith('/api/v2/teams/')) {
        const teams = teamsFor(connection);
        if (!teams) { json(response, 404, { error: '本机托管不可用。' }); return; }
        const result = await teams.handle(incoming, url, origin);
        if (write) json(response, 200, result);
        else await sendJsonGet(incoming, response, result);
        return;
      }
      if (!hub && incoming.method === 'GET' && url.pathname === '/api/v2/snapshot' && connection) {
        const synced = refresh(connection);
        deadline = requestDeadline(8000, client.signal);
        const result = await request(collector + '/api/v2/snapshot', {
          redirect: 'error', signal: deadline.signal,
        });
        if (!result.ok) throw new Error('Local collector is unavailable');
        const data = combine(await result.json(), connection, synced);
        if (teamsFor(connection)) data.capabilities.localTeams = true;
        json(response, 200, data);
        return;
      }
      const taskId = /^\/api\/v2\/tasks\/([^/]+)\//.exec(url.pathname)?.[1];
      const launchTarget = /^\/api\/v2\/session-launch\/([^/]+)\/(codex|gemini|claude|dsh)$/.exec(url.pathname);
      const localLaunch = !hub && launchTarget && launchTarget[1] === (connection?.id ?? 'local');
      const pairedMeta = meta && !hub && connection && taskId && !decodeURIComponent(taskId).includes('|');
      const collaboration = url.pathname === '/api/v2/delegations' || url.pathname.startsWith('/api/v2/delegations/');
      const remote = (collaboration && !!connection) || pairedMeta || url.pathname.startsWith('/api/sync/') || (taskId && decodeURIComponent(taskId).includes('|')) || (launchTarget && !localLaunch);
      const destination = hub ?? (remote ? connection?.origin : collector);
      failure = remote ? '同步主机暂时不可用。' : '本机看板暂时不可用。';
      if (!destination) { json(response, 503, { error: failure }); return; }
      const headers = {};
      if (write) {
        headers.Origin = destination;
        headers['Sec-Fetch-Site'] = 'same-origin';
        for (const name of ['content-type', 'x-agent-lookout-action', 'x-board-settings', 'x-board-sync']) {
          if (typeof incoming.headers[name] === 'string') headers[name] = incoming.headers[name];
        }
      }
      const snapshot = incoming.method === 'GET' && url.pathname === '/api/v2/snapshot';
      const conditional = snapshot || (collaboration && incoming.method === 'GET') || (incoming.method === 'GET' && /^\/api\/v2\/tasks\/[^/]+\/(timeline|messages)$/.test(url.pathname));
      if (conditional && typeof incoming.headers['if-none-match'] === 'string') headers['If-None-Match'] = incoming.headers['if-none-match'];
      const image = incoming.method === 'GET' && url.pathname.endsWith('/chat-image');
      deadline = requestDeadline(image ? Math.max(115_000,requestTimeout) : requestTimeout, client.signal);
      const forwardedPath = pairedMeta ? '/api/v2/tasks/' + encodeURIComponent(connection.id + '|' + decodeURIComponent(taskId)) + '/meta'
        : localLaunch ? '/api/v2/session-launch/local/' + launchTarget[2] : url.pathname;
      const result = await request(destination + forwardedPath + url.search, {
        method: incoming.method, headers, redirect: 'error', signal: deadline.signal,
        // Keep fetch cancellation on the stream adapter instead of its async-iterator wrapper.
        ...(write ? {
          body: Readable.toWeb(incoming, { strategy: { highWaterMark: incoming.readableHighWaterMark, size: chunk => chunk.length } }),
          duplex: 'half',
        } : {}),
      });
      for (const name of ['content-type', 'content-disposition']) {
        const value = result.headers.get(name);
        if (value) response.setHeader(name, value);
      }
      if (conditional) for (const name of ['etag', snapshotTimesHeader]) {
        const value = result.headers.get(name);
        if (value) response.setHeader(name, value);
      }
      response.writeHead(result.status);
      if (result.body) await pipeline(Readable.fromWeb(result.body), response);
      else response.end();
    } catch (error) {
      if (!response.headersSent && error instanceof SyncError) { json(response, error.status, { error: error.message }); return; }
      const timedOut = deadline?.expired();
      if (timedOut) console.warn('[desktop-board] ' + (response.headersSent ? '接收上游响应时超时' : '等待上游响应时超时'));
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.destroy();
      else json(response, timedOut ? 504 : 502, { error: timedOut ? '看板请求超时，请重试。' : failure });
    } finally {
      deadline?.clear();
    }
  });
  const file = stateDirectory && join(stateDirectory, 'desktop-port.json');
  const preferred = file ? await preferredPort(file) : 0;
  async function listen(port) {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  }
  try { await listen(preferred); }
  catch (error) {
    if (!preferred || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    await listen(0);
  }
  // Only our own successful bind determines the window origin, never the preference itself.
  const { port } = server.address();
  origin = 'http://127.0.0.1:' + port;
  if (file && port !== preferred) await rememberPort(file, port);
  teamsFor(paired());
  return { origin, close: () => { localTeams?.close(); server.closeAllConnections(); server.close(); } };
}
