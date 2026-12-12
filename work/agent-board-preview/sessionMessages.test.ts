import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { parseAntigravity } from './activities.ts';
import { encodeAsyncAnswer, readAsyncPrompt } from './asyncQuestions.ts';
import { createSessionMessages, type MessageAction } from './sessionMessages.ts';
import { promoteCodexQueue, sendNativeCodexMessage, startCodexQueue } from './codexControls.ts';
import { CodexRpcError, type CodexConnection } from './codexRpc.ts';
import { messageDigest } from './traceFields.ts';

test('intervention queues an active thread once and updates only from matching turn evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-intervention-'));
  const path = join(dir, 'messages.sqlite');
  const calls: [string, string, MessageAction][] = [];
  const send: Parameters<typeof createSessionMessages>[1] = async (id, text, mode) => {
    calls.push([id, text, mode]);
    return { state: 'queued' };
  };
  const thread = randomUUID();
  const task = { id: 'codex:' + thread, tool: 'codex', surface: '桌面端', status: 'working' } as const;
  const body = { requestId: randomUUID(), text: '继续测试\n记录结果', mode: 'resume' };
  const messages = createSessionMessages(path, send, async () => true);
  const reopened = createSessionMessages(path, send, async () => true);
  try {
    assert.equal(messages.checkReceipt(task, body.requestId), null);
    const [first, duplicate] = await Promise.all([messages.submit(task, body), messages.submit(task, body)]);
    assert.deepEqual(calls, [[thread, body.text, 'queue']]);
    assert.equal(first.id, duplicate.id);
    assert.equal(reopened.checkReceipt(task, body.requestId)?.state, 'queued');
    assert.equal(reopened.checkReceipt({ ...task, id: 'codex:' + randomUUID() }, body.requestId), null);
    assert.equal((await reopened.submit(task, body)).state, 'queued');
    await assert.rejects(messages.submit(task, { ...body, text: '另一条消息' }), { status: 409 });
    await assert.rejects(messages.submit(task, { ...body, requestId: randomUUID() }), { status: 409 });
    assert.equal((await messages.list(task, {
      inputs: [{ digest: messageDigest(body.text), at: first.at - 1, turnId: 'old-turn' }],
      turns: [{ turnId: 'old-turn', outcome: 'completed' }],
    })).messages[0].state, 'queued');
    const inputs = [{ digest: messageDigest(body.text), at: first.at + 1, turnId: 'target-turn', messageId: 'user-line' }];
    const processing = (await messages.list(task, {
      inputs,
      turns: [{ turnId: 'another-turn', outcome: 'completed' }],
    })).messages[0];
    assert.equal(processing.state, 'processing');
    assert.equal(processing.conversationMessageId, 'user-line');
    assert.equal(processing.deliveryConfirmed, true);
    assert.equal((await reopened.list(task, {
      inputs, turns: [{ turnId: 'target-turn', outcome: 'completed' }],
    })).messages[0].state, 'completed');
    await assert.rejects(messages.submit({ ...task, surface: '云端' }, { ...body, requestId: randomUUID() }), { status: 409 });
    await assert.rejects(messages.submit(task, { ...body, requestId: randomUUID(), mode: 'steer' }), { status: 400 });
    const next = { requestId: randomUUID(), text: '继续下一轮', mode: 'queue' };
    assert.equal((await messages.submit({ ...task, status: 'finished' }, next)).state, 'queued');
    assert.deepEqual(calls, [[thread, body.text, 'queue'], [thread, next.text, 'resume']]);
  } finally {
    reopened.close();
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an IDE-labelled Codex thread can resume and queue only with a valid local ID', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lookout-ide-'));
  const thread = randomUUID();
  const task = { id: 'codex:' + thread, tool: 'codex', surface: 'IDE 扩展', status: 'idle' } as const;
  const calls: string[] = [];
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), async (id, _, mode) => {
    assert.equal(id, thread);
    calls.push(mode);
    return { state: 'queued' };
  }, async () => true);
  try {
    for (const status of ['idle', 'working'] as const) {
      const target = { ...task, status };
      const mode = status === 'idle' ? 'resume' : 'queue';
      assert.equal((await messages.list(target)).mode, mode);
      await messages.submit(target, { requestId: randomUUID(), mode, text: status });
    }
    for (const target of [{ ...task, id: 'local|' + task.id }, { ...task, surface: '云端' }]) {
      await assert.rejects(messages.submit(target, { requestId: randomUUID(), mode: 'resume', text: 'blocked' }), { status: 409 });
    }
    assert.deepEqual(calls, ['resume', 'queue']);
  } finally {
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('queued preview keeps attachment names and text together on an existing database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-message-preview-'));
  const path = join(dir, 'messages.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, digest TEXT NOT NULL, preview TEXT NOT NULL,
      mode TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, detail TEXT, turn_id TEXT
    )
  `);
  db.close();
  const task = { id: 'codex:' + randomUUID(), tool: 'codex', surface: '桌面端', status: 'working' } as const;
  const input = '检查材料。\n\n附件 notes.txt\n\n````\n长内容\n```\n````\n\n附件 outcome.md\n\n```\n对照结果\n```';
  const send: Parameters<typeof createSessionMessages>[1] = async (_id, text) => {
    assert.equal(text, input);
    return { state: 'queued' };
  };
  const messages = createSessionMessages(path, send, async () => true);
  const reopened = createSessionMessages(path, send, async () => true);
  try {
    const result = await messages.submit(task, {
      requestId: randomUUID(), text: input, mode: 'queue', images: ['data:image/png;base64,iVBORw0KGgo='],
    });
    assert.equal(result.text, '检查材料。');
    assert.deepEqual(result.files, [{ name: 'notes.txt' }, { name: 'outcome.md' }]);
    assert.deepEqual(result.images, [null]);
    const [queued] = (await reopened.list(task)).messages;
    assert.deepEqual(queued, { ...result, conversationMessageId: undefined, detail: '等待当前回合结束。' });
  } finally {
    reopened.close();
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an uploaded document reaches the conversation device and preserves its receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-message-files-'));
  const task = { id: 'codex:' + randomUUID(), tool: 'codex', surface: '桌面端', status: 'working' } as const;
  const requestId = randomUUID();
  const name = '资料.pdf';
  const content = Buffer.from('%PDF-1.7\nfixture\n');
  let delivered = '';
  let count = 0;
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), async (_id, text) => {
    delivered = text;
    count++;
    const stored = join(dir, 'message-attachments', requestId, '1', name);
    assert.deepEqual(await readFile(stored), content);
    assert.ok(text.includes(`## ${name}: ${stored}`));
    return { state: 'queued' };
  }, async () => true);
  try {
    const body = { requestId, mode: 'queue', text: '', files: [{ name, data: content.toString('base64') }] };
    const [sent, retried] = await Promise.all([messages.submit(task, body), messages.submit(task, body)]);
    assert.equal(sent.id, retried.id);
    assert.equal(count, 1);
    assert.deepEqual(sent.files, [{ name }]);
    const native = parseAntigravity(JSON.stringify({
      step_index: 1, type: 'USER_INPUT', created_at: new Date(sent.at).toISOString(),
      content: `<USER_REQUEST>\n${delivered}\n</USER_REQUEST>`,
    }));
    assert.deepEqual(native.conversation?.[0].files, [{ name }]);
    assert.equal(native.conversation?.[0].text, '请查看附上的文件。');
    const marked = (await messages.list(task, {
      inputs: [{ digest: messageDigest(delivered), at: sent.at + 1, turnId: 'turn', messageId: 'user-file' }], turns: [],
    })).messages[0];
    assert.equal(marked.conversationMessageId, 'user-file');
    assert.equal(marked.state, 'processing');
    await assert.rejects(messages.submit(task, { ...body, files: [{ name, data: 'YQ==' }] }), { status: 409 });
    await assert.rejects(messages.submit(task, { ...body, requestId: randomUUID(), files: [{ name: '../资料.pdf', data: 'YQ==' }] }), { status: 400 });
  } finally {
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex sends steering only to the expected active turn', async () => {
  const methods: { method: string; params: unknown }[] = [];
  let turn = 'active-turn';
  const connection = {
    async request(method: string, params: unknown) {
      methods.push({ method, params });
      if (method === 'thread/read') return { thread: { id: 'thread', status: { type: 'active' } } };
      if (method === 'thread/turns/list') return { data: [{ id: turn, status: 'inProgress' }] };
      if (method === 'turn/steer') return { turnId: turn };
      throw new Error('Unexpected method ' + method);
    },
    close() {},
  } as CodexConnection;
  const message = {
    mode: 'steer', text: '先把输入验证保留', images: [], requestId: randomUUID(), expectedTurnId: turn, mayResume: false,
  } as const;
  const request = { ...message, images: [] as string[] };
  assert.equal((await sendNativeCodexMessage('thread', request, async () => connection)).state, 'steered');
  assert.deepEqual(methods.map(item => item.method), ['thread/read', 'thread/turns/list', 'turn/steer']);
  assert.deepEqual(methods.at(-1)?.params, {
    threadId: 'thread', expectedTurnId: 'active-turn', clientUserMessageId: request.requestId,
    input: [{ type: 'text', text: message.text, text_elements: [] }],
  });
  turn = 'next-turn';
  assert.equal((await sendNativeCodexMessage('thread', request, async () => connection)).state, 'rejected');
  assert.equal(methods.filter(item => item.method === 'turn/steer').length, 1);
});

