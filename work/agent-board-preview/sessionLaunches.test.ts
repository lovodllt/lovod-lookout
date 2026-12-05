import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { codexModelOptions, sendNativeCodexMessage, startCodexSession } from './codexControls.ts';
import { antigravityModels, createSessionLaunches } from './sessionLaunches.ts';
import type { CodexConnection } from './codexRpc.ts';

test('Codex exposes only the speeds advertised for each model', () => {
  const models = codexModelOptions([
    { model: 'native', serviceTiers: [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }] },
    { model: 'legacy', additionalSpeedTiers: ['fast', 'priority', 'invalid tier'] },
    { model: 'standard', serviceTiers: [], additionalSpeedTiers: ['fast'] },
  ]);
  assert.deepEqual(models.map(model => model.serviceTiers?.map(tier => tier.id)), [
    ['priority', 'ultrafast'], ['priority'], undefined,
  ]);
});

test('Antigravity lists actual model variants as separate effort choices', () => {
  assert.deepEqual(antigravityModels([
    'Fetching available models...',
    'gemini-foo-high\tGemini Foo (High)',
    'gemini-foo-low\tGemini Foo (Low)',
    'orchestrator\tOrchestrator',
  ].join('\n')), [
    { id: 'gemini-foo', name: 'Gemini Foo', efforts: ['high', 'low'], defaultEffort: 'high' },
    { id: 'orchestrator', name: 'Orchestrator' },
  ]);
});

test('new sessions keep one launch per request and reject unsupported effort', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lookout-launches-'));
  const taskId = 'codex:' + randomUUID();
  const started: unknown[] = [];
  const result = Promise.withResolvers<{ state: 'started'; taskId: string }>();
  const codex = {
    available: async () => true,
    models: async () => [{ id: 'native', name: 'Native', efforts: ['high', 'low'] }],
    start: async (message: unknown) => { started.push(message); return result.promise; },
  };
  const missing = { ...codex, available: async () => false };
  const path = join(dir, 'launches.sqlite');
  const providers = { codex, claude: missing, gemini: missing, dsh: missing };
  const launches = createSessionLaunches(path, providers);
  t.after(async () => { launches.close(); await rm(dir, { recursive: true, force: true }); });
  assert.deepEqual(await launches.available(), ['codex']);
  const body = { requestId: randomUUID(), text: 'hello', model: 'native', effort: 'high' };
  assert.throws(() => launches.submit('codex', { ...body, model: undefined }), /模型或思考强度格式不正确/);
  assert.equal(launches.submit('codex', body).state, 'starting');
  assert.equal(launches.submit('codex', body).state, 'starting');
  assert.throws(() => launches.submit('codex', { ...body, text: 'changed' }));
  await setImmediate();
  assert.equal(started.length, 1);
  result.resolve({ state: 'started', taskId });
  await setImmediate();
  assert.equal(launches.receipt('codex', body.requestId).taskId, taskId);
  const reopened = createSessionLaunches(path, providers);
  try { assert.equal(reopened.submit('codex', body).state, 'started'); }
  finally { reopened.close(); }
  const bad = { ...body, requestId: randomUUID(), effort: 'max' };
  launches.submit('codex', bad);
  await setImmediate();
  assert.equal(launches.receipt('codex', bad.requestId).state, 'rejected');
  assert.equal(started.length, 1);
});

test('Codex starts a new thread and its first turn with the selected model and effort', async () => {
  const id = randomUUID();
  const thread = randomUUID();
  const calls: [string, Record<string, unknown>][] = [];
  const conn = { request: async (method: string, params: Record<string, unknown>) => {
    calls.push([method, params]);
    return method === 'thread/start' ? { thread: { id: thread } } : { turn: { id: 'turn-1' } };
  }, close() {} } as unknown as CodexConnection;
  const result = await startCodexSession({ id, model: 'gpt-example', effort: 'high', text: 'first turn' }, async () => conn);
  assert.deepEqual(result, { state: 'started', taskId: 'codex:' + thread });
  assert.deepEqual(calls.map(([m]) => m), ['thread/start', 'turn/start']);
  assert.deepEqual(calls[0][1].config, { model_reasoning_effort: 'high' });
  assert.equal(calls[1][1].effort, 'high');
  assert.equal(calls[1][1].clientUserMessageId, id);
});

test('Codex forwards a requested effort when preparing a queued message', async () => {
  const threadId = randomUUID();
  const requestId = randomUUID();
  const config: unknown[] = [];
  const active = { id: threadId, model: 'example', modelProvider: 'effort-queue-test', reasoningEffort: 'low', status: { type: 'active' } };
  const conn = { request: async (method: string, params: unknown) => {
    if (method === 'thread/read') return { thread: active };
    if (method === 'model/list') return { data: [{ id: 'example', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] };
    if (method === 'thread/settings/update') { config.push(params); return {}; }
    if (method === 'thread/queue/add') return { queuedSubmission: { id: 'queue', clientUserMessageId: requestId } };
    throw Error(method);
  }, close() {} } as unknown as CodexConnection;
  const result = await sendNativeCodexMessage(threadId, { text: 'follow-up', images: [], requestId, mode: 'queue',
    effort: 'high', mayResume: false }, async () => conn);
  assert.equal(result.state, 'queued');
  assert.deepEqual(config, [{ threadId, model: 'example', effort: 'high' }]);
});
