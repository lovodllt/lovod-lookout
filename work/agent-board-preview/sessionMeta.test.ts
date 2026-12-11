import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('collector and hub share atomic metadata updates, preserve clears and keep source sessions intact', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'lookout-session-meta-'));
  const children: ReturnType<typeof spawn>[] = [];
  async function start(name: string, collector?: string) {
    const child = spawn(process.execPath, ['--experimental-transform-types', fileURLToPath(new URL(name, import.meta.url))], {
      cwd: home, windowsHide: true,
      env: {
        HOME: home, USERPROFILE: home, SYSTEMROOT: process.env.SYSTEMROOT, PATH: home,
        BOARD_PORT: '0', BOARD_CONFIG_PATH: join(home, 'config.json'), BOARD_INTERVENTION_DB: join(home, 'messages.sqlite'),
        BOARD_SYNC_PORT: '0', BOARD_SYNC_STATE: join(home, 'devices.json'), BOARD_SYNC_BOARD: collector,
      },
    });
    children.push(child);
    let stderr = '';
    child.stderr.on('data', chunk => stderr += String(chunk));
    const [startup] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(6000) });
    const origin = String(startup).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(origin, stderr);
    return origin;
  }

  const request = (origin: string, path: string, init?: RequestInit) => fetch(origin + path, {
    ...init, signal: AbortSignal.timeout(4000),
  });
  const snapshot = async (origin: string) => (await request(origin, '/api/v2/snapshot')).json();
  const taskId = 'codex:' + randomUUID();
  const patch = (origin: string, body: unknown, id = taskId, headers = {}) =>
    request(origin, '/api/v2/tasks/' + encodeURIComponent(id) + '/meta', {
      method: 'PATCH', body: JSON.stringify(body), headers: {
        Origin: origin, 'Content-Type': 'application/json', 'X-Agent-Lookout-Action': 'board-session-meta', ...headers,
      },
    });
  try {
    const timestamp = new Date().toISOString();
    const day = timestamp.slice(0, 10);
    const folder = join(home, '.codex', 'sessions', ...day.split('-'));
    await mkdir(folder, { recursive: true });
    const id = taskId.slice(6);
    await writeFile(join(folder, `rollout-${day}T10-12-00-${id}.jsonl`), [
      { timestamp, type: 'session_meta', payload: { id, timestamp, cwd: home, source: 'vscode', originator: 'Codex Desktop' } },
      { timestamp, type: 'event_msg', payload: { type: 'task_started', turn_id: 'test' } },
      { timestamp, type: 'event_msg', payload: { type: 'user_message', message: 'Fixture session' } },
    ].map(entry => JSON.stringify(entry) + '\n').join(''));

    const collector = await start('server.ts');
    const original = await snapshot(collector);
    assert.equal(original.capabilities.sessionMeta, true);
    assert.equal(original.tasks[0]?.id, taskId);
    const hub = await start('syncHub.ts', collector);
    const hubId = 'local|' + taskId;
    for (let attempt = 0; attempt < 60 && !(await snapshot(hub)).tasks.length; attempt++) await delay(50);
    assert.equal((await snapshot(hub)).tasks[0]?.id, hubId);

    for (const origin of [collector, hub]) {
      assert.equal((await patch(origin, { pinned: true }, taskId, { Origin: 'http://127.0.0.1:1' })).status, 403);
      assert.equal((await patch(origin, { pinned: true }, taskId, { 'X-Agent-Lookout-Action': 'board-session-message' })).status, 403);
      assert.equal((await patch(origin, { pinned: true }, taskId, { 'Content-Type': 'text/plain' })).status, 415);
      assert.equal((await patch(origin, { alias: 'a'.repeat(5000) })).status, 413);
      assert.equal((await patch(origin, { archived: true }, 'missing')).status, 404);
      for (const invalid of [null, {}, [], { pinned: 1 }, { updatedAt: 1 }, { alias: 'a'.repeat(81) },
        { tags: [5] }, { tags: ['a'.repeat(17)] }, { tags: Array(9).fill('a') }, { title: 'hijack' }]) {
        assert.equal((await patch(origin, invalid)).status, 400);
      }
    }
    const local = await patch(collector, { alias: '  本机  ', tags: ['#RGBD', 'rgbd', '回归'] });
    assert.equal(local.status, 200);
    const { meta } = await local.json();
    assert.ok(meta.updatedAt > 0);
    assert.deepEqual(meta, { alias: '本机', tags: ['RGBD', '回归'], updatedAt: meta.updatedAt });
    assert.deepEqual((await snapshot(hub)).tasks[0].meta, meta);

    const writes = await Promise.all([patch(hub, { archived: true }, hubId), patch(collector, { pinned: true })]);
    assert.deepEqual(writes.map(response => response.status), [200, 200]);
    const merged = (await snapshot(collector)).tasks[0];
    assert.equal(merged.title, original.tasks[0].title);
    assert.ok(merged.meta.updatedAt > meta.updatedAt);
    assert.deepEqual(merged.meta, { ...meta, pinned: true, archived: true, updatedAt: merged.meta.updatedAt });
    assert.deepEqual((await snapshot(hub)).tasks[0].meta, merged.meta);
    if (process.platform !== 'win32') assert.equal((await stat(join(home, 'session-meta.sqlite'))).mode & 0o777, 0o600);

    const reopened = await start('server.ts');
    assert.deepEqual((await snapshot(reopened)).tasks[0].meta, merged.meta);
    const reset = await patch(hub, { archived: false, pinned: false, tags: [], alias: '' }, hubId);
    const cleared = (await reset.json()).meta;
    assert.ok(cleared.updatedAt > merged.meta.updatedAt);
    assert.deepEqual(cleared, { updatedAt: cleared.updatedAt });
    assert.deepEqual((await snapshot(collector)).tasks[0].meta, cleared);
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }));
    await rm(home, { recursive: true, force: true });
  }
});