test('steering keeps its action and expected turn through the send receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-steering-'));
  const task = { id: 'codex:' + randomUUID(), tool: 'codex', surface: '桌面端', status: 'working' } as const;
  let calls = 0;
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), async (_id, _text, mode, _request, _images, options) => {
    calls++;
    assert.equal(mode, 'steer');
    assert.equal(options.expectedTurnId, 'in-progress');
    return { state: 'steered' };
  }, async () => false);
  const body = { requestId: randomUUID(), mode: 'steer', text: '先处理边界情况', expectedTurnId: 'in-progress' };
  try {
    assert.equal((await messages.submit(task, body)).state, 'steered');
    assert.equal((await messages.submit(task, body)).state, 'steered');
    await assert.rejects(messages.submit(task, { ...body, expectedTurnId: 'next' }), { status: 409 });
    assert.equal((await messages.list(task, { inputs: [], turns: [{ turnId: 'in-progress', outcome: 'completed' }] })).messages[0].state, 'completed');
    assert.equal(calls, 1);
  } finally {
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a Codex question reply goes directly to its turn and never enters the message queue', async () => {
  const methods: string[] = [];
  let status = 'active';
  let turn = 'prompt-turn';
  const connection = {
    async request(method: string, params: { expectedTurnId?: string; clientUserMessageId?: string }) {
      methods.push(method);
      if (method === 'thread/read') return { thread: { id: 'thread', status: { type: status } } };
      if (method === 'thread/turns/list') return { data: [{ id: turn, status: status === 'idle' ? 'completed' : 'inProgress' }] };
      if (method === 'turn/steer') { assert.equal(params.expectedTurnId, turn); return { turnId: turn }; }
      if (method === 'turn/start') { assert.equal(params.clientUserMessageId, message.requestId); return { turn: { id: 'reply-turn' } }; }
      throw new Error('Unexpected method ' + method);
    },
    close() {},
  } as CodexConnection;
  const message = { mode: 'answer' as const, text: '回答内容', images: [], requestId: randomUUID(), expectedTurnId: turn, mayResume: false };
  const send = () => sendNativeCodexMessage('thread', message, async () => connection);
  assert.deepEqual(await send(), { state: 'steered', turnId: turn });
  status = 'idle';
  assert.deepEqual(await send(), { state: 'processing', turnId: 'reply-turn' });
  turn = 'unrelated-turn';
  assert.equal((await send()).state, 'rejected');
  assert.equal(methods.filter(method => method === 'turn/steer').length, 1);
  assert.equal(methods.filter(method => method === 'turn/start').length, 1);
  assert.equal(methods.some(method => method.startsWith('thread/queue/')), false);
});

