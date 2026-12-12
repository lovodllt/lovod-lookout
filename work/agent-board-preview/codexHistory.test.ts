import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { codexSurface, createLogReader } from './logs.ts';
import { DAY_MS, HISTORY_AVAILABLE_MS, visibleSession } from './sessionVisibility.ts';

test('Codex distinguishes clients sharing the vscode source by known originators', () => {
  assert.equal(codexSurface({ source: 'vscode', originator: 'codex_cli_rs' }), 'terminal');
  assert.equal(codexSurface({ source: 'vscode', originator: 'codex_work_desktop' }), 'desktop');
  assert.equal(codexSurface({ source: 'vscode', originator: 'Codex Desktop' }), 'desktop');
  assert.equal(codexSurface({ source: 'vscode', originator: 'codex_vscode' }), 'vscode');
  assert.equal(codexSurface({ source: 'cli' }), 'terminal');
});

test('Codex history uses recorded activity times even when old rollouts are touched', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lookout-codex-history-'));
  const now = Date.now();
  const oldMeta = now - 40 * DAY_MS;
  const day = new Date(oldMeta).toISOString().slice(0, 10);
  const folder = join(home, 'sessions', ...day.split('-'));
  const row = (at: number, type: string, payload: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload }) + '\n';

  async function rollout(activityAt: number, compressed = false) {
    const id = randomUUID();
    const file = join(folder, `rollout-${day}T10-12-00-${id}.jsonl` + (compressed ? '.zst' : ''));
    const content = row(oldMeta, 'session_meta', {
      id, cwd: home, source: 'vscode', originator: 'codex_work_desktop', timestamp: new Date(oldMeta).toISOString(),
    }) + row(activityAt - 1000, 'event_msg', { type: 'task_complete' })
      + row(activityAt, 'event_msg', { type: 'thread_settings_applied' });
    await writeFile(file, compressed ? zstdCompressSync(content) : content);
    await utimes(file, new Date(now), new Date(now));
    return 'codex:' + id;
  }

  try {
    await mkdir(folder, { recursive: true });
    const historyAt = now - 10 * DAY_MS;
    const recentAt = now - 60_000;
    const [older, compressed, recent, expired] = await Promise.all([
      rollout(historyAt), rollout(historyAt, true), rollout(recentAt), rollout(now - 35 * DAY_MS),
    ]);
    const logs = createLogReader({ AGENT_LOOKOUT_CODEX_HOME: home });
    const sessions = new Map((await logs.supplement([])).map(session => [session.id, session]));

    for (const id of [older, compressed]) {
      const session = sessions.get(id);
      assert.ok(session);
      assert.equal(session.lastWriteAt, historyAt);
      assert.equal(session.surface, 'desktop');
      assert.equal(visibleSession('unknown', session.lastWriteAt, now), false);
      assert.equal(visibleSession('unknown', session.lastWriteAt, now, HISTORY_AVAILABLE_MS), true);
    }
    assert.equal(sessions.get(recent)?.lastWriteAt, recentAt);
    assert.equal(sessions.has(expired), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
