import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { openDesktopBoard } from './desktopBoard.mjs';
import { readSyncSnapshot, snapshotTimesHeader, syncFailureMessage } from './snapshotFetch.mjs';

test('desktop serves its bundled UI while the existing local hub keeps handling APIs', async t => {
  const frontend = await mkdtemp(join(tmpdir(), 'lookout-desktop-'));
  await mkdir(join(frontend, 'assets'));
  await writeFile(join(frontend, 'index.html'), 'new desktop page');
  await writeFile(join(frontend, 'assets', 'index-smoke.js'), 'console.log(1);');
  t.after(() => rm(frontend, { recursive: true, force: true }));
  const hub = 'http://127.0.0.1:4781';
  const board = await openDesktopBoard('http://127.0.0.1:4780', () => undefined, async (url, options) => {
    if (url === hub + '/api/v2/snapshot' && options.headers['If-None-Match'] === 'W/"cached"') {
      return new Response(null, { status: 304, headers: { ETag: 'W/"cached"', [snapshotTimesHeader]: '[20,19]' } });
    }
    return Response.json({ url, origin: options.headers.Origin });
  }, { hub, frontend });
  t.after(board.close);
  assert.equal(await (await fetch(board.origin + '/')).text(), 'new desktop page');
  const asset = await fetch(board.origin + '/assets/index-smoke.js');
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(await asset.text(), 'console.log(1);');
  const path = '/api/v2/tasks/local%7Ccodex%3Asession/messages';
  assert.deepEqual(await (await fetch(board.origin + path)).json(), { url: hub + path });
  const post = await fetch(board.origin + path, { method: 'POST', headers: { Origin: board.origin }, body: '{}' });
  assert.deepEqual(await post.json(), { url: hub + path, origin: hub });
  const cache = { snapshot: { generatedAt: 10, devices: [{ id: 'pc', lastSeen: 9 }], tasks: [{ id: 'task' }] }, etag: 'W/"cached"' };
  const result = await readSyncSnapshot(headers => fetch(board.origin + '/api/v2/snapshot', { headers }), cache);
  assert.deepEqual(result.snapshot, { generatedAt: 20, devices: [{ id: 'pc', lastSeen: 19 }], tasks: cache.snapshot.tasks });
  assert.equal(result.snapshot.tasks, cache.snapshot.tasks);
});

test('a conditional snapshot with missing timing data is retried without a validator', async () => {
  const received = [];
  const snapshot = { generatedAt: 42, devices: [{ id: 'pc', lastSeen: 40 }], tasks: [], tools: [] };
  const result = await readSyncSnapshot(async headers => {
    received.push(headers['If-None-Match']);
    return headers['If-None-Match'] ? new Response(null, { status: 304 }) : Response.json(snapshot);
  }, { snapshot: { ...snapshot, generatedAt: 1 }, etag: 'W/"stale"' });
  assert.deepEqual(received, ['W/"stale"', undefined]);
  assert.deepEqual(result, { snapshot, etag: undefined });
});

test('snapshot diagnostics distinguish transport, access and invalid content', async () => {
  const cases = [
    [() => Promise.reject(new TypeError('fetch failed')), /未能读取 HTTPS 响应/],
    [() => Promise.resolve(new Response(null, { status: 403 })), /拒绝访问.*403/],
    [() => Promise.resolve(Response.json({ tasks: [] })), /数据格式有误/],
  ];
  for (const [request, hint] of cases) {
    await assert.rejects(readSyncSnapshot(request), error => hint.test(syncFailureMessage(error)));
  }
});