test('a rejected direct answer can be retried and an accepted answer keeps its receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-answer-retry-'));
  const task = { id: 'codex:' + randomUUID(), tool: 'codex', surface: '桌面端', status: 'needs-you' } as const;
  const id = randomUUID();
  const calls: string[] = [];
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), async (_thread, text, mode) => {
    assert.equal(mode, 'answer');
    calls.push(text);
    return calls.length === 1 ? { state: 'rejected' } : { state: 'steered', turnId: 'prompt-turn' };
  });
  try {
    const body = { requestId: id, text: '旧回答', mode: 'answer', expectedTurnId: 'prompt-turn' };
    assert.equal((await messages.submit(task, body, true)).state, 'rejected');
    const retry = { ...body, text: '新回答' };
    assert.equal((await messages.submit(task, retry, true)).state, 'steered');
    assert.equal((await messages.submit(task, retry, true)).state, 'steered');
    assert.equal(messages.receipt(task, id)?.state, 'steered');
    assert.deepEqual(calls, ['旧回答', '新回答']);
  } finally {
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('moving an existing Codex queue item preserves the full input and handles races', async () => {
  const id = randomUUID();
  const task = { id: 'codex:' + id, tool: 'codex', surface: '桌面端', status: 'working' } as const;
  const item = {
    id: randomUUID(), clientUserMessageId: randomUUID(),
    input: [{ type: 'text', text: '原文和附件引用', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,fixture' }],
  };
  const restored = randomUUID();
  const calls: string[] = [];
  let existingTurn = 'active-turn';
  let remove = true;
  let outcome: 'success' | 'reject' | 'timeout' = 'success';
  const connection = {
    async request(method: string, body: { input?: unknown; clientUserMessageId?: string; queuedSubmissionId?: string; expectedTurnId?: string }) {
      calls.push(method);
      if (method === 'thread/read') return { thread: { id, status: { type: 'active' } } };
      if (method === 'thread/turns/list') return { data: [{ id: existingTurn, status: 'inProgress' }] };
      if (method === 'thread/queue/list') return { data: [item] };
      if (method === 'thread/queue/delete') {
        assert.equal(body.queuedSubmissionId, item.id);
        return { deleted: remove };
      }
      if (method === 'turn/steer' || method === 'thread/queue/add') {
        assert.deepEqual(body.input, item.input);
        assert.equal(body.clientUserMessageId, item.clientUserMessageId);
        if (method === 'thread/queue/add') return { queuedSubmission: { ...item, id: restored } };
        assert.equal(body.expectedTurnId, existingTurn);
        if (outcome === 'reject') throw new CodexRpcError('The turn ended');
        if (outcome === 'timeout') throw new Error('The response was lost');
        return { turnId: existingTurn };
      }
      throw new Error('Unexpected method ' + method);
    },
    close() {},
  } as CodexConnection;
  const promote = () => {
    calls.length = 0;
    return promoteCodexQueue(task, item.id, 'active-turn', undefined, saved => {
      assert.deepEqual(saved, item);
      calls.push('preserve');
    }, async () => connection);
  };
  assert.deepEqual(await promote(), { state: 'steered', turnId: existingTurn });
  assert.deepEqual(calls.slice(-3), ['preserve', 'thread/queue/delete', 'turn/steer']);
  remove = false;
  assert.equal((await promote()).state, 'unconfirmed');
  assert.equal(calls.at(-1), 'thread/queue/delete');
  remove = true;
  outcome = 'reject';
  assert.equal((await promote()).queueId, restored);
  assert.equal(calls.at(-1), 'thread/queue/add');
  outcome = 'timeout';
  assert.equal((await promote()).state, 'unconfirmed');
  assert.equal(calls.at(-1), 'turn/steer');
  existingTurn = 'next-turn';
  assert.equal((await promote()).state, 'queued');
  assert.equal(calls.includes('thread/queue/delete'), false);
});

test('an older queued async answer starts directly on the matching idle session', async () => {
  const id = randomUUID();
  const task = { id: 'codex:' + id, tool: 'codex', surface: '桌面端', status: 'needs-you' } as const;
  const prompt = readAsyncPrompt('asked', 'prompt-turn', [{ title: '问题' }])!;
  const text = encodeAsyncAnswer(prompt, { [prompt.questions[0].id]: { text: '回答' } })!;
  const item = { id: randomUUID(), clientUserMessageId: randomUUID(), input: [{ type: 'text', text }] };
  const calls: string[] = [];
  const connection = {
    async request(method: string, body: { input?: unknown; clientUserMessageId?: string }) {
      calls.push(method);
      if (method === 'thread/read') return { thread: { id, status: { type: 'idle' } } };
      if (method === 'thread/turns/list') return { data: [{ id: 'prompt-turn', status: 'completed' }] };
      if (method === 'thread/queue/list') return { data: [item] };
      if (method === 'thread/queue/delete') return { deleted: true };
      if (method === 'turn/start') {
        assert.deepEqual(body.input, item.input);
        assert.equal(body.clientUserMessageId, item.clientUserMessageId);
        return { turn: { id: 'reply-turn' } };
      }
      throw new Error('Unexpected method ' + method);
    },
    close() {},
  } as CodexConnection;
  const promote = (questionId: string) => promoteCodexQueue(task, item.id, 'prompt-turn', questionId, () => {}, async () => connection);
  assert.equal((await promote('async:another-question')).state, 'queued');
  assert.equal(calls.includes('thread/queue/delete'), false);
  assert.deepEqual(await promote(prompt.id), { state: 'processing', turnId: 'reply-turn' });
  assert.deepEqual(calls.slice(-2), ['thread/queue/delete', 'turn/start']);
});

test('only one request can steer a board-owned queued receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-promote-'));
  const task = { id: 'codex:' + randomUUID(), tool: 'codex', surface: '桌面端', status: 'working' } as const;
  const body = { requestId: randomUUID(), text: '已排队消息', mode: 'queue' };
  const item = { id: randomUUID(), clientUserMessageId: body.requestId, input: [{ type: 'text', text: body.text }] };
  let moves = 0;
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), async () => ({ state: 'queued', queueId: item.id }),
    async () => true, undefined, undefined, async (_task, queueId, expected, _question, preserve) => {
      assert.equal(queueId, item.id);
      moves++;
      preserve(item);
      await new Promise(resolve => setImmediate(resolve));
      return { state: 'steered', turnId: expected };
    });
  try {
    await messages.submit(task, body);
    await assert.rejects(messages.promote({ ...task, id: 'codex:' + randomUUID() }, body.requestId, 'now'), { status: 404 });
    const results = await Promise.all([messages.promote(task, body.requestId, 'now'), messages.promote(task, body.requestId, 'now')]);
    assert.deepEqual(results.map(result => result.state).sort(), ['sending', 'steered']);
    assert.equal((await messages.promote(task, body.requestId, 'now')).state, 'steered');
    assert.equal((await messages.submit(task, body)).state, 'steered');
    assert.equal(moves, 1);
  } finally {
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex cancellation owns the queue entry and survives retries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'board-cancel-'));
  const path = join(dir, 'messages.sqlite');
  const task = { id: 'codex:' + randomUUID(), tool: 'codex', surface: '桌面端', status: 'working' } as const;
  const body = { requestId: randomUUID(), text: '取消这条', mode: 'queue' };
  const item = { id: randomUUID(), clientUserMessageId: body.requestId, input: [{ type: 'text', text: body.text }] };
  const cancelled = Promise.withResolvers<{ state: 'deleted' }>();
  const deletes: string[] = [];
  const wake = async () => { assert.fail('Cancelled receipt must not start a turn'); };
  const messages = createSessionMessages(path, async () => ({ state: 'queued', queueId: item.id }), async () => true,
    undefined, wake, undefined, async (_task, queueId) => { deletes.push(queueId); return cancelled.promise; });
  const reopened = createSessionMessages(path, undefined, async () => true, undefined, wake);
  t.after(async () => { messages.close(); reopened.close(); await rm(dir, { recursive: true, force: true }); });
  await messages.submit(task, body);
  assert.deepEqual((await messages.list(task, undefined, [item])).canCancelQueued, [body.requestId]);
  await assert.rejects(messages.cancelQueued({ ...task, id: 'codex:' + randomUUID() }, body.requestId), { status: 404 });
  const pending = messages.cancelQueued(task, body.requestId);
  await assert.rejects(messages.cancelQueued(task, body.requestId), { status: 409 });
  assert.equal((await messages.promote(task, body.requestId, 'current')).state, 'sending');
  cancelled.resolve({ state: 'deleted' });
  assert.equal((await pending).state, 'deleted');
  assert.equal((await reopened.cancelQueued(task, body.requestId)).state, 'deleted');
  await reopened.dispatchReady([{ ...task, status: 'idle' }]);
  assert.deepEqual((await reopened.list(task)).messages, []);
  assert.deepEqual(deletes, [item.id]);
});

