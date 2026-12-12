import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { commandApprovals } from './commandApprovals.ts';
import { createDelegations } from './delegations.ts';
import type { BoardRequest } from './syncProtocol.ts';

const origin = 'http://127.0.0.1:4781';
const path = '/api/v2/delegations';
function harness(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'lookout-delegations-'));
  const state = join(dir, 'state');
  const store = createDelegations(state);
  t.after(() => { store.close(); rmSync(dir, { force: true, recursive: true }); });
  const calls: BoardRequest[] = [];
  const tasks = ['local|codex:one', 'worker|codex:two'].map(id => ({
    id, title: id, surface: 'CLI', tool: 'codex' as const, status: 'idle' as const, deviceOnline: true,
  }));
  const draft = { title: '检查改动', instruction: '核对状态', acceptanceCriteria: '回归验证',
    requestId: randomUUID(), fromTaskId: tasks[0].id, toTaskId: tasks[1].id };
  const response = { mode: 'queue', messages: [] as object[], conversation: [] as object[], fail: false };
  const ctx = { tasks, local: false, transfer: async (device: string, request: BoardRequest) => {
    assert.equal(device, 'worker');
    calls.push(request);
    if (request.body && response.fail) throw new Error('offline');
    const data = request.body ? { id: JSON.parse(request.body).requestId, state: 'queued' } : response;
    return { status: 200, type: 'application/json', body: Buffer.from(JSON.stringify(data)).toString('base64') };
  } };
  const call = (suffix = '', body?: object, source = origin) => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body ?? {}))]), {
      method: body ? 'POST' : 'GET', headers: { origin: source, 'content-type': 'application/json', 'x-agent-lookout-action': 'board-delegation' },
    }) as IncomingMessage;
    return store.handle(request, new URL(path + suffix, origin), origin, ctx) as Promise<any>;
  };
  const act = (action: string, revision: number, extra: object = {}) => call('/' + draft.requestId + '/' + action, { revision, ...extra });
  return { ctx, calls, call, act, draft, response };
}

test('save and review are separate from sending, idempotent and protected from stale revisions', async t => {
  const { ctx, calls, call, act, draft } = harness(t);
  await assert.rejects(call('', draft, 'https://other.test'), /看板内操作/);
  await assert.rejects(call('', { ...draft, dispatch: true }), /单独发送/);
  await assert.rejects(call('', { ...draft, toTaskId: draft.fromTaskId }), /不同/);
  await assert.rejects(call('', { ...draft, fromTaskId: undefined }), /领导者/);
  await assert.rejects(call('', { ...draft, fromTaskId: 'missing' }), /领导者/);
  ctx.tasks[0].deviceOnline = false;
  await assert.rejects(call('', draft), /领导者设备/);
  ctx.tasks[0].deviceOnline = true;
  const item = await call('', draft);
  assert.equal(item.status, 'pending');
  assert.equal((await call('', draft)).revision, 1);
  await assert.rejects(call('', { ...draft, title: 'other' }), /协作单已变化/);
  await assert.rejects(act('verify', 1), /协作单已变化/);
  assert.equal((await call()).items.length, 1);
  ctx.local = true;
  assert.equal((await call()).items.length, 0);
  await assert.rejects(act('cancel', 1), /未找到/);
  ctx.local = false;
  const delivered = await act('deliver', 1, { deliverable: '已在本地验证' });
  assert.equal(delivered.status, 'delivered');
  await assert.rejects(act('verify', 1), /协作单已变化/);
  assert.equal((await act('verify', 2)).status, 'verified');
  await assert.rejects(act('cancel', 3), /协作单已变化/);
  assert.equal(calls.length, 0);
});

