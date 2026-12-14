import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import WebSocket from 'ws';

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

test('the read-only listener exposes task data and blocks controls, pairing and WebSockets', { timeout: 15_000 }, async () => {
  const task = { id: 'codex:test', tool: 'codex', title: 'Test task', status: 'working', updatedAt: Date.now(),
    headline: 'Fixture progress '.repeat(14), stage: { task: 'Fixture task '.repeat(18), progress: 'Fixture details '.repeat(26) } };
  const localQuota = { updatedAt: Date.now(), weekly: { remainingPct: 70 } };
  const remoteQuota = { updatedAt: Date.now(), fiveHour: { remainingPct: 25 } };
  const conversation = [{ role: 'user', text: 'Test message' }];
  const modelDetails = { model: 'gpt-example', effort: 'high', source: 'current' };
  const fileChanges = { files: [{ path: 'C:\\repo\\src\\edited.ts', op: 'modify' }], total: 1, turnStartedAt: Date.now() };
  const roundStats = { stats: { commands: 5, filesChanged: 1 }, turn: { startedAt: fileChanges.turnStartedAt }, depth: 'full', updatedAt: Date.now() };
  const board = createServer((request, response) => {
    if (request.url === '/') { response.end('lovod-lookout'); return; }
    response.setHeader('Content-Type', 'application/json');
    const body = request.url === '/api/v2/snapshot'
      ? { tasks: [task], tools: [], summarizer: { mode: 'rules' }, quotas: { codex: localQuota } }
      : request.url?.endsWith('/messages') ? { conversation, modelDetails, messages: [{ text: 'Queued text' }], mode: 'queue', controls: {} }
      : { steps: [{ title: 'Test step' }] };
    response.end(JSON.stringify(body));
  });
  const hubReservation = createServer();
  const viewReservation = createServer();
  const [boardPort, hubPort, viewPort] = await Promise.all([listen(board), listen(hubReservation), listen(viewReservation)]);
  await Promise.all([hubReservation, viewReservation].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  const scratch = await mkdtemp(join(tmpdir(), 'lookout-sync-hub-'));
  const child = spawn(process.execPath, ['--experimental-transform-types', fileURLToPath(new URL('./syncHub.ts', import.meta.url))], {
    env: {
      ...process.env, BOARD_SYNC_BOARD: 'http://127.0.0.1:' + boardPort, BOARD_SYNC_PORT: String(hubPort),
      BOARD_SYNC_VIEW_PORT: String(viewPort), BOARD_SYNC_URL: 'https://lovod-lookout.example.test',
      BOARD_SYNC_ALIASES: 'https://lookout-legacy.example.test:8443', BOARD_SYNC_OWNER: 'owner@example.test',
      BOARD_SYNC_STATE: join(scratch, 'devices.json'), BOARD_SYNC_BUNDLE: '', BOARD_SESSION_META_DB: '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr!.on('data', chunk => stderr += String(chunk));
  const view = 'http://127.0.0.1:' + viewPort;
  const hub = 'http://127.0.0.1:' + hubPort;
  const request = (base: string, path: string, options?: RequestInit) => fetch(base + path, {
    ...options, signal: AbortSignal.timeout(2000),
  });
  const requestWithHost = (path: string, headers: Record<string, string>) => new Promise<{
    status: number | undefined; location: string | undefined; body: string;
  }>((resolve, reject) => {
    get(hub + path, { headers, signal: AbortSignal.timeout(2000) }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body }));
      res.on('error', reject);
    }).on('error', reject);
  });
  let remote: WebSocket | undefined;
  try {
    let snapshot;
    for (let attempt = 0; attempt < 60 && child.exitCode === null; attempt++) {
      const response = await request(view, '/api/v2/snapshot').catch(() => undefined);
      if (response?.ok) snapshot = await response.json();
      if (snapshot?.tasks?.length) break;
      await delay(50);
    }
    assert.equal(snapshot?.readOnly, true, stderr);
    assert.equal(snapshot?.tasks[0]?.id, 'local|codex:test', stderr);
    assert.deepEqual(snapshot?.quotas, { codex: localQuota });
    const taskPath = '/api/v2/tasks/' + encodeURIComponent(snapshot.tasks[0].id);
    assert.equal(await (await request(view, '/')).text(), 'lovod-lookout');
    assert.deepEqual((await (await request(view, taskPath + '/timeline')).json()).steps, [{ title: 'Test step' }]);
    assert.deepEqual(await (await request(view, taskPath + '/messages')).json(), {
      conversation, modelDetails, messages: [], reason: '当前入口仅支持查看。',
    });
    assert.equal((await (await request(hub, taskPath + '/messages')).json()).mode, 'queue');
    for (const path of [taskPath + '/messages', taskPath + '/timeline']) {
      const first = await request(hub, path);
      const validator = first.headers.get('etag');
      assert.ok(validator);
      await first.json();
      const headers = { 'If-None-Match': validator };
      assert.equal((await request(hub, path, { headers })).status, 304);
      if (path.endsWith('/messages')) {
        const restricted = await request(view, path, { headers });
        assert.equal(restricted.status, 200);
        assert.equal((await restricted.json()).controls, undefined);
      }
    }
    const brandedHost = 'lovod-lookout.localhost:' + hubPort;
    assert.equal((await requestWithHost('/', { Host: brandedHost })).status, 200);
    assert.equal((await requestWithHost('/', { Host: brandedHost, 'X-Forwarded-Proto': 'https' })).status, 403);
    const aliasHeaders = { Host: 'lookout-legacy.example.test:8443', 'Tailscale-User-Login': 'owner@example.test' };
    const alias = await requestWithHost('/?task=local%7Ccodex%3Atest', aliasHeaders);
    assert.equal(alias.status, 307);
    assert.equal(alias.location, 'https://lovod-lookout.example.test/?task=local%7Ccodex%3Atest');
    assert.equal(JSON.parse((await requestWithHost('/api/sync/devices', aliasHeaders)).body).url, 'https://lovod-lookout.example.test');
    for (const path of ['/api/sync/pair', taskPath + '/messages', '/api/v2/settings/summarizer']) {
      assert.equal((await request(view, path, { method: 'POST' })).status, 405);
    }
    for (const path of ['/api/sync/devices', '/api/sync/download', '/api/v2/settings/summarizer']) {
      assert.equal((await request(view, path)).status, 404);
    }
    const socket = new WebSocket(view.replace('http:', 'ws:') + '/api/sync/agent');
    await assert.rejects(once(socket, 'open'), /Unexpected server response: 404/);
    assert.equal((await request(view, '/api/v2/session-launch/local/codex')).status, 404);
    assert.equal((await request(view, '/api/v2/session-launch/local/codex', { method: 'POST' })).status, 405);

    const pairing = await request(hub, '/api/sync/pair', { method: 'POST', headers: {
      Origin: hub, 'Content-Type': 'application/json', 'X-Board-Sync': '1',
    }, body: '{}' });
    assert.equal(pairing.status, 200);
    const { code } = await pairing.json();
    remote = new WebSocket(hub.replace('http:', 'ws:') + '/api/sync/agent');
    await once(remote, 'open');
    const welcomed = once(remote, 'message');
    remote.send(JSON.stringify({ type: 'hello', code, name: 'Legacy collector' }));
    const [welcomeRaw] = await welcomed;
    const { id: registeredId, secret } = JSON.parse(String(welcomeRaw));
    const legacySteps = Array.from({ length: 100 }, (_, index) => ({
      id: String(index), at: Date.now(), title: '运行命令', state: 'done', kind: 'command', output: '输出'.repeat(70),
    }));
    const delegated: string[] = [];
    remote.on('message', raw => {
      const message = JSON.parse(String(raw));
      if (message.type !== 'request') return;
      if (message.request.path.startsWith('/api/v2/tasks/codex%3Atest/chat-image?')) {
        const good = message.request.path.endsWith('index=0');
        remote?.send(JSON.stringify({ type:'reply', id:message.id, reply:{ status:good ? 200 : 413,
          type:good ? 'image/png' : 'application/json', body:good ? 'iVBORw0KGgo=' : 'e30=' } }));
        return;
      }
      if (message.request.path === '/api/v2/tasks/codex%3Atest/messages?limit=2') {
        remote?.send(JSON.stringify({ type:'reply', id:message.id, reply:{ status:200, type:'application/json',
          body:Buffer.from(JSON.stringify({ conversation:[{ images:[
            '/api/v2/tasks/codex%3Atest/chat-image?message=reply&source=markdown&index=0',
            'https://outside.example/other.png',
          ] }] })).toString('base64') } }));
        return;
      }
      if (message.request.path === '/api/v2/tasks/codex%3Atest/messages?limit=1' ||
          (message.request.path === '/api/v2/tasks/codex%3Atest/messages' && message.request.method === 'POST')) {
        const payload = message.request.body && JSON.parse(message.request.body);
        if (payload) delegated.push(payload.text);
        remote?.send(JSON.stringify({ type: 'reply', id: message.id, reply: { status: 200, type: 'application/json',
          body: Buffer.from(JSON.stringify(payload ? { id: payload.requestId, state: 'queued' } : { mode: 'queue', messages: [] })).toString('base64'),
        } }));
        return;
      }
      if (message.request.path === '/api/v2/session-launch/local/codex') {
        const launched = message.request.method === 'POST';
        remote?.send(JSON.stringify({ type: 'reply', id: message.id, reply: { status: launched ? 202 : 200, type: 'application/json',
          body: Buffer.from(JSON.stringify(launched ? { state: 'started', taskId: task.id }
            : { models: [{ id: 'fixture', name: 'Fixture', efforts: ['high'] }] })).toString('base64'),
        } }));
        return;
      }
      remote?.send(JSON.stringify({ type: 'reply', id: message.id, reply: { status: 200, type: 'application/json',
        body: Buffer.from(JSON.stringify({ id: task.id, steps: legacySteps, truncated: false, fileChanges, roundStats })).toString('base64'),
      } }));
    });
    remote.send(JSON.stringify({ type: 'snapshot', snapshot: {
      tasks: [task], tools: [], launchers: ['codex'], summarizer: { mode: 'rules' }, quotas: { codex: remoteQuota, gemini: remoteQuota },
    } }));
    const remoteId = registeredId + '|' + task.id;
    let synced;
    for (let attempt = 0; attempt < 20; attempt++) {
      synced = await (await request(hub, '/api/v2/snapshot')).json();
      if (synced.tasks.some((entry: { id: string }) => entry.id === remoteId)) break;
      await delay(30);
    }
    assert.deepEqual(synced?.quotas, { codex: localQuota, gemini: remoteQuota });
    assert.deepEqual(synced?.devices.find((device: { id: string }) => device.id === registeredId)?.quotas, {
      codex: remoteQuota, gemini: remoteQuota,
    });
    assert.deepEqual(synced?.devices.find((device: { id: string }) => device.id === registeredId)?.launchers, ['codex']);
    const compressed = await request(hub, '/api/v2/snapshot', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(compressed.headers.get('content-encoding'), 'gzip');
    assert.equal(compressed.headers.get('vary'), 'Accept-Encoding');
    assert.equal(compressed.headers.get('cache-control'), 'no-store');
    const revision = compressed.headers.get('etag');
    assert.ok(revision);
    const before = await compressed.json();
    const plain = await request(hub, '/api/v2/snapshot', { headers: { 'Accept-Encoding': 'gzip;q=0, *;q=1' } });
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.ok(Number(compressed.headers.get('content-length')) < Number(plain.headers.get('content-length')));
    await plain.text();
    await delay(10);
    const same = await request(hub, '/api/v2/snapshot', { headers: { 'If-None-Match': revision } });
    assert.equal(same.status, 304);
    assert.equal(await same.text(), '');
    const times = JSON.parse(same.headers.get('x-lookout-snapshot-times')!);
    assert.ok(times[0] > before.generatedAt);
    assert.equal(times.length, before.devices.length + 1);
    const publicSnapshot = await request(view, '/api/v2/snapshot', { headers: { 'If-None-Match': revision } });
    assert.equal(publicSnapshot.status, 200);
    assert.equal((await publicSnapshot.json()).readOnly, true);
    const denied = await requestWithHost('/api/v2/snapshot', { Host: 'lookout-legacy.example.test:8443', 'If-None-Match': revision });
    assert.equal(denied.status, 403);
    assert.equal(before.capabilities.sessionMeta, true);
    const collab = '/api/v2/delegations';
    assert.equal(before.capabilities.delegations, true);
    assert.equal(before.capabilities.teams, true);
    assert.equal((await request(view, collab + '/teams')).status, 404);
    assert.equal((await request(view, collab + '/teams', { method:'POST' })).status, 405);
    assert.deepEqual(await (await request(hub, collab + '/teams')).json(), { coordination: 1, bindings: true, sharedWorkspace:true, projects: [] });
    assert.equal((await request(hub, collab + '/teams', { method:'POST', body:'{}' })).status, 403);
    assert.equal((await request(view, collab)).status, 404);
    assert.equal((await request(view, collab, { method: 'POST' })).status, 405);
    const draft = { title: 'Check', instruction: 'Verify only', requestId: crypto.randomUUID(), fromTaskId: 'local|' + task.id, toTaskId: remoteId };
    const savedDraft = await request(hub, collab, { method: 'POST', headers: {
      Origin: hub, 'Content-Type': 'application/json', 'X-Agent-Lookout-Action': 'board-delegation',
    }, body: JSON.stringify(draft) });
    assert.equal(savedDraft.status, 200);
    const list = await request(hub, collab);
    assert.equal((await list.json()).items[0].toTaskId, remoteId);
    assert.equal((await request(hub, collab, { headers: { 'If-None-Match': list.headers.get('etag')! } })).status, 304);
    const dispatch = await request(hub, collab + '/' + draft.requestId + '/dispatch', {
      method: 'POST', headers: { Origin: hub, 'Content-Type': 'application/json', 'X-Agent-Lookout-Action': 'board-delegation' },
      body: JSON.stringify({ revision: 1 }),
    });
    assert.equal((await dispatch.json()).delivery, 'queued');
    assert.equal(delegated.length, 1);
    assert.match(delegated[0], /Verify only/);
    const remoteTask = '/api/v2/tasks/' + encodeURIComponent(remoteId);
    const images = (await (await request(hub,remoteTask + '/messages?limit=2')).json()).conversation[0].images;
    assert.deepEqual(images,[remoteTask + '/chat-image?message=reply&source=markdown&index=0',null]);
    const picture = await request(hub,images[0]);
    assert.equal(picture.headers.get('content-type'),'image/png');
    assert.equal(Buffer.from(await picture.arrayBuffer()).toString('base64'),'iVBORw0KGgo=');
    assert.equal((await request(hub,images[0].replace('index=0','index=1'))).status,413);

    const metaPath = '/api/v2/tasks/' + encodeURIComponent(remoteId) + '/meta';
    const edit = (origin: string) => request(origin, metaPath, { method: 'PATCH', headers: {
      Origin: origin, 'Content-Type': 'application/json', 'X-Agent-Lookout-Action': 'board-session-meta',
    }, body: JSON.stringify({ pinned: true, alias: '私人备注' }) });
    assert.equal((await edit(view)).status, 405);
    const saved = await edit(hub);
    assert.equal(saved.status, 200);
    const { meta } = await saved.json();
    assert.equal(meta.alias, '私人备注');
    const changed = await request(hub, '/api/v2/snapshot', { headers: { 'If-None-Match': revision } });
    assert.equal(changed.status, 200);
    const editedRevision = changed.headers.get('etag');
    assert.ok(editedRevision);
    assert.notEqual(editedRevision, revision);
    const edited = await changed.json();
    assert.deepEqual(edited.tasks.find((entry: { id: string }) => entry.id === remoteId).meta, meta);
    assert.ok(!edited.tasks.find((entry: { id: string }) => entry.id === 'local|' + task.id).meta);
    const redacted = await (await request(view, '/api/v2/snapshot')).json();
    assert.ok(!redacted.capabilities?.sessionMeta);
    assert.ok(redacted.tasks.every((entry: { meta?: unknown }) => !entry.meta));

    const launchPath = '/api/v2/session-launch/' + registeredId + '/codex';
    const launchModels = await request(hub, launchPath);
    assert.equal(launchModels.status, 200);
    assert.deepEqual((await launchModels.json()).models[0].efforts, ['high']);
    assert.equal((await request(hub, launchPath, { method: 'POST' })).status, 403);
    const launched = await request(hub, launchPath, { method: 'POST', headers: {
      Origin: hub, 'Content-Type': 'application/json', 'X-Agent-Lookout-Action': 'board-session-launch',
    }, body: '{"text":"first message"}' });
    assert.equal(launched.status, 202);
    assert.equal((await launched.json()).taskId, remoteId);
    const limited = await request(hub, '/api/v2/tasks/' + encodeURIComponent(remoteId) + '/timeline?maxBytes=16384');
    assert.equal(limited.status, 200);
    assert.equal(limited.headers.get('content-encoding'), 'gzip');
    const detailTag = limited.headers.get('etag');
    assert.ok(detailTag);
    const path = '/api/v2/tasks/' + encodeURIComponent(remoteId) + '/timeline?maxBytes=';
    const sameDetail = await request(hub, path + '16384', { headers: { 'If-None-Match': detailTag } });
    assert.equal(sameDetail.status, 304);
    const larger = await request(hub, path + '32768', { headers: { 'If-None-Match': detailTag } });
    assert.equal(larger.status, 200);
    await larger.json();
    const result = await limited.json();
    assert.equal(result.limitedByLength, true);
    assert.equal(result.steps[0].id, legacySteps[0].id);
    assert.deepEqual(result.fileChanges, fileChanges);
    assert.deepEqual(result.roundStats, roundStats);
    assert.ok(Buffer.byteLength(JSON.stringify(result.steps)) <= 16384);

    const ended = once(remote, 'close');
    remote.close();
    await ended;
    remote = new WebSocket(hub.replace('http:', 'ws:') + '/api/sync/agent');
    await once(remote, 'open');
    const resumed = once(remote, 'message');
    remote.send(JSON.stringify({ type: 'hello', id: registeredId, secret, snapshotRefresh: true }));
    const newWelcome = JSON.parse(String((await resumed)[0]));
    assert.equal(newWelcome.id, registeredId);
    assert.equal(newWelcome.snapshotRefresh, true);
    remote.send('{"type":"snapshot-fresh"}');
    const reconnecting = await (await request(hub, '/api/v2/snapshot')).json();
    const device = reconnecting.devices.find((entry: { id: string }) => entry.id === registeredId);
    const cached = reconnecting.tasks.find((entry: { id: string }) => entry.id === remoteId);
    assert.equal(device.online, false);
    assert.equal(device.reconnecting, true);
    assert.ok(device.lastSeen);
    assert.equal(cached.deviceReconnecting, true);
    assert.equal(cached.deviceOnline, false);
    const stateChanged = await request(hub, '/api/v2/snapshot', { headers: { 'If-None-Match': editedRevision } });
    assert.equal(stateChanged.status, 200);
    assert.notEqual(stateChanged.headers.get('etag'), editedRevision);
    await stateChanged.text();
    assert.equal((await request(hub, '/api/v2/tasks/' + encodeURIComponent(remoteId) + '/timeline')).status, 503);

    remote.send(JSON.stringify({ type: 'snapshot', snapshot: { tasks: [task], tools: [], summarizer: { mode: 'rules' } } }));
    let recovered;
    for (let attempt = 0; attempt < 20; attempt++) {
      const status = await (await request(hub, '/api/sync/devices')).json();
      recovered = status.devices.find((entry: { id: string }) => entry.id === registeredId);
      if (recovered?.online) break;
      await delay(30);
    }
    assert.equal(recovered?.online, true);
    assert.equal(recovered?.reconnecting, undefined);
    await delay(20);
    remote.send('{"type":"snapshot-fresh"}');
    let refreshed;
    for (let attempt = 0; attempt < 20; attempt++) {
      const status = await (await request(hub, '/api/sync/devices')).json();
      refreshed = status.devices.find((entry: { id: string }) => entry.id === registeredId);
      if (refreshed?.lastSeen > recovered.lastSeen) break;
      await delay(20);
    }
    assert.ok(refreshed?.lastSeen > recovered.lastSeen);
  } finally {
    remote?.terminate();
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
    board.closeAllConnections();
    await new Promise<void>(resolve => board.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  }
});