test('Cancelling an Antigravity queue entry keeps the next message sendable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'board-cancel-agy-'));
  const task = { id: 'antigravity-cli:' + randomUUID(), tool: 'gemini', surface: 'Antigravity CLI', status: 'working' } as const;
  const sent: string[] = [];
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), undefined, undefined, {
    available: async () => true, workspace: async () => dir,
    start(_id, _cwd, text) {
      sent.push(text);
      return { started: Promise.resolve({ state: 'processing' }), done: Promise.resolve({ state: 'completed' }) };
    },
  });
  t.after(async () => { messages.close(); await rm(dir, { recursive: true, force: true }); });
  const first = await messages.submit(task, { requestId: randomUUID(), text: '取消这条', mode: 'queue' });
  const next = await messages.submit(task, { requestId: randomUUID(), text: '发送下一条', mode: 'queue' });
  assert.ok((await messages.list(task)).canCancelQueued?.includes(first.id));
  assert.equal((await messages.cancelQueued(task, first.id)).state, 'deleted');
  assert.equal(messages.checkReceipt(task, first.id)?.state, 'deleted');
  await messages.dispatchReady([{ ...task, status: 'idle' }]);
  await assert.rejects(messages.cancelQueued(task, next.id), { status: 409 });
  assert.deepEqual(sent, ['发送下一条']);
  assert.deepEqual((await messages.list(task)).messages.map(message => message.id), [next.id]);
});