test('desktop shows local tasks while connecting and combines them with each remote computer once', async t => {
  const collector = 'http://127.0.0.1:4780';
  const paired = { id: 'pc', origin: 'https://lookout.example' };
  const calls = [];
  let now = Date.now();
  const localQuota = { updatedAt: now, weekly: { remainingPct: 61 } };
  const remoteQuota = { updatedAt: now, fiveHour: { remainingPct: 35 } };
  const local = {
    tasks: [{ id: 'codex:live', title: 'Local title' }],
    tools: [{ id: 'codex', surfaces: ['CLI'] }],
    quotas: { codex: localQuota },
  };
  const remote = {
    devices: [{ id: 'local', name: 'Linux', online: true, quotas: { codex: remoteQuota, gemini: remoteQuota } },
      { id: 'offline', name: 'Offline computer', online: false },
      { id: 'pc', name: 'Windows', online: true, quotas: { claude: remoteQuota } }],
    tasks: [{ id: 'local|codex:other', deviceId: 'local', deviceName: 'Linux' }, { id: 'pc|codex:live', deviceId: 'pc', title: 'Old title' }],
    tools: [{ id: 'codex', surfaces: ['桌面端'] }, { id: 'gemini', surfaces: ['CLI'] }],
  };
  t.mock.method(Date, 'now', () => now);
  let settle;
  let remoteSnapshot = new Promise(resolve => { settle = resolve; });
  const board = await openDesktopBoard(collector, () => paired, async (url, options) => {
    calls.push({ url, options });
    if (url === collector + '/api/v2/snapshot') return Response.json(local);
    if (url === paired.origin + '/api/v2/snapshot') return remoteSnapshot;
    if (url === collector + '/') return new Response('bundled page', { headers: { 'content-type': 'text/html' } });
    if (options.method === 'POST') {
      for await (const _chunk of options.body) { /* drain the forwarded request */ }
    }
    return Response.json({ url });
  });
  t.after(board.close);
  const fromBoard = (path, options) => fetch(board.origin + path, options);
  assert.equal(await (await fromBoard('/')).text(), 'bundled page');
  const snapshot = async () => (await fromBoard('/api/v2/snapshot')).json();

  const connecting = await snapshot();
  assert.equal(connecting.syncStatus, 'connecting');
  assert.deepEqual(connecting.tasks.map(task => task.id), ['codex:live']);
  settle(Response.json(remote));
  await setImmediate();

  const combined = await snapshot();
  assert.equal(combined.syncStatus, 'online');
  assert.deepEqual(combined.tasks.map(task => task.id), ['codex:live', 'local|codex:other']);
  assert.deepEqual(combined.tasks.map(task => task.deviceName), ['Windows', 'Linux']);
  assert.deepEqual(combined.tools[0].surfaces, ['CLI', '桌面端']);
  assert.deepEqual(combined.quotas, { codex: localQuota, gemini: remoteQuota });
  assert.deepEqual(combined.devices.at(-1).quotas, { codex: localQuota });

  const localTimeline = '/api/v2/tasks/codex%3Alive/timeline';
  const remoteMessages = '/api/v2/tasks/local%7Ccodex%3Aother/messages';
  assert.equal((await (await fromBoard(localTimeline)).json()).url, collector + localTimeline);
  assert.equal((await (await fromBoard(remoteMessages)).json()).url, paired.origin + remoteMessages);
  assert.equal((await fromBoard(remoteMessages, { method: 'POST', body: '{}' })).status, 403);
  assert.ok((await fromBoard(remoteMessages, {
    method: 'POST', body: '{}',
    headers: { Origin: board.origin, 'Content-Type': 'application/json', 'X-Agent-Lookout-Action': 'board-session-message' },
  })).ok);
  assert.equal(calls.at(-1).options.headers.Origin, paired.origin);

  const localLaunch = '/api/v2/session-launch/local/codex';
  const pairedLaunch = '/api/v2/session-launch/pc/codex';
  assert.equal((await (await fromBoard(pairedLaunch)).json()).url, collector + localLaunch);
  assert.equal((await (await fromBoard(localLaunch)).json()).url, paired.origin + localLaunch);
  assert.equal((await fromBoard(pairedLaunch, { method: 'POST', body: '{}' })).status, 403);
  assert.ok((await fromBoard(pairedLaunch, {
    method: 'POST', body: '{}',
    headers: { Origin: board.origin, 'Content-Type': 'application/json', 'X-Agent-Lookout-Action': 'board-session-launch' },
  })).ok);
  assert.equal(calls.at(-1).url, collector + localLaunch);

  now += 3000;
  remoteSnapshot = Promise.resolve(new Response(null, { status: 503 }));
  const reconnecting = await snapshot();
  assert.equal(reconnecting.syncStatus, 'reconnecting');
  assert.equal(reconnecting.syncLastSeen, now - 3000);
  assert.match(reconnecting.syncIssue, /HTTP 503/);
  assert.deepEqual(reconnecting.tasks.map(task => task.deviceOnline), [true, false]);
  assert.equal(reconnecting.tasks[1].deviceReconnecting, true);
  assert.equal(reconnecting.devices[0].reconnecting, true);
  assert.equal(reconnecting.devices.find(device => device.id === 'offline').reconnecting, undefined);
  assert.deepEqual(reconnecting.quotas, { codex: localQuota });

  now += 27_000;
  remoteSnapshot = Promise.resolve(new Response(null, { status: 503 }));
  const offline = await snapshot();
  assert.equal(offline.syncStatus, 'offline');
  assert.deepEqual(offline.tasks.map(task => task.deviceOnline), [true, false]);
  assert.equal(offline.tasks[1].deviceReconnecting, undefined);
  assert.equal(offline.syncLastSeen, now - 30_000);
  assert.deepEqual(offline.quotas, { codex: localQuota });

  now += 3000;
  remoteSnapshot = Promise.resolve(Response.json(remote));
  await snapshot();
  await setImmediate();
  const recovered = await snapshot();
  assert.equal(recovered.syncStatus, 'online');
  assert.equal(recovered.syncLastSeen, now);
  assert.equal(recovered.tasks[1].deviceOnline, true);
  assert.equal(recovered.tasks[1].deviceReconnecting, undefined);
});