test('only one concurrent dispatch is sent, and only its own completed receipt moves to review', async t => {
  const { call, calls, draft, act, response } = harness(t);
  const saved = await call('', draft);
  const attempts = await Promise.allSettled([act('dispatch', 1), act('dispatch', 1)]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  const sent = calls.filter(r => r.method === 'POST');
  assert.equal(sent.length, 1);
  const { requestId, text, mode } = JSON.parse(sent[0].body!);
  assert.equal(text, saved.message);
  assert.equal(mode, 'queue');
  const item = (await call()).items[0];
  assert.equal(item.receiptId, requestId);
  response.messages = [{ id: 'not-this-one', state: 'completed' }];
  const notYet = await act('check', item.revision);
  assert.equal(notYet.delivery, 'unconfirmed');
  response.messages = [{ id: requestId, state: 'processing', deliveryConfirmed: true }];
  const working = await act('check', notYet.revision);
  assert.equal(working.status, 'working');
  response.messages = [{ id: requestId, state: 'completed', conversationMessageId: 'mine' }];
  response.conversation = [{ id: 'mine', role: 'user', turnId: 'exact' },
    { role: 'assistant', phase: 'final', text: '匹配的结果', turnId: 'exact' },
    { role: 'assistant', phase: 'final', text: '无关内容', turnId: 'other' }];
  const review = await act('check', working.revision);
  assert.equal(review.deliverable, '匹配的结果');
  const revised = await act('reject', review.revision, { note: '补测试' });
  assert.equal(revised.status, 'rejected');
  assert.match(revised.message, /补测试/);
  assert.equal(calls.filter(r => r.method === 'POST').length, 1);
  const retry = await act('dispatch', revised.revision);
  assert.notEqual(retry.receiptId, requestId);
  assert.equal(retry.deliverable, undefined);
});

test('an automatic title does not repeat the shared objective in outgoing prompts', async t => {
  const { call, draft } = harness(t);
  const saved = await call('', { ...draft, instruction: draft.title + '\n\n你的分工\n独立复测' });
  assert.equal(saved.message.split(draft.title).length, 2);
  assert.match(saved.message, /独立复测/);
});

test('offline or unsupported targets are blocked, and lost responses cannot silently resend', async t => {
  const { ctx, calls, call, draft, act, response } = harness(t);
  await call('', draft);
  ctx.tasks[1].deviceOnline = false;
  await assert.rejects(act('dispatch', 1), /离线/);
  ctx.tasks[1].deviceOnline = true;
  response.mode = '';
  await assert.rejects(act('dispatch', 1), /不支持/);
  response.mode = 'resume';
  response.fail = true;
  const lost = await act('dispatch', 1);
  assert.equal(lost.delivery, 'unconfirmed');
  await assert.rejects(act('dispatch', lost.revision), /变化/);
  assert.equal(calls.filter(r => r.method === 'POST').length, 1);
  assert.equal((await act('cancel', lost.revision)).status, 'cancelled');
});

test('command callbacks are single use, scoped to a live thread and turn, with resolution distinct from send', async () => {
  const inbox = commandApprovals('thread');
  const params = { threadId: 'thread', turnId: 'round', cwd: '/project', command: 'npm test' };
  const method = 'item/commandExecution/requestApproval';
  for (const change of [{ threadId: 'other' }, { kind: 'writeStdin' }, { networkApprovalContext: {} }, { command: '' }])
    inbox.observe({ method, id: 8, params: { ...params, ...change } });
  assert.deepEqual(inbox.list(), []);
  inbox.observe({ method, id: 8, params });
  const { id } = inbox.list()[0];
  const answers: unknown[] = [];
  const answer = async (wire: unknown, result: unknown) => {
    answers.push([wire, result]);
    inbox.observe({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: wire } });
  };
  const active = async () => 'round';
  await assert.rejects(inbox.decide(id, 'always', active, answer), /单次/);
  await assert.rejects(inbox.decide(id, 'approve', async () => 'wrong', answer), /变化/);
  assert.equal((await inbox.decide(id, 'reject', active, answer)).state, 'resolved');
  await assert.rejects(inbox.decide(id, 'approve', active, answer), /失效/);
  assert.deepEqual(answers, [[8, { decision: 'decline' }]]);
  inbox.observe({ method, id: 9, params });
  const lost = inbox.list()[0].id;
  assert.equal((await inbox.decide(lost, 'approve', active, async () => { throw Error(); })).state, 'unconfirmed');
  await assert.rejects(inbox.decide(lost, 'approve', active, answer), /已提交/);
});