test('Codex starts an owned queue head once its live thread is idle', async () => {
  const queueId = randomUUID();
  const id = randomUUID();
  const requestId = randomUUID();
  const task = { id: 'codex:' + id, tool: 'codex', surface: '桌面端', status: 'working' } as const;
  let status = 'active';
  let head = queueId;
  let started = 0;
  const connection = {
    async request(method: string, params: { queuedSubmissionId?: string }) {
      if (method === 'thread/read') return { thread: { id, status: { type: status } } };
      if (method === 'thread/queue/add') {
        status = 'idle'; // The live turn can end before the collector publishes the next snapshot.
        return { queuedSubmission: { id: queueId, clientUserMessageId: requestId } };
      }
      if (method === 'thread/queue/list') return { data: [{ id: head }] };
      if (method === 'thread/queue/start') {
        assert.equal(params.queuedSubmissionId, queueId);
        started++;
        return { turn: { id: 'started-turn' } };
      }
      throw new Error('Unexpected method ' + method);
    },
    close() {},
  } as CodexConnection;
  const connect = async () => connection;
  assert.equal(await startCodexQueue(task, new Set([queueId]), connect), undefined);
  assert.deepEqual(await sendNativeCodexMessage(id, { mode: 'queue', text: '下一条', images: [], requestId, mayResume: false }, connect),
    { state: 'processing', queueId, turnId: 'started-turn' });
  head = randomUUID();
  assert.equal(await startCodexQueue(task, new Set([queueId]), connect), undefined);
  assert.equal(started, 1);
});