test('desktop contains upstream timeouts before headers and during a response', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const upstream = createServer((request, response) => {
    if (request.url === '/api/slow') return;
    if (request.url === '/api/partial') {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.write('partial response');
      return;
    }
    response.end('ok');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const board = await openDesktopBoard('http://127.0.0.1:' + upstream.address().port, () => undefined,
    undefined, { requestTimeout: 250 });
  t.after(board.close);
  const slow = await fetch(board.origin + '/api/slow');
  assert.equal(slow.status, 504);
  assert.deepEqual(await slow.json(), { error: '看板请求超时，请重试。' });
  const partial = await fetch(board.origin + '/api/partial');
  await assert.rejects(partial.text());
  assert.equal(await (await fetch(board.origin + '/api/ready')).text(), 'ok');
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]), [
    '[desktop-board] 等待上游响应时超时', '[desktop-board] 接收上游响应时超时',
  ]);
});

test('desktop cancels disconnected browser requests and clears completed deadlines', async t => {
  let signal;
  const connected = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const board = await openDesktopBoard('http://127.0.0.1:4780', () => undefined, async (url, options) => {
    if (url.endsWith('/disconnect')) {
      connected.resolve();
      return new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => {
          aborted.resolve(options.signal.reason.name);
          reject(options.signal.reason);
        }, { once: true });
      });
    }
    signal = options.signal;
    if (options.method === 'POST') {
      assert.ok(options.body instanceof ReadableStream);
      return new Response(await new Response(options.body).text());
    }
    return new Response('ok');
  }, { requestTimeout: 120 });
  t.after(board.close);
  const client = new AbortController();
  const disconnected = assert.rejects(fetch(board.origin + '/api/disconnect', { signal: client.signal }), { name: 'AbortError' });
  await connected.promise;
  client.abort();
  await disconnected;
  assert.equal(await aborted.promise, 'AbortError');
  const sent = await fetch(board.origin + '/api/ready', {
    method: 'POST', headers: { Origin: board.origin }, body: 'body',
  });
  assert.equal(await sent.text(), 'body');
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.equal(signal.aborted, false);
});

