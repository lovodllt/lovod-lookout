import { imageSender } from './imageRelay.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { Duplex } from 'node:stream';
import { connect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { lookoutBuild } from './buildInfo.mjs';
import {
  boardOrigin, canMigrateSyncUrl, compactSnapshot, DEFAULT_BOARD_ORIGIN, requestTask, syncHeartbeat, syncReconnectDelay,
  SYNC_DEVICE_REMOVED, SYNC_HEARTBEAT_MS, SYNC_PAIRING_REJECTED, SYNC_RECONNECTING_MS,
  SYNC_DEFLATE, SYNC_MAX_FRAME, SYNC_POLL_MS, SYNC_SOCKET_PATH, SyncError, type BoardReply, type BoardRequest,
} from './syncProtocol.ts';

type Registration = { url: string; id: string; secret: string };
const config = process.env.BOARD_SYNC_AGENT_STATE || fileURLToPath(new URL('../../logs/sync-agent.json', import.meta.url));
const board = boardOrigin(process.env.BOARD_SYNC_BOARD);
const [newUrl, pairCode, label = process.env.BOARD_SYNC_NAME || hostname()] = process.argv.slice(2);
const migrateTo = process.env.BOARD_SYNC_MIGRATE_URL?.trim();
if (migrateTo && newUrl) throw new Error('迁移已有配对时请清除命令行中的地址和配对码。');
let saved: Registration | undefined;
if (!pairCode) {
  try { saved = JSON.parse(readFileSync(config, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
const urlText = newUrl || migrateTo || saved?.url;
if (!urlText || (!pairCode && !saved)) {
  console.error('首次配对请提供私网看板地址和配对码。');
  process.exit(1);
}
const url = new URL(urlText);
if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  || url.pathname !== '/' || url.search || url.hash || url.password || url.username
  || (saved && saved.url !== url.origin && !(migrateTo && canMigrateSyncUrl(new URL(saved.url), url)))) {
  throw new Error('同步地址需要是已配对的 HTTPS 入口。');
}
const endpoint = new URL(SYNC_SOCKET_PATH, url);
endpoint.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
const tailscale = process.env.BOARD_SYNC_TAILSCALE;
const connectorBuild = lookoutBuild();
let socket: WebSocket | undefined;
let child: ChildProcess | undefined;
let reconnect: ReturnType<typeof setTimeout> | undefined;
let reconnectAttempts = 0;
let stopped = false;

function save(registration: Registration) {
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  const temp = config + '.' + process.pid + '.tmp';
  writeFileSync(temp, JSON.stringify(registration), { mode: 0o600 });
  renameSync(temp, config);
  saved = registration;
}

function close(code: number) {
  stopped = true;
  clearTimeout(reconnect);
  socket?.terminate();
  child?.kill();
  process.exitCode = code;
}
process.once('SIGINT', () => close(0));
process.once('SIGTERM', () => close(0));

async function startLocal() {
  if (board !== DEFAULT_BOARD_ORIGIN) return;
  try {
    await fetch(board + '/api/v2/snapshot', { headers: { 'Accept-Encoding': 'identity' }, signal: AbortSignal.timeout(2000) });
    return;
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code !== 'ECONNREFUSED') return;
  }
  if (stopped) return;
  child = spawn(process.execPath, ['--experimental-transform-types', fileURLToPath(new URL('./server.ts', import.meta.url))], {
    env: { ...process.env, BOARD_PORT: '4780' }, stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.on('error', () => console.error('未能启动本机看板。'));
}

function tailscaleTransport() {
  const args = process.env.BOARD_SYNC_TAILSCALE_SOCKET ? ['--socket=' + process.env.BOARD_SYNC_TAILSCALE_SOCKET] : [];
  const dialer = spawn(tailscale!, [...args, 'nc', url.hostname, url.port || '443'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const stream = Duplex.from({ readable: dialer.stdout, writable: dialer.stdin });
  const tls = connect({ socket: stream, servername: url.hostname });
  dialer.on('error', error => tls.destroy(error));
  dialer.on('exit', () => { if (!tls.destroyed) tls.end(); });
  tls.on('close', () => dialer.kill());
  return tls;
}

function errorReply(error: unknown): BoardReply {
  const failure = error instanceof SyncError ? error : new SyncError(502, '本机看板暂时不可用。');
  return { status: failure.status, type: 'application/json', body: Buffer.from(JSON.stringify({ error: failure.message })).toString('base64') };
}

function connectHub() {
  if (stopped) return;
  const ws = new WebSocket(endpoint, {
    maxPayload: SYNC_MAX_FRAME, perMessageDeflate: SYNC_DEFLATE, handshakeTimeout: 12_000,
    ...(tailscale && url.protocol === 'https:' ? { createConnection: tailscaleTransport } : {}),
  });
  socket = ws;
  let connectedAt: number | undefined;
  let upgraded = false;
  let errorCode: string | undefined;
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const liveness = syncHeartbeat();
  const images = imageSender(part => ws.send(JSON.stringify(part)));
  let snapshotRefresh = false;
  let lastSnapshot: string | undefined;
  const welcomeDeadline = setTimeout(() => ws.terminate(), 18_000);

  async function report() {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      const response = await fetch(board + '/api/v2/snapshot', { headers: { 'Accept-Encoding': 'identity' }, signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const snapshot = { ...compactSnapshot(await response.json()), connectorBuild };
        if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount === 0) {
          const content = snapshotRefresh ? JSON.stringify({ ...snapshot, generatedAt: undefined }) : undefined;
          if (content !== undefined && content === lastSnapshot) ws.send('{"type":"snapshot-fresh"}');
          else {
            ws.send(JSON.stringify({ type: 'snapshot', snapshot }));
            lastSnapshot = content;
          }
        }
      }
    } catch { /* The hub can use the last received snapshot while the collector recovers. */ }
    if (ws.readyState === WebSocket.OPEN) snapshotTimer = setTimeout(() => void report(), SYNC_POLL_MS);
  }

  ws.on('error', error => { errorCode = (error as NodeJS.ErrnoException).code; });
  ws.on('pong', liveness.pong);
  ws.on('open', () => {
    upgraded = true;
    ws.send(JSON.stringify({ type: 'hello', id: saved?.id, secret: saved?.secret, code: saved ? undefined : pairCode, name: label,
      snapshotRefresh: true }), { compress: false });
  });
  ws.on('message', async raw => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === 'welcome' && connectedAt === undefined) {
        if (saved) {
          if (saved.id !== message.id) throw new Error('Hub returned a different device ID');
          if (saved.url !== url.origin) save({ ...saved, url: url.origin });
        } else {
          if (typeof message.id !== 'string' || !/^[\da-f-]{36}$/.test(message.id)
            || typeof message.secret !== 'string' || !/^[\da-f]{64}$/.test(message.secret)) throw new Error('Invalid pairing reply');
          save({ url: url.origin, id: message.id, secret: message.secret });
        }
        snapshotRefresh = message.snapshotRefresh === true;
        connectedAt = Date.now();
        clearTimeout(welcomeDeadline);
        heartbeat = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (liveness.canPing()) ws.ping();
          else ws.terminate();
        }, SYNC_HEARTBEAT_MS);
        console.log('已连接 lovod-lookout 同步看板', url.origin);
        void report();
        return;
      }
      if (connectedAt !== undefined && message.type === 'image-next' && typeof message.id === 'string') {
        images.next(message.id,message.offset);
        return;
      }
      if (connectedAt !== undefined && message.type === 'request' && typeof message.id === 'string' && message.request
        && typeof message.request.path === 'string') {
        let reply = await requestTask(board, message.request as BoardRequest).catch(errorReply);
        if (ws.readyState !== WebSocket.OPEN) return;
        if (message.imageParts === true && message.request.method === 'GET' && message.request.path.includes('/chat-image?')) {
          const sent = images.start(message.id,reply);
          if (sent === true) return;
          if (sent === 'busy') reply = errorReply(new SyncError(429,'图片传输繁忙。'));
        }
        ws.send(JSON.stringify({ type: 'reply', id: message.id, reply }));
      }
    } catch { ws.close(1008, 'Invalid hub response'); }
  });
  ws.on('close', (code, rawReason) => {
    clearTimeout(welcomeDeadline);
    images.close();
    clearTimeout(snapshotTimer);
    clearInterval(heartbeat);
    if (stopped) return;
    const reason = rawReason.toString();
    if (code === 1008 && (reason === SYNC_PAIRING_REJECTED || reason === SYNC_DEVICE_REMOVED)) {
      console.error('配对失效。请在看板生成新配对码后重新连接。');
      close(1);
      return;
    }
    if (code === 4009) { console.error('这台电脑的另一个连接已接手。'); close(0); return; }
    if (connectedAt !== undefined && Date.now() - connectedAt >= SYNC_RECONNECTING_MS) reconnectAttempts = 0;
    const delay = syncReconnectDelay(reconnectAttempts++);
    const protocolError = code === 1008 && ['Pairing required', 'Invalid device message', 'Invalid hub response'].includes(reason);
    const stage = connectedAt !== undefined ? '同步连接中断' : upgraded ? 'WebSocket 已升级，未收到同步确认' : 'WebSocket 未能升级';
    console.error(new Date().toISOString(), stage + '，正在重连。', `WebSocket ${code}`, protocolError ? reason : errorCode ?? '', `${(delay / 1000).toFixed(1)}s`);
    reconnect = setTimeout(connectHub, delay);
  });
}

await startLocal();
connectHub();