test('Codex enqueues an answer for the same turn held by a different instance', async () => {
  const queueId = randomUUID();
  const requestId = randomUUID();
  const methods: string[] = [];
  let latest = 'question-turn';
  const connection = {
    async request(method: string, params: { clientUserMessageId?: string }) {
      methods.push(method);
      if (method === 'thread/read') return { thread: { id: 'thread', status: { type: 'notLoaded' } } };
      if (method === 'thread/turns/list') return { data: [{ id: latest, status: 'completed' }] };
      if (method === 'thread/queue/add') {
        assert.equal(params.clientUserMessageId, requestId);
        return { queuedSubmission: { id: queueId, clientUserMessageId: requestId } };
      }
      throw new Error('Unexpected method ' + method);
    },
    close() {},
  } as CodexConnection;
  const send = () => sendNativeCodexMessage('thread', { mode: 'answer', text: '回答内容', images: [], requestId,
    expectedTurnId: 'question-turn', mayResume: false }, async () => connection);
  assert.deepEqual(await send(), { state: 'queued', queueId });
  latest = 'new-turn';
  assert.equal((await send()).state, 'rejected');
  assert.equal(methods.filter(method => method === 'thread/queue/add').length, 1);
  assert.ok(!methods.some(method => method === 'thread/resume' || method === 'turn/start'));
});

test('a rejected question answer can be retried once without duplicating a queued answer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'board-answer-retry-'));
  const task = { id: 'codex:' + randomUUID(), tool: 'codex', surface: '桌面端', status: 'needs-you' } as const;
  let attempts = 0;
  const queueId = randomUUID();
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), async () => ++attempts === 1
    ? { state: 'rejected' } : { state: 'queued', queueId });
  t.after(async () => { messages.close(); await rm(dir, { recursive: true, force: true }); });
  const body = { requestId: randomUUID(), text: '第一次回答', mode: 'answer', expectedTurnId: 'question-turn' };
  assert.equal((await messages.submit(task, body, true)).state, 'rejected');
  const retry = { ...body, text: '第二次回答' };
  assert.deepEqual((await Promise.all([messages.submit(task, retry, true), messages.submit(task, retry, true)])).map(row => row.state).sort(),
    ['queued', 'sending']);
  assert.equal((await messages.submit(task, retry, true)).state, 'queued');
  assert.equal(attempts, 2);
});

test('an existing Codex queue receipt is resumed once and tracks the resulting turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'board-codex-queue-'));
  const task = { id: 'codex:' + randomUUID(), tool: 'codex', surface: '桌面端', status: 'working' } as const;
  const queueId = randomUUID();
  let wakes = 0;
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), async () => ({ state: 'queued', queueId }),
    async () => true, undefined, async (_task, owned) => {
      wakes++;
      assert.deepEqual([...owned], [queueId]);
      return { queueId, turnId: 'resumed-turn' };
    });
  t.after(async () => {
    messages.close();
    await rm(dir, { recursive: true, force: true });
  });
  const receipt = await messages.submit(task, { requestId: randomUUID(), text: '已入队', mode: 'queue' });
  const idle = { ...task, status: 'idle' } as const;
  await Promise.all([messages.dispatchReady([idle]), messages.dispatchReady([idle])]);
  assert.equal(wakes, 1);
  assert.equal((await messages.list(idle)).messages.find(item => item.id === receipt.id)?.state, 'processing');
  assert.equal((await messages.list(idle, { inputs: [], turns: [{ turnId: 'resumed-turn', outcome: 'completed' }] })).messages[0].state, 'completed');
});