test('desktop forwards detail validators and only allows same-origin metadata PATCH', async t => {
  const hub = 'http://127.0.0.1:4781';
  const path = '/api/v2/tasks/local%7Ccodex%3Atest';
  const requests = [];
  const board = await openDesktopBoard('http://127.0.0.1:4780', () => undefined, async (url, options) => {
    requests.push({ url, origin: options.headers.Origin, action: options.headers['x-agent-lookout-action'],
      method: options.method, body: options.body && await new Response(options.body).text() });
    if (options.method === 'PATCH') return Response.json({ meta: { pinned: true } });
    return new Response(null, { status: options.headers['If-None-Match'] === 'W/"detail"' ? 304 : 200, headers: { ETag: 'W/"detail"' } });
  }, { hub });
  t.after(board.close);
  const edit = { method: 'PATCH', body: '{"pinned":true}', headers: {
    Origin: board.origin, 'Content-Type': 'application/json', 'X-Agent-Lookout-Action': 'board-session-meta',
  } };
  const base = board.origin + path;
  assert.equal((await fetch(base + '/messages', edit)).status, 403);
  assert.equal((await fetch(base + '/meta', { ...edit, headers: { Origin: 'https://elsewhere.invalid' } })).status, 403);
  assert.equal((await fetch(base + '/meta', edit)).status, 200);
  assert.deepEqual(requests, [{ url: hub + path + '/meta', origin: hub, action: 'board-session-meta', method: 'PATCH', body: edit.body }]);
  for (const suffix of ['/timeline?maxBytes=64000', '/messages?limit=5']) {
    const response = await fetch(base + suffix, { headers: { 'If-None-Match': 'W/"detail"' } });
    assert.equal(response.status, 304);
    assert.equal(response.headers.get('etag'), 'W/"detail"');
  }
});

test('paired desktop uses the hub identity to read and edit local task labels', async t => {
  const collector = 'http://127.0.0.1:4780';
  const paired = { id: 'pc', origin: 'https://hub.example' };
  const task = { id: 'codex:test', title: 'Original' };
  const meta = { alias: 'Shared', updatedAt: 5 };
  const board = await openDesktopBoard(collector, () => paired, async (url, options) => {
    if (options.method === 'PATCH') return Response.json({ url, body: await new Response(options.body).text() });
    if (url.startsWith(collector)) return Response.json({ tasks: [task], tools: [] });
    return Response.json({ devices: [{ id: 'pc' }], capabilities: { sessionMeta: true }, tools: [],
      tasks: [{ ...task, id: 'pc|' + task.id, deviceId: 'pc', meta }] });
  });
  t.after(board.close);
  const read = async () => (await fetch(board.origin + '/api/v2/snapshot')).json();
  await read();
  const snapshot = await read();
  assert.equal(snapshot.capabilities.sessionMeta, true);
  assert.deepEqual(snapshot.tasks[0].meta, meta);
  const result = await fetch(board.origin + '/api/v2/tasks/codex%3Atest/meta', {
    method: 'PATCH', headers: { Origin: board.origin }, body: '{}',
  });
  assert.deepEqual(await result.json(), { url: paired.origin + '/api/v2/tasks/pc%7Ccodex%3Atest/meta', body: '{}' });
});

test('desktop keeps its loopback origin on relaunch and replaces an occupied port without contacting it', async t => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'lookout-port-'));
  const file = join(stateDirectory, 'desktop-port.json');
  const readPort = async () => JSON.parse(await readFile(file, 'utf8')).port;
  const start = () => openDesktopBoard('http://127.0.0.1:4780', () => undefined,
    async () => new Response('our desktop'), { stateDirectory });
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const first = await start();
  const preferred = Number(new URL(first.origin).port);
  first.close();
  assert.equal(await readPort(), preferred);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  const second = await start();
  second.close();
  assert.equal(second.origin, first.origin);

  let calls = 0;
  const other = createServer((_request, response) => { calls++; response.end('different service'); });
  other.listen(preferred, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const fallback = await start();
  try {
    assert.notEqual(fallback.origin, first.origin);
    assert.equal(await readPort(), Number(new URL(fallback.origin).port));
    assert.equal(await (await fetch(fallback.origin)).text(), 'our desktop');
    assert.equal(calls, 0);
  } finally { fallback.close(); }
  const next = await start();
  next.close();
  assert.equal(next.origin, fallback.origin);
});

