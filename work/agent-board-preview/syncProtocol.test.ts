import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canMigrateSyncUrl, compactSnapshot, requestTask, syncHeartbeat, syncReconnectDelay, taskRoute } from './syncProtocol.ts';

test('sync tolerates a missed pong and disconnects after two unanswered pings', () => {
  const heartbeat = syncHeartbeat();
  assert.equal(heartbeat.canPing(), true);
  assert.equal(heartbeat.canPing(), true);
  heartbeat.pong();
  assert.equal(heartbeat.canPing(), true);
  assert.equal(heartbeat.canPing(), true);
  assert.equal(heartbeat.canPing(), false);
});

test('retries are spread out without exceeding the reconnect limit', () => {
  assert.equal(syncReconnectDelay(0, () => 0), 2800);
  assert.equal(syncReconnectDelay(1, () => 0.5), 6300);
  assert.equal(syncReconnectDelay(12, () => 1), 30_000);
});

test('sync snapshot shares progress while deferring chat and local file context', () => {
  const result = compactSnapshot({
    tools: [{ id: 'codex', name: 'Codex', surfaces: ['CLI'], counts: {} }],
    tasks: [{
      id: 'codex:same-id', tool: 'codex', surface: 'CLI', title: 'Tests', status: 'working', updatedAt: 1,
      attachedTo: 'codex:parent',
      stage: { source: 'rules', task: '跑测试', progress: '已通过三组', raw: 'private' },
      goal: 'private goal', lastMessage: { text: 'private chat' }, cwd: '/private',
      files: [{ path: '/private/test.ts', op: 'modify' }], stats: { filesChanged: 1 },
      current: { command: 'private command' }, waiting: { reason: 'question', text: 'private question' },
      questionKey: 'question-1', messageAt: 2, turnOutcome: 'done', turn: { startedAt: 1, endedAt: 2 },
      tokens: { input: 4_200_000, output: 8_200, contextPct: 62, raw: 'private' },
    }],
  });
  assert.deepEqual(result.tasks[0].stage, { source: 'rules', task: '跑测试', progress: '已通过三组', at: undefined });
  for (const key of ['goal', 'lastMessage', 'messageAt', 'cwd', 'current', 'files']) assert.ok(!Object.hasOwn(result.tasks[0], key));
  assert.equal(result.tasks[0].stats.filesChanged, 1);
  assert.deepEqual(result.tasks[0].waiting, { reason: 'question' });
  assert.equal(compactSnapshot(result).tasks[0].questionKey, 'question-1');
  assert.equal(result.tasks[0].turnOutcome, 'done');
  assert.equal(result.tasks[0].turn.endedAt, 2);
  assert.equal(result.tasks[0].attachedTo, 'codex:parent');
  assert.deepEqual(compactSnapshot(result).tasks[0].tokens, { input: 4_200_000, output: 8_200, contextPct: 62 });
});

test('sync omits missing token statistics and ignores invalid counters', () => {
  const task = { id: 'codex:job', tool: 'codex', title: 'Job', status: 'working', updatedAt: 1 };
  const { tasks } = compactSnapshot({ tools: [], tasks: [
    task, { ...task, tokens: { input: -1, output: '50', contextPct: 150 } }, { ...task, tokens: { output: 0, contextPct: 0 } },
  ] });
  assert.equal(tasks[0].tokens, undefined);
  assert.equal(tasks[1].tokens, undefined);
  assert.deepEqual(tasks[2].tokens, { input: undefined, output: 0, contextPct: 0 });
});

test('sync carries only recognized and unexpired subscription quota fields', () => {
  const now = Date.now();
  const result = compactSnapshot({
    tools: [], tasks: [],
    quotas: {
      codex: { updatedAt: now, weekly: { remainingPct: 0, resetsAt: now + 60_000, raw: 'private' } },
      gemini: { updatedAt: now, weekly: { remainingPct: 90, resetsAt: now - 10 }, fiveHour: { remainingPct: 101 } },
      claude: { updatedAt: now + 600_000, weekly: { remainingPct: 50 } },
      dsh: { updatedAt: now, weekly: { remainingPct: 50 }, balance: 'private' },
    },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result.quotas)), {
    codex: { updatedAt: now, weekly: { remainingPct: 0, resetsAt: now + 60_000 } },
  });
  assert.equal(compactSnapshot({ tools: [], tasks: [] }).quotas, undefined);
});

test('a sync connector accepts only explicit local task routes', async () => {
  assert.deepEqual(taskRoute('/api/v2/tasks/codex%3Aone/messages'), { id: 'codex:one', detail: 'messages', search: '' });
  assert.equal(taskRoute('//outside.example/api/v2/tasks/codex%3Aone/messages'), undefined);
  await assert.rejects(requestTask('http://127.0.0.1:4780', { method: 'POST', path: '/api/v2/settings/summarizer', body: '{}' }), { status: 404 });
  await assert.rejects(requestTask('http://127.0.0.1:4780', { method: 'POST', path: '/api/v2/tasks/codex%3Aone/timeline', body: '{}' }), { status: 404 });
});

test('an existing registration can only migrate to an HTTPS host in the same tailnet on the same port', () => {
  const old = new URL('https://old.tail123.ts.net');
  assert.equal(canMigrateSyncUrl(old, new URL('https://new.tail123.ts.net')), true);
  for (const address of ['https://new.tail456.ts.net', 'https://new.example.com', 'http://new.tail123.ts.net', 'https://new.tail123.ts.net:8443']) {
    assert.equal(canMigrateSyncUrl(old, new URL(address)), false);
  }
});