test('Antigravity queue survives reopening and sends in order only after the active turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-queue-'));
  const path = join(dir, 'messages.sqlite');
  const task = { id: 'antigravity-cli:' + randomUUID(), tool: 'gemini', surface: 'Antigravity CLI', status: 'working' } as const;
  const sent: string[] = [];
  let finish: (() => void) | undefined;
  const agy = {
    available: async () => true,
    workspace: async () => dir,
    models: async () => [{ id: 'gemini-test', name: 'Gemini Test', efforts: ['low', 'high'], defaultEffort: 'low' }],
    start(_id: string, _cwd: string, text: string, model?: string) {
      assert.equal(model, text === '第二条' ? 'gemini-test-high' : undefined);
      sent.push(text);
      return {
        started: Promise.resolve({ state: 'processing' } as const),
        done: new Promise<{ state: 'completed' }>(resolve => { finish = () => resolve({ state: 'completed' }); }),
      };
    },
  };
  const writable = { ...task, status: 'idle' } as const;
  const first = { requestId: randomUUID(), mode: 'queue', text: '第一条' };
  const second = { requestId: randomUUID(), mode: 'queue', text: '第二条', model: 'gemini-test', effort: 'high' };
  const messages = createSessionMessages(path, undefined, undefined, agy);
  const reopened = createSessionMessages(path, undefined, undefined, agy);
  try {
    assert.equal((await messages.list(task)).mode, 'queue');
    assert.equal((await messages.submit(task, first)).state, 'queued');
    await assert.rejects(messages.submit(task, { ...second, effort: 'medium' }), /已不可用/);
    assert.equal((await messages.submit(task, second)).state, 'queued');
    await messages.dispatchReady([task]);
    assert.deepEqual(sent, []);
    messages.close();

    await Promise.all([reopened.dispatchReady([writable]), reopened.dispatchReady([writable])]);
    assert.deepEqual(sent, ['第一条']);
    await reopened.dispatchReady([writable]);
    assert.deepEqual(sent, ['第一条']);
    finish?.();
    await new Promise(resolve => setImmediate(resolve));
    await reopened.dispatchReady([writable]);
    assert.deepEqual(sent, ['第一条', '第二条']);
    finish?.();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok((await reopened.list(writable)).messages.every(message => message.state === 'completed'));
  } finally {
    messages.close();
    reopened.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity releases its queue when the matching transcript ends without a CLI result', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-transcript-end-'));
  const id = 'antigravity-cli:' + randomUUID();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const oldTurn = { startedAt: now - 20_000, endedAt: now - 10_000 };
  const idle = { id, tool: 'gemini', surface: 'Antigravity CLI', status: 'idle', turn: oldTurn } as const;
  const active = { ...idle, status: 'working' } as const;
  const delivered: string[] = [];
  const completions: string[] = [];
  const matched = Promise.withResolvers<{ state: 'completed' | 'interrupted' }>();
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), undefined, undefined, {
    available: async () => true, workspace: async () => dir,
    start(_id, _cwd, text) {
      delivered.push(text);
      const started = Promise.resolve({ state: 'processing' } as const);
      return delivered.length === 1 ? { started, done: matched.promise, finishFromHistory(outcome) {
        completions.push(outcome);
        matched.resolve({ state: outcome });
      } } : { started, done: Promise.resolve({ state: 'completed' }) };
    },
  });
  t.after(async () => { messages.close(); await rm(dir, { recursive: true, force: true }); });
  const startedAt = now;
  const head = await messages.submit(idle, { requestId: randomUUID(), text: '先发送这条', mode: 'resume' });
  await new Promise(resolve => setImmediate(resolve));
  const next = await messages.submit(active, { requestId: randomUUID(), text: '队列里的下一条', mode: 'queue' });
  assert.deepEqual(delivered, ['先发送这条']);
  now += 5000;
  const ended = { ...idle, turn: { startedAt, endedAt: now } };
  const evidence = { inputs: [{ digest: messageDigest('另一条指令'), at: startedAt, turnId: 'first' }],
    turns: [{ turnId: 'first', outcome: 'completed' as const }] };
  await messages.dispatchReady([ended], async () => evidence);
  assert.deepEqual(completions, []);
  now += 5000;
  evidence.inputs[0].digest = messageDigest('先发送这条');
  await messages.dispatchReady([active], async () => evidence);
  assert.deepEqual(completions, []);
  await messages.dispatchReady([ended], async () => evidence);
  assert.deepEqual(completions, ['completed']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.receipt(idle, head.id)?.state, 'completed');
  await messages.dispatchReady([ended], async () => evidence);
  assert.deepEqual(delivered, ['先发送这条', '队列里的下一条']);
  assert.equal(messages.receipt(idle, next.id)?.state, 'completed');
});

