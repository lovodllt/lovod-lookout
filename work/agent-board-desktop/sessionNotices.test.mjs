import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { desktopNotices } from './desktopNotices.mjs';
import { createNoticeTracker, defaultNoticePreferences, noticePreferences } from './sessionNotices.mjs';

const task = { id: 'remote:task', deviceId: 'remote', title: '会话' };
const question = { ...task, questionKey: 'first' };
const completed = endedAt => ({ ...task, turn: { endedAt }, turnOutcome: 'done' });

test('notification settings default to disabled and retain individual choices', () => {
  assert.deepEqual(noticePreferences(null), defaultNoticePreferences);
  assert.deepEqual(noticePreferences({ enabled: false, question: false, completed: true }),
    { enabled: false, question: false, completed: true });
});

test('question notices skip history, duplicates, and permission requests', () => {
  const read = createNoticeTracker();
  assert.deepEqual(read([question]), []);
  assert.deepEqual(read([question]), []);
  assert.deepEqual(read([{ ...task, waiting: { reason: 'permission' } }]), []);
  assert.deepEqual(read([question]), []);
  assert.deepEqual(read([{ ...question, questionKey: 'second' }]),
    [{ taskId: task.id, title: task.title, kind: 'question' }]);
});

test('completion notices require a successful new turn and survive reconnection', () => {
  const read = createNoticeTracker();
  assert.deepEqual(read([completed(100)], 200), []);
  assert.deepEqual(read([{ ...completed(250), turnOutcome: 'failed' }], 300), []);
  assert.deepEqual(read([{ ...completed(350), turnOutcome: 'aborted' }], 400), []);
  assert.deepEqual(read([{ ...completed(500), deviceOnline: false }], 500), []);
  assert.deepEqual(read([completed(500)], 600), [{ taskId: task.id, title: task.title, kind: 'completed' }]);
  assert.deepEqual(read([completed(500)], 700), []);
  assert.deepEqual(read([completed(500), { ...completed(500), id: 'remote:older' }], 800), []);
  assert.deepEqual(read([completed(500), { ...completed(850), id: 'remote:new' }], 900),
    [{ taskId: 'remote:new', title: task.title, kind: 'completed' }]);
});

test('interim replies stay silent until the turn completes', () => {
  const read = createNoticeTracker();
  assert.deepEqual(read([task], 100), []);
  assert.deepEqual(read([{ ...task, messageAt: 90 }], 110), []);
  assert.deepEqual(read([{ ...task, messageAt: 95 }], 115), []);
  const reply = { ...task, messageAt: 120 };
  assert.deepEqual(read([reply], 130), []);
  assert.deepEqual(read([{ ...reply, ...completed(120) }], 140), [{ taskId: task.id, title: task.title, kind: 'completed' }]);
  assert.deepEqual(read([completed(120)], 150), []);
});

test('a turn waiting for an answer only triggers the question reminder', () => {
  const read = createNoticeTracker();
  assert.deepEqual(read([task], 100), []);
  assert.deepEqual(read([{ ...completed(120), questionKey: 'await-answer' }], 125),
    [{ taskId: task.id, title: task.title, kind: 'question' }]);
  assert.deepEqual(read([completed(120)], 130), []);
  assert.deepEqual(read([completed(145)], 150), [{ taskId: task.id, title: task.title, kind: 'completed' }]);
});

test('desktop foreground updates are acknowledged without emitting reminders', { timeout: 12_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lookout-notices-'));
  await writeFile(join(directory, 'notification-settings.json'), '{"enabled":true}');
  let foreground = true;
  let reads = 0;
  let current = task;
  const events = [];
  const notices = await desktopNotices(directory, async () => { reads++; return [current]; }, event => events.push(event), () => foreground);
  t.after(async () => { notices.close(); await rm(directory, { recursive: true, force: true }); });
  async function waitForReads(target) {
    while (reads < target) await delay(25);
  }
  await waitForReads(1);
  current = completed(Date.now() + 1);
  await waitForReads(2);
  assert.deepEqual(events, []);
  foreground = false;
  current = { ...current, questionKey: 'wait-in-background' };
  await waitForReads(3);
  assert.deepEqual(events.map(event => event.kind), ['question']);
});
