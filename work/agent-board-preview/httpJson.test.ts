import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import test, { type TestContext } from 'node:test';
import { readSyncSnapshot } from '../agent-board-desktop/snapshotFetch.mjs';
import { prepareSnapshot, sendJsonGet, sendSnapshot } from './httpJson.ts';

async function listen(t: TestContext, handle: RequestListener) {
  const server = createServer(handle).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return (headers: Record<string, string> = {}) =>
    fetch('http://127.0.0.1:' + address.port, { headers, signal: AbortSignal.timeout(3000) });
}

test('polls share a weak revision across JSON encodings and invalidate it on content changes', async t => {
  const data = { steps: [{ title: '运行测试', output: '完成\n'.repeat(1000) }] };
  const raw = JSON.stringify(data);
  let value: unknown = data;
  const get = await listen(t, (request, response) => sendJsonGet(request, response, value, value !== data));
  const zipped = await get({ 'Accept-Encoding': 'br, GZip;q=0.8' });
  const tag = zipped.headers.get('etag')!;
  assert.match(tag, /^W\/"[^"]+"$/);
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  assert.equal(zipped.headers.get('cache-control'), 'no-store');
  assert.equal(zipped.headers.get('vary'), 'Accept-Encoding');
  assert.ok(Number(zipped.headers.get('content-length')) < Buffer.byteLength(raw));
  assert.deepEqual(await zipped.json(), data);

  value = Buffer.from(raw);
  const plain = await get({ 'Accept-Encoding': '*;q=1, gzip;q=0' });
  assert.equal(plain.headers.get('etag'), tag);
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(plain.headers.get('content-length'), String(Buffer.byteLength(raw)));
  assert.equal(await plain.text(), raw);

  value = raw;
  const same = await get({ 'If-None-Match': '"older", ' + tag.slice(2) });
  assert.equal(same.status, 304);
  assert.equal(same.headers.get('etag'), tag);
  assert.equal(same.headers.get('cache-control'), 'no-store');
  assert.equal(same.headers.get('content-encoding'), null);
  assert.equal(await same.text(), '');

  value = '{"steps":[]}';
  const changed = await get({ 'If-None-Match': tag, 'Accept-Encoding': 'gzip' });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), tag);
  assert.equal(changed.headers.get('content-encoding'), null);
  assert.deepEqual(await changed.json(), { steps: [] });
});

test('the existing snapshot reader refreshes local and hub clocks without reloading tasks', async t => {
  const local = { generatedAt: 10, tasks: [{ id: 'example' }], tools: [] };
  let respond = prepareSnapshot(local);
  const get = await listen(t, (request, response) => respond(request, response));
  const first = await readSyncSnapshot<typeof local>(get);
  respond = prepareSnapshot({ ...local, generatedAt: 20 });
  const refreshed = await readSyncSnapshot(get, first);
  assert.equal(refreshed.snapshot.tasks, first.snapshot.tasks);
  assert.equal(refreshed.snapshot.generatedAt, 20);

  const hub = { ...local, devices: [{ id: 'a', lastSeen: 4 }, { id: 'b' }] };
  respond = prepareSnapshot(hub);
  const before = await readSyncSnapshot<typeof hub>(get);
  const devices = [{ id: 'a', lastSeen: 12 }, { id: 'b', lastSeen: 13 }];
  respond = (request, response) => sendSnapshot(request, response, { ...hub, generatedAt: 30, devices });
  const after = await readSyncSnapshot(get, before);
  assert.equal(after.snapshot.tasks, before.snapshot.tasks);
  assert.deepEqual(after.snapshot.devices, devices);
  assert.equal(after.snapshot.generatedAt, 30);

  respond = prepareSnapshot({ ...hub, readOnly: true });
  const restricted = await get({ 'If-None-Match': before.etag! });
  assert.equal(restricted.status, 200);
  assert.equal((await restricted.json()).readOnly, true);
});

test('oversized clock headers fall back to the full snapshot', async t => {
  const devices = Array.from({ length: 320 }, (_, id) => ({ id, lastSeen: 1_700_000_000_000 }));
  const data = { generatedAt: 10, devices };
  const get = await listen(t, prepareSnapshot(data));
  const result = await get({ 'If-None-Match': '*' });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('etag'), null);
  assert.equal(result.headers.get('x-lookout-snapshot-times'), null);
  assert.deepEqual(await result.json(), data);
});