test('invalid or unwritable desktop preferences never override a successful loopback bind', async t => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'lookout-port-invalid-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const file = join(stateDirectory, 'desktop-port.json');
  const start = () => openDesktopBoard('http://127.0.0.1:4780', () => undefined,
    async () => new Response('ok'), { stateDirectory });
  for (const invalid of ['{', '{"port":65536}', '{"port":"https://other.invalid"}', '{"port":80}']) {
    await writeFile(file, invalid);
    const board = await start();
    board.close();
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.ok(saved.port >= 1024 && saved.port <= 65535);
    assert.equal(board.origin, 'http://127.0.0.1:' + saved.port);
  }
  await rm(file);
  await mkdir(file);
  const warnings = t.mock.method(console, 'warn', () => {});
  const board = await start();
  t.after(board.close);
  assert.equal(await (await fetch(board.origin)).text(), 'ok');
  assert.equal(warnings.mock.callCount(), 1);
});

test('paired desktop sends delegation reads and actions to its hub only', async t => {
  const paired = { id: 'pc', origin: 'https://hub.example' };
  const board = await openDesktopBoard('http://127.0.0.1:4780', () => paired, async (url, options) =>
    Response.json({ url, origin: options.headers.Origin, action: options.headers['x-agent-lookout-action'],
      etag: options.headers['If-None-Match'] }));
  t.after(board.close);
  const path = '/api/v2/delegations';
  const latest = await fetch(board.origin + path, { headers: { 'If-None-Match': '"fixture"' } });
  assert.deepEqual(await latest.json(), { url: paired.origin + path, etag: '"fixture"' });
  assert.equal((await fetch(board.origin + path, { method: 'POST', headers: { Origin: 'https://other.example' } })).status, 403);
  const result = await fetch(board.origin + path, { method: 'POST',
    headers: { Origin: board.origin, 'X-Agent-Lookout-Action': 'board-delegation' }, body: '{}' });
  assert.deepEqual(await result.json(), { url: paired.origin + path, origin: paired.origin, action: 'board-delegation' });
});

test('a desktop project is bound to its pairing and survives a restart with an older hub', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lookout-bound-projects-'));
  const original = { id: 'pc', origin: 'https://hub.example' };
  let pair = original;
  const tasks = ['one', 'two'].map(name => ({ id:'codex:' + name, title:name, tool:'codex', surface:'CLI', status:'idle' }));
  const start = () => openDesktopBoard('http://127.0.0.1:1', () => pair, async url => {
    assert.ok(url.endsWith('/api/v2/snapshot'));
    return Response.json({ tasks, tools:[], devices:[], capabilities:{delegations:true} });
  }, { stateDirectory:dir, projectRoot:join(dir,'projects') });
  let board = await start();
  t.after(async () => { board.close(); await rm(dir, { recursive:true, force:true }); });
  // The restarted Electron window has a new connection pool. Do not reuse the old listener's sockets.
  const client = (url, options) => fetch(url, { ...options, headers: { ...options?.headers, Connection:'close' } });
  const post = (path, body) => client(board.origin + '/api/v2/teams' + path, {
    method:'POST', headers:{ Origin:board.origin, 'Content-Type':'application/json', 'X-Agent-Lookout-Action':'board-delegation' },
    body:JSON.stringify(body),
  });
  const read = async () => (await (await client(board.origin + '/api/v2/teams')).json()).projects;
  const info = await (await client(board.origin + '/api/v2/snapshot')).json();
  assert.equal(info.capabilities.localTeams,true);
  assert.equal(info.capabilities.teams,false);
  const draft = { id:crypto.randomUUID(), title:'项目', goal:'联调', notes:'', rounds:1, budget:0,
    leader:'pc|codex:one', members:[{id:'pc|codex:two'}] };
  assert.equal((await post('',draft)).status,200);
  assert.equal((await post('/' + draft.id,{revision:1,action:'pause'})).status,200);
  assert.equal((await read())[0].paused,true);
  pair = { ...pair, origin:'https://new.example' };
  assert.deepEqual(await read(),[]);
  board.close();
  pair = original;
  board = await start();
  assert.equal((await read())[0].id,draft.id);
  const manual = { ...draft, id:crypto.randomUUID(), assignments:{ M1:'独立验证' },
    members:[{id:'pc|codex:two',prompt:'只检查 Android'}],
    policy:{mode:'discuss',maxRounds:2,interventions:1,quietMinutes:15,progress:false} };
  const review = await (await post('',manual)).json();
  assert.equal(review.stage,'review');
  assert.equal(review.jobs.length,0);
  assert.equal(review.members[0].prompt,'只检查 Android');
});