test('Antigravity returns a queue receipt before its native handshake', { timeout: 3000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-handshake-'));
  const task = { id: 'antigravity-cli:' + randomUUID(), tool: 'gemini', surface: 'Antigravity CLI', status: 'idle' } as const;
  const launch = Promise.withResolvers<void>();
  const started = Promise.withResolvers<{ state: 'processing' }>();
  const done = Promise.withResolvers<{ state: 'completed' }>();
  let attempts = 0;
  const messages = createSessionMessages(join(dir, 'messages.sqlite'), undefined, undefined, {
    available: async () => true,
    workspace: async () => dir,
    start() {
      attempts++;
      launch.resolve();
      return { started: started.promise, done: done.promise };
    },
  });
  try {
    const receipt = await messages.submit(task, { requestId: randomUUID(), mode: 'resume', text: '等原会话恢复' });
    assert.equal(receipt.state, 'queued');
    await launch.promise;
    assert.equal((await messages.list(task)).messages[0].state, 'sending');
    await messages.dispatchReady([task]);
    assert.equal(attempts, 1);
    started.resolve({ state: 'processing' });
    done.resolve({ state: 'completed' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await messages.list(task)).messages[0].state, 'completed');
  } finally {
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity links processing receipts to wrapped transcript entries without losing distinct messages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-receipts-'));
  const path = join(dir, 'messages.sqlite');
  const task = { id: 'antigravity-cli:' + randomUUID(), tool: 'gemini', surface: 'Antigravity CLI', status: 'working' } as const;
  const messages = createSessionMessages(path);
  const first = randomUUID();
  const second = randomUUID();
  const text = '核对数据\n保留给用户的结果';
  const at = Date.parse('2026-12-01T09:29:01Z');
  function input(index: number, timestamp: number, content: string) {
    return JSON.stringify({ step_index: index, type: 'USER_INPUT', created_at: new Date(timestamp).toISOString().replace('.000Z', 'Z'), content });
  }
  const oldInput = input(1, at - 1000, text);
  const firstInput = input(2, at, `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>时间信息</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>设置</USER_SETTINGS_CHANGE>`);
  const secondInput = input(3, at + 1000, `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>时间信息</ADDITIONAL_METADATA>`);
  try {
    assert.deepEqual((await messages.list(task)).messages, []);
    const db = new DatabaseSync(path);
    try {
      const put = db.prepare(`
        INSERT INTO messages (id, task_id, digest, preview, mode, state, created_at)
        VALUES (?, ?, ?, ?, 'resume', 'processing', ?)
      `);
      put.run(first, task.id, messageDigest(text), text, at + 125);
      put.run(second, task.id, messageDigest(text), text, at + 850);
    } finally {
      db.close();
    }
    const activity = parseAntigravity([oldInput, firstInput].join('\n'));
    const pending = (await messages.list(task, { inputs: activity.messageEvidence ?? [], turns: [] })).messages;
    assert.equal(pending.find(row => row.id === first)?.conversationMessageId, 'user:2');
    assert.equal(pending.find(row => row.id === first)?.state, 'processing');
    assert.equal(pending.find(row => row.id === second)?.conversationMessageId, undefined);

    const both = parseAntigravity([oldInput, firstInput, secondInput].join('\n'));
    const linked = (await messages.list(task, {
      inputs: both.messageEvidence ?? [], turns: [{ turnId: '2', outcome: 'completed' }],
    })).messages;
    assert.equal(linked.find(row => row.id === first)?.conversationMessageId, 'user:2');
    assert.equal(linked.find(row => row.id === first)?.state, 'completed');
    assert.equal(linked.find(row => row.id === second)?.conversationMessageId, 'user:3');
  } finally {
    messages.close();
    await rm(dir, { recursive: true, force: true });
  }
});
