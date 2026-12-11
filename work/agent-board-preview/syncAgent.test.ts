import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { SYNC_DEFLATE, SYNC_DEVICE_REMOVED, SYNC_MAX_FRAME, SYNC_SOCKET_PATH } from './syncProtocol.ts';

async function fixture(t: TestContext, tasks: unknown[], compression: boolean, messages = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'lookout-sync-agent-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const encodings: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    encodings.push(request.headers['accept-encoding']);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(request.url?.endsWith('/messages') ? messages : { tasks, tools: [], summarizer: { mode: 'rules' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const state = join(scratch, 'registration.json');
  const registration = { url: origin, id: '01234567-0123-0123-0123-012345678901', secret: 'a'.repeat(64) };
  await writeFile(state, JSON.stringify(registration));
  const hub = new WebSocketServer({ server, path: SYNC_SOCKET_PATH, perMessageDeflate: compression && SYNC_DEFLATE, maxPayload: SYNC_MAX_FRAME });
  t.after(async () => {
    for (const socket of hub.clients) socket.terminate();
    hub.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  function start(name = 'Fixture') {
    const child = spawn(process.execPath, ['--experimental-transform-types', fileURLToPath(new URL('./syncAgent.ts', import.meta.url))], {
      env: {
        ...process.env, BOARD_SYNC_BOARD: origin, BOARD_SYNC_AGENT_STATE: state,
        BOARD_SYNC_TAILSCALE: '', BOARD_SYNC_MIGRATE_URL: '', BOARD_SYNC_NAME: name,
      },
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    return child;
  }
  return { hub, origin, start, registration, state, encodings };
}

test('a reconnect preserves legacy snapshots and negotiates unchanged snapshot reports', { timeout: 20_000 }, async t => {
  const task = { id: 'codex:job', tool: 'codex', title: 'Initial task', status: 'idle', updatedAt: 1 };
  const { hub, start, registration, state } = await fixture(t, [task], false);
  const reports: { attempt: number; kind: string; title?: string }[] = [];
  const greetings: unknown[] = [];
  let attempts = 0;
  hub.on('connection', socket => {
    assert.equal(socket.extensions, '');
    const attempt = ++attempts;
    let reportCount = 0;
    socket.on('message', raw => {
      const message = JSON.parse(String(raw));
      if (message.type === 'hello') {
        greetings.push({ id: message.id, secret: message.secret, code: message.code });
        socket.send(JSON.stringify({ type: 'welcome', id: registration.id, ...(attempt === 2 ? { snapshotRefresh: true } : {}) }));
      }
      if (message.type === 'snapshot' || message.type === 'snapshot-fresh') {
        reports.push({ attempt, kind: message.type, title: message.snapshot?.tasks[0]?.title });
        reportCount++;
        if (attempt === 1 && reportCount === 2) socket.close(1008, 'Invalid device message');
        if (attempt === 2 && reportCount === 2) task.title = 'Changed task';
        if (attempt === 2 && reportCount === 3) socket.close(1008, SYNC_DEVICE_REMOVED);
      }
    });
  });

  const child = start();
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += String(chunk); });
  const [code] = await once(child, 'close', { signal: AbortSignal.timeout(17_000) });
  assert.equal(code, 1, stderr);
  assert.deepEqual(reports, [
    { attempt: 1, kind: 'snapshot', title: 'Initial task' },
    { attempt: 1, kind: 'snapshot', title: 'Initial task' },
    { attempt: 2, kind: 'snapshot', title: 'Initial task' },
    { attempt: 2, kind: 'snapshot-fresh', title: undefined },
    { attempt: 2, kind: 'snapshot', title: 'Changed task' },
  ], stderr);
  assert.deepEqual(greetings, Array.from({ length: 2 }, () => ({
    id: registration.id, secret: registration.secret, code: undefined,
  })));
  assert.equal(await readFile(state, 'utf8'), JSON.stringify(registration));
  assert.match(stderr, /WebSocket 1008 Invalid device message/);
  assert.match(stderr, /配对失效/);
});

test('a negotiated agent compresses snapshots and replies but never its credentials', { timeout: 7000 }, async t => {
  const tasks = Array.from({ length: 50 }, (_, i) => ({
    id: 'codex:' + i, tool: 'codex', title: '任务 ' + i, status: 'idle', updatedAt: 1,
  }));
  const messages = { conversation: [{ text: '任务记录\n'.repeat(2000) }] };
  const { hub, start, registration, encodings } = await fixture(t, tasks, true, messages);
  const handshake = once(hub, 'headers');
  const connected = once(hub, 'connection');
  start('Fixture'.repeat(300)); // Force hello above the threshold.
  const [socket, request] = await connected;
  let last = request.socket.bytesRead;
  const receive = async () => {
    const [raw] = await once(socket, 'message');
    const bytes = request.socket.bytesRead - last;
    last += bytes;
    return { data: JSON.parse(String(raw)), bytes, original: raw.length };
  };
  const hello = await receive();
  assert.equal(socket.extensions, 'permessage-deflate');
  const negotiated = (await handshake)[0].join('\n');
  assert.match(negotiated, /client_no_context_takeover/);
  assert.match(negotiated, /server_no_context_takeover/);
  assert.equal(hello.data.type, 'hello');
  assert.ok(hello.original > 1024 && hello.bytes > hello.original);
  socket.send(JSON.stringify({ type: 'welcome', id: registration.id }), { compress: false });
  const snapshot = await receive();
  assert.equal(snapshot.data.snapshot.tasks.length, tasks.length);
  assert.ok(snapshot.bytes < snapshot.original / 2);
  socket.send(JSON.stringify({ type: 'request', id: '1', request: { method: 'GET', path: '/api/v2/tasks/codex%3A0/messages' } }));
  const reply = await receive();
  assert.deepEqual(JSON.parse(Buffer.from(reply.data.reply.body, 'base64').toString()), messages);
  assert.ok(reply.bytes < reply.original / 2);
  assert.deepEqual(encodings, ['identity', 'identity']);
  t.diagnostic(`Wire bytes including framing: snapshot ${snapshot.original} -> ${snapshot.bytes}, reply ${reply.original} -> ${reply.bytes}`);
});

test('the hub accepts legacy agents and compresses only at 1 KiB or above', { timeout: 5000 }, async t => {
  const { hub, origin } = await fixture(t, [], true);
  for (const compression of [false, true]) {
    const connected = once(hub, 'connection');
    const client = new WebSocket(origin.replace('http:', 'ws:') + SYNC_SOCKET_PATH, { perMessageDeflate: compression && SYNC_DEFLATE });
    t.after(() => client.terminate());
    const [[socket, request]] = await Promise.all([connected, once(client, 'open')]);
    assert.equal(client.extensions, compression ? 'permessage-deflate' : '');
    for (const length of [1023, 1024]) {
      const { bytesWritten, bytesRead } = request.socket;
      const body = 'x'.repeat(length);
      const compressed = compression && length >= 1024;
      socket.send(body);
      const [raw] = await once(client, 'message');
      assert.equal(String(raw), body);
      assert.equal(request.socket.bytesWritten - bytesWritten < length, compressed);
      client.send(body);
      const [echo] = await once(socket, 'message');
      assert.equal(String(echo), body);
      assert.equal(request.socket.bytesRead - bytesRead < length, compressed);
    }
    client.close();
  }
});
