import { randomUUID } from 'node:crypto';
import { commandApprovals } from './commandApprovals.ts';
import { homedir } from 'node:os';
import { readAsyncReplies } from './asyncQuestions.ts';
import { CodexRpcError, connectCodex, type CodexConnection, type CodexEvent, type RpcId } from './codexRpc.ts';
import { display, messageDigest } from './traceFields.ts';
import type { SessionModel, Task } from './types.ts';

type NativeThread = { id: string; model?: string; modelProvider?: string; reasoningEffort?: string; canAcceptDirectInput?: boolean; status?: { type: string; activeFlags?: string[] } };
type Option = { value: string; label: string; description?: string };
type Question = { id: string; header?: string; text: string; options: Option[]; other: boolean; secret: boolean };
type Prompt = { id: string; questions: Question[] };
type Pending = Prompt & { wireId: RpcId; submitted?: boolean; resolve?: () => void };
type Watch = {
  connection: Promise<CodexConnection>;
  timer?: ReturnType<typeof setTimeout>;
  subscribed?: Promise<void>;
  serviceTier?: string;
  pending: Map<RpcId, Pending>;
  approvals: ReturnType<typeof commandApprovals>;
};
type ControlTask = Pick<Task, 'id' | 'tool' | 'surface' | 'status'>;

const knownThread = /^codex:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
export const codexThreadId = (task: Pick<ControlTask, 'id' | 'tool' | 'surface'>) => task.tool === 'codex' && ['CLI', '桌面端', 'IDE 扩展', 'Codex 客户端'].includes(task.surface) ? knownThread.exec(task.id)?.[1] : undefined;
const canResume = (task: ControlTask) => task.status === 'finished' || task.status === 'failed';

export class CodexControlError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

type QueueInput = { type: string; text?: string; url?: string };
export type NativeQueuedMessage = { id: string; clientUserMessageId: string; input: QueueInput[]; responsesapiClientMetadata?: Record<string, string> };
const queueUuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

async function readQueue(connection: CodexConnection, threadId: string) {
  const items: NativeQueuedMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await connection.request<{ data: NativeQueuedMessage[]; nextCursor?: string }>('thread/queue/list', { threadId, cursor, limit: 1 });
    if (!Array.isArray(result?.data)) throw new Error('Invalid Codex queue response');
    items.push(...result.data.filter(item => item && queueUuid.test(item.id) && Array.isArray(item.input)));
    if (!result.nextCursor || result.nextCursor === cursor) break;
    cursor = result.nextCursor;
  }
  return items;
}

export function queuedMessageDigest(item: NativeQueuedMessage) {
  const text = item.input.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');
  const images = item.input.filter(part => part.type === 'image' || part.type === 'localImage');
  return messageDigest(text, images.flatMap(part => typeof part.url === 'string' ? [part.url] : []));
}

export async function codexQueue(task: ControlTask) {
  const id = codexThreadId(task);
  if (!id) return;
  try { return await readQueue(await acquire(id).connection, id); }
  catch { return; }
}

export async function cancelCodexQueue(task: ControlTask, queueId: string, connect = connectCodex) {
  const threadId = codexThreadId(task);
  if (!threadId || !queueUuid.test(queueId)) throw new CodexControlError('无法核对这条消息在 Codex 队列中的位置。');
  let connection: CodexConnection | undefined;
  try {
    connection = await connect();
    const result = await connection.request<{ deleted?: boolean }>('thread/queue/delete', { threadId, queuedSubmissionId: queueId });
    if (result?.deleted === true) return { state: 'deleted' } as const;
  } catch (error) {
    if (!connection || error instanceof CodexRpcError) return { state: 'queued', detail: 'Codex 暂时无法取消排队。' } as const;
  } finally { connection?.close(); }
  return { state: 'unconfirmed', detail: '未能确认取消结果，请查看原会话。' } as const;
}

async function readThread(connection: CodexConnection, threadId: string) {
  const read = await connection.request<{ thread: NativeThread }>('thread/read', { threadId, includeTurns: false });
  if (read?.thread?.id !== threadId) throw new Error('Unexpected Codex thread');
  return read.thread;
}

function canSteerThread(thread: NativeThread) {
  const flags = thread.status?.activeFlags ?? [];
  return thread.status?.type === 'active' && thread.canAcceptDirectInput !== false
    && !flags.includes('waitingOnUserInput') && !flags.includes('waitingOnApproval');
}

async function currentTurn(connection: CodexConnection, threadId: string, thread: NativeThread) {
  if (!canSteerThread(thread)) return;
  const turn = await latestTurn(connection, threadId);
  if (turn?.status === 'inProgress' && typeof turn.id === 'string') return turn.id;
}

async function latestTurn(connection: CodexConnection, threadId: string) {
  const turns = await connection.request<{ data?: { id?: string; status?: string }[] }>('thread/turns/list', {
    threadId, limit: 1, sortDirection: 'desc',
  });
  return turns?.data?.[0];
}

async function startQueuedHead(connection: CodexConnection, threadId: string, thread: NativeThread, owned: ReadonlySet<string>) {
  if (thread.status?.type !== 'idle' || thread.canAcceptDirectInput === false) return;
  const page = await connection.request<{ data?: NativeQueuedMessage[] }>('thread/queue/list', { threadId, limit: 1 });
  const head = page?.data?.[0];
  if (!head || !owned.has(head.id)) return;
  const result = await connection.request<{ turn?: { id?: string } }>('thread/queue/start', {
    threadId, queuedSubmissionId: head.id,
  }, 4400);
  if (typeof result?.turn?.id === 'string' && result.turn.id) return { queueId: head.id, turnId: result.turn.id };
}

export async function startCodexQueue(task: ControlTask, owned: ReadonlySet<string>, connect = connectCodex) {
  const id = codexThreadId(task);
  if (!id) return;
  let connection: CodexConnection | undefined;
  try {
    connection = await connect();
    return await startQueuedHead(connection, id, await readThread(connection, id), owned);
  } catch { /* Keep the original queue entry if Codex has not started it. */ }
  finally { connection?.close(); }
}

async function directRoute(connection: CodexConnection, threadId: string, thread: NativeThread, expected: string, answer: boolean) {
  if (answer && thread.status?.type === 'idle' && thread.canAcceptDirectInput !== false) {
    if ((await latestTurn(connection, threadId))?.id === expected) return 'start';
  } else if (await currentTurn(connection, threadId, thread) === expected) {
    return 'steer';
  }
}

async function deliverDirect(connection: CodexConnection, threadId: string, expectedTurnId: string,
  input: QueueInput[], route: 'start' | 'steer', clientUserMessageId?: string, responsesapiClientMetadata?: Record<string, string>) {
  const body = { threadId, input, clientUserMessageId, ...(responsesapiClientMetadata ? { responsesapiClientMetadata } : {}) };
  if (route === 'start') {
    const result = await connection.request<{ turn?: { id?: string } }>('turn/start', body, 4400);
    if (typeof result?.turn?.id !== 'string' || !result.turn.id) throw new Error('Codex did not confirm the direct turn');
    return { state: 'processing', turnId: result.turn.id } as const;
  }
  const result = await connection.request<{ turnId?: string }>('turn/steer', { ...body, expectedTurnId }, 4400);
  if (result?.turnId !== expectedTurnId) throw new Error('Codex did not confirm the expected turn');
  return { state: 'steered', turnId: expectedTurnId } as const;
}

export async function promoteCodexQueue(task: ControlTask, queueId: string, expectedTurnId: string, questionId: string | undefined,
  preserve: (item: NativeQueuedMessage) => void, connect = connectCodex) {
  const threadId = codexThreadId(task);
  if (!threadId || !queueUuid.test(queueId)) throw new CodexControlError('无法核对这条消息在 Codex 队列中的位置。');
  let connection: CodexConnection | undefined;
  let item: NativeQueuedMessage | undefined;
  let deleting = false;
  let deleted = false;
  try {
    connection = await connect();
    item = (await readQueue(connection, threadId)).find(entry => entry.id === queueId);
    if (!item) return { state: 'unconfirmed', detail: '原队列已找不到该消息，正在等待 Codex 记录确认。' } as const;
    if (questionId) {
      const replies = readAsyncReplies(item.input.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n'));
      if (!replies.length || replies.some(reply => 'async:' + reply.callId !== questionId)) {
        return { state: 'queued', queueId, detail: '无法确认原队列中的内容是这个问题的回答。' } as const;
      }
    }
    const route = await directRoute(connection, threadId, await readThread(connection, threadId), expectedTurnId, Boolean(questionId));
    if (!route) return { state: 'queued', queueId, detail: '当前回合已经变化或暂时无法接收，原消息仍在队列中。' } as const;
    preserve(item);
    deleting = true;
    const removed = await connection.request<{ deleted?: boolean }>('thread/queue/delete', { threadId, queuedSubmissionId: queueId });
    if (removed?.deleted !== true) return { state: 'unconfirmed', detail: '原队列已变化，正在等待 Codex 记录确认。' } as const;
    deleted = true;
    const { input, clientUserMessageId, responsesapiClientMetadata } = item;
    return await deliverDirect(connection, threadId, expectedTurnId, input, route, clientUserMessageId, responsesapiClientMetadata);
  } catch (error) {
    if (!deleting || (!deleted && error instanceof CodexRpcError)) {
      return { state: 'queued', queueId, detail: '暂时无法引导，原消息仍在队列中。' } as const;
    }
    if (deleted && item && error instanceof CodexRpcError) {
      const { input, clientUserMessageId, responsesapiClientMetadata } = item;
      try {
        const restored = await connection!.request<{ queuedSubmission?: NativeQueuedMessage }>('thread/queue/add',
          { threadId, input, clientUserMessageId, responsesapiClientMetadata });
        if (restored?.queuedSubmission?.clientUserMessageId === clientUserMessageId && queueUuid.test(restored.queuedSubmission.id)) {
          return { state: 'queued', queueId: restored.queuedSubmission.id, detail: '本轮无法接收，消息已重新排队。' } as const;
        }
      } catch { /* An uncertain requeue must never trigger a second send. */ }
    }
    return { state: 'unconfirmed', detail: '未收到引导回执，请先查看原会话。' } as const;
  } finally {
    connection?.close();
  }
}

const catalog = new Map<string, { until: number; promise: Promise<SessionModel[]> }>();
type NativeModel = { id?: string; model?: string; displayName?: string; hidden?: boolean; defaultReasoningEffort?: string;
  supportedReasoningEfforts?: { reasoningEffort?: string }[];
  serviceTiers?: { id?: string; name?: string }[]; additionalSpeedTiers?: string[] };

function readServiceTier(value: unknown): string | undefined {
  if (value === null) return 'default';
  if (value === 'fast') return 'priority';
  if (typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)) return value;
}

export function codexModelOptions(rows: NativeModel[]) {
  return rows.flatMap(row => {
    const id = row.model || row.id;
    if (!id || row.hidden) return [];
    const efforts = [...new Set((Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts : []).flatMap(option =>
      typeof option?.reasoningEffort === 'string' ? [option.reasoningEffort] : []))];
    const defaultEffort = row.defaultReasoningEffort && efforts.includes(row.defaultReasoningEffort) ? row.defaultReasoningEffort : undefined;
    const tiers = Array.isArray(row.serviceTiers) ? row.serviceTiers
      : Array.isArray(row.additionalSpeedTiers) ? row.additionalSpeedTiers.map(id => ({ id, name: id })) : [];
    const serviceTiers = [...new Map(tiers.flatMap(tier => {
      const id = readServiceTier(tier?.id);
      return id && id !== 'default' ? [[id, { id, name: display(tier.name, 64) ?? id }] as const] : [];
    })).values()];
    return [{ id, name: row.displayName || id, efforts, defaultEffort, ...(serviceTiers.length ? { serviceTiers } : {}) }];
  });
}

function readModels(connection: CodexConnection, provider?: string) {
  const key = provider ?? '';
  const cached = catalog.get(key);
  if (cached && cached.until > Date.now()) return cached.promise;
  const promise = (async () => {
    const models = new Map<string, SessionModel>();
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const list = await connection.request<{
        data?: NativeModel[]; nextCursor?: string
      }>('model/list', { modelProvider: provider, limit: 100, cursor });
      for (const model of codexModelOptions(list?.data ?? [])) models.set(model.id, model);
      if (!list?.nextCursor || list.nextCursor === cursor) break;
      cursor = list.nextCursor;
    }
    return [...models.values()];
  })().catch(error => { catalog.delete(key); throw error; });
  catalog.set(key, { until: Date.now() + 60_000, promise });
  return promise;
}

export async function codexLaunchModels() {
  const connection = await connectCodex();
  try { return await readModels(connection); }
  finally { connection.close(); }
}

export async function startCodexSession(message: { id: string; text: string; model?: string; effort?: string },
  connect = connectCodex) {
  const connection = await connect();
  try {
    const created = await connection.request<{ thread?: { id?: string } }>('thread/start', {
      cwd: homedir(), model: message.model, config: message.effort ? { model_reasoning_effort: message.effort } : undefined,
    }, 8000);
    const threadId = created?.thread?.id;
    if (!threadId || !knownThread.test('codex:' + threadId)) throw new Error('Codex did not confirm the new thread');
    const taskId = 'codex:' + threadId;
    try {
      const result = await connection.request<{ turn?: { id?: string } }>('turn/start', {
        threadId, model: message.model, effort: message.effort, clientUserMessageId: message.id,
        input: [{ type: 'text', text: message.text, text_elements: [] }],
      }, 8000);
      if (!result?.turn?.id) throw new Error('Codex did not confirm the first turn');
      return { state: 'started', taskId } as const;
    } catch (error) {
      return error instanceof CodexRpcError
        ? { state: 'rejected', taskId, detail: '会话已建立，Codex 没有接收首条消息。' } as const
        : { state: 'unconfirmed', taskId, detail: '会话已建立，暂未收到首条消息的回执。' } as const;
    }
  } finally { connection.close(); }
}

function userQuestions(raw: unknown): Question[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 12) return [];
  const questions: Question[] = [];
  for (const question of raw) {
    if (typeof question?.id !== 'string' || !question.id || questions.some(item => item.id === question.id)) return [];
    const text = display(question.question, 2200, true);
    if (!text) return [];
    const options: Option[] = [];
    if (Array.isArray(question.options)) for (const option of question.options) {
      if (typeof option?.label !== 'string' || !option.label.trim()) continue;
      options.push({ value: option.label, label: display(option.label, 200) || '选项', description: display(option.description, 550, true) });
    }
    questions.push({ id: question.id, header: display(question.header, 100), text, options, other: Boolean(question.isOther), secret: Boolean(question.isSecret) });
  }
  return questions;
}

function observe(threadId: string, watch: Watch, event: CodexEvent) {
  if (event.params?.threadId !== threadId) return;
  watch.approvals.observe(event);
  if (event.method === 'thread/settings/updated') {
    const tier = readServiceTier(event.params.threadSettings?.serviceTier);
    if (tier !== undefined) watch.serviceTier = tier;
  }
  if (event.method === 'serverRequest/resolved') {
    const id: RpcId = event.params.requestId;
    watch.pending.get(id)?.resolve?.();
    watch.pending.delete(id);
  }
  if (event.method === 'item/tool/requestUserInput' && event.id !== undefined && !watch.pending.has(event.id)) {
    const questions = userQuestions(event.params.questions);
    if (questions.length) watch.pending.set(event.id, { id: randomUUID(), wireId: event.id, questions });
  }
}

const watches = new Map<string, Watch>();
function acquire(thread: string) {
  let watch = watches.get(thread);
  if (!watch) {
    const active: Watch = {
      pending: new Map(), approvals: commandApprovals(thread),
      connection: connectCodex(event => observe(thread, active, event), () => {
        if (watches.get(thread) === active) watches.delete(thread);
      }),
    };
    watches.set(thread, active);
    watch = active;
  }
  clearTimeout(watch.timer);
  const current = watch;
  current.timer = setTimeout(() => {
    if (watches.get(thread) === current) watches.delete(thread);
    void current.connection.then(connection => connection.close(), () => {});
  }, 42_000).unref();
  return current;
}

function subscribeThread(connection: CodexConnection, id: string, watch: Watch) {
  watch.subscribed ??= connection.request<{ serviceTier?: string | null }>('thread/resume', { threadId: id, excludeTurns: true })
    .then(result => { watch.serviceTier ??= readServiceTier(result.serviceTier); })
    .catch(() => { watch.subscribed = undefined; });
  return watch.subscribed;
}

export async function codexControls(task: ControlTask) {
  const id = codexThreadId(task);
  if (!id) return;
  const watch = acquire(id);
  try {
    const connection = await watch.connection;
    const previousPrompts = [...watch.pending];
    const thread = await readThread(connection, id);
    const status = thread.status?.type;
    const direct = thread.canAcceptDirectInput === true;
    const waitingOnQuestion = thread.status?.activeFlags?.includes('waitingOnUserInput') ?? false;
    if (!waitingOnQuestion) {
      for (const [key, prompt] of previousPrompts) {
        if (watch.pending.get(key) !== prompt) continue;
        prompt.resolve?.();
        watch.pending.delete(key);
      }
    }
    const waitingOnApproval = status === 'active' && thread.status?.activeFlags?.includes('waitingOnApproval');
    if (status === 'idle' || (status === 'active' && (direct || waitingOnQuestion || waitingOnApproval))) {
      await subscribeThread(connection, id, watch);
    }
    const [models, steerTurnId] = await Promise.all([
      readModels(connection, thread.modelProvider).catch(() => []),
      currentTurn(connection, id, thread).catch(() => undefined),
    ]);
    return {
      model: thread.model ?? undefined,
      effort: thread.reasoningEffort ?? undefined,
      serviceTier: status === 'active' || status === 'idle' ? watch.serviceTier : undefined,
      models,
      canChangeModel: models.length > 0 && (status === 'active' || status === 'idle' || (status === 'notLoaded' && canResume(task))),
      modelOnSend: status === 'notLoaded',
      steerTurnId,
      waitingOnQuestion,
      approvals: waitingOnApproval ? watch.approvals.list() : undefined,
      prompts: [...watch.pending.values()].map(({ id: promptId, questions, submitted }) => ({
        id: promptId, submission: submitted ? 'pending' as const : undefined,
        questions: questions.map(({ options, ...question }) => ({ ...question, options: options.map(({ label, description }) => ({ label, description })) })),
      })),
    };
  } catch {
    if (watches.get(id) === watch) watches.delete(id);
    clearTimeout(watch.timer);
    await watch.connection.then(connection => connection.close(), () => {});
  }
}

export async function switchCodexModel(task: ControlTask, model: unknown, effort?: unknown) {
  const id = codexThreadId(task);
  if (!id || typeof model !== 'string' || !model || (effort !== undefined && (typeof effort !== 'string' || !effort))) {
    throw new CodexControlError('请选择有效的 Codex 模型和思考强度。', 400);
  }
  try {
    const connection = await acquire(id).connection;
    const thread = await readThread(connection, id);
    if (thread.status?.type !== 'active' && thread.status?.type !== 'idle') {
      throw new CodexControlError('会话不在共享 Codex 服务中，请刷新后选择模型。');
    }
    const selected = (await readModels(connection, thread.modelProvider)).find(item => item.id === model);
    if (!selected) {
      throw new CodexControlError('该模型已不在当前 Codex 提供方的可用列表中。');
    }
    if (typeof effort === 'string' && !selected.efforts?.includes(effort)) {
      throw new CodexControlError('所选模型不支持此思考强度。', 400);
    }
    const nextEffort = typeof effort === 'string' ? effort : model !== thread.model
      ? (thread.reasoningEffort && selected.efforts?.includes(thread.reasoningEffort) ? thread.reasoningEffort : selected.defaultEffort)
      : thread.reasoningEffort;
    if (model !== thread.model || nextEffort !== thread.reasoningEffort) {
      await connection.request('thread/settings/update', { threadId: id, model, effort: nextEffort });
    }
    return { model, effort: nextEffort };
  } catch (error) {
    if (error instanceof CodexControlError) throw error;
    throw new CodexControlError('Codex 暂未确认模型切换，请刷新后重试。');
  }
}

export async function switchCodexServiceTier(task: ControlTask, value: unknown) {
  const id = codexThreadId(task);
  const tier = typeof value === 'string' ? readServiceTier(value) : undefined;
  if (!id || !tier) throw new CodexControlError('请选择有效的 Codex 速度。', 400);
  try {
    const watch = acquire(id);
    const connection = await watch.connection;
    const thread = await readThread(connection, id);
    if (thread.status?.type !== 'active' && thread.status?.type !== 'idle') {
      throw new CodexControlError('请在负责这条会话的 Codex 客户端修改速度。');
    }
    await subscribeThread(connection, id, watch);
    if (watch.serviceTier === undefined) throw new CodexControlError('当前无法读取会话速度。');
    if (tier !== 'default') {
      const model = (await readModels(connection, thread.modelProvider)).find(item => item.id === thread.model);
      if (!model?.serviceTiers?.some(option => option.id === tier)) {
        throw new CodexControlError('当前模型不支持所选速度。', 400);
      }
    }
    await connection.request('thread/settings/update', { threadId: id, serviceTier: tier });
    const result = await connection.request<{ serviceTier?: string | null }>('thread/resume', { threadId: id, excludeTurns: true });
    watch.serviceTier = readServiceTier(result.serviceTier);
    if (watch.serviceTier !== tier) throw new CodexControlError('Codex 未确认所选速度。');
    return { serviceTier: tier };
  } catch (error) {
    if (error instanceof CodexControlError) throw error;
    throw new CodexControlError('Codex 暂未确认速度切换，请刷新后重试。');
  }
}

export async function decideCommand(task: ControlTask, input: { approvalId?: unknown; decision?: unknown }) {
  const thread = codexThreadId(task);
  const watch = thread && watches.get(thread);
  if (!thread || !watch) throw new CodexControlError('未连接原会话，请在原客户端核对。');
  const connection = await watch.connection;
  return watch.approvals.decide(input.approvalId, input.decision, async () => {
    const current = await readThread(connection, thread);
    if (current.status?.type !== 'active' || !current.status.activeFlags?.includes('waitingOnApproval')) return;
    const turn = await latestTurn(connection, thread);
    if (turn?.status === 'inProgress' && watches.get(thread) === watch) return turn.id;
  }, connection.answer);
}

export async function answerCodexQuestion(task: ControlTask, body: { questionId?: unknown; answers?: unknown }) {
  const thread = codexThreadId(task);
  const watch = thread && watches.get(thread);
  const prompt = watch && [...watch.pending.values()].find(item => item.id === body.questionId);
  if (!watch || !prompt || prompt.submitted) throw new CodexControlError('这个问题已处理或会话连接已中断。');
  if (!body.answers || typeof body.answers !== 'object') throw new CodexControlError('请填写答案。', 400);
  const answers: Record<string, { answers: string[] }> = Object.create(null);
  for (const question of prompt.questions) {
    const choices = body.answers as Record<string, { option?: unknown; text?: unknown } | undefined>;
    const choice = Object.hasOwn(choices, question.id) ? choices[question.id] : undefined;
    const option = typeof choice?.option === 'number' && Number.isInteger(choice.option) ? question.options[choice.option] : undefined;
    const input = typeof choice?.text === 'string' ? choice.text.trim() : '';
    const answer = option?.value ?? ((question.other || !question.options.length) ? input : '');
    if (!answer || answer.length > 2000 || answer.includes('\0')) throw new CodexControlError('请为每个问题选择或填写有效答案。', 400);
    answers[question.id] = { answers: [answer] };
  }
  prompt.submitted = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const connection = await watch.connection;
    const confirmed = new Promise<boolean>(done => {
      prompt.resolve = () => done(true);
      timer = setTimeout(() => done(false), 3200);
    });
    await connection.answer(prompt.wireId, { answers });
    return { confirmed: await confirmed };
  } catch {
    throw new CodexControlError('未能确认答案已送达，请查看原客户端。');
  } finally {
    clearTimeout(timer);
    prompt.resolve = undefined;
    // Once sent, wait for Codex or the original client to resolve the request.
  }
}

type NativeMessage = {
  text: string; images: string[]; requestId: string; mode: 'queue' | 'resume' | 'steer' | 'answer';
  model?: string; effort?: string; mayResume: boolean; expectedTurnId?: string;
};
export async function sendNativeCodexMessage(threadId: string, message: NativeMessage, connect = connectCodex) {
  let connection: CodexConnection | undefined;
  let attempted = false;
  let queued = false;
  let queuedId: string | undefined;
  try {
    connection = await connect();
    const thread = await readThread(connection, threadId);
    const status = thread.status?.type;
    const input = [{ type: 'text', text: message.text, text_elements: [] }, ...message.images.map(url => ({ type: 'image', url }))];
    if (message.mode === 'answer') {
      const latest = await latestTurn(connection, threadId);
      const expected = message.expectedTurnId;
      if (!expected || latest?.id !== expected) {
        return { state: 'rejected', detail: '提问所在的回合已变化，请查看原会话。' } as const;
      }
      const route = status === 'idle' && thread.canAcceptDirectInput !== false ? 'start'
        : canSteerThread(thread) && latest.status === 'inProgress' ? 'steer' : undefined;
      if (route) {
        attempted = true;
        return await deliverDirect(connection, threadId, expected, input, route, message.requestId);
      }
      // The owning client can consume the shared queue when this server cannot steer its turn.
      if (status !== 'active' && status !== 'idle' && status !== 'notLoaded') {
        return { state: 'rejected', detail: '暂时无法确认原会话能否接收答案。' } as const;
      }
    }
    if (message.mode === 'steer') {
      const expectedTurnId = message.expectedTurnId;
      if (!expectedTurnId || await currentTurn(connection, threadId, thread) !== expectedTurnId) {
        return { state: 'rejected', detail: '这轮已结束或暂时无法接收引导，草稿已保留。' } as const;
      }
      attempted = true;
      return await deliverDirect(connection, threadId, expectedTurnId, input, 'steer', message.requestId);
    }
    if ((message.model && message.model !== thread.model) || (message.effort && message.effort !== thread.reasoningEffort)) {
      const model = message.model ?? thread.model;
      const models = await readModels(connection, thread.modelProvider);
      const selected = models.find(item => item.id === model);
      if (!selected) return { state: 'rejected', detail: '该模型已不在当前 Codex 提供方的可用列表中。' } as const;
      if (message.effort && !selected.efforts?.includes(message.effort)) {
        return { state: 'rejected', detail: '所选模型不支持此思考强度。' } as const;
      }
      const pickedEffort = message.effort ?? (thread.reasoningEffort && selected.efforts?.includes(thread.reasoningEffort)
        ? thread.reasoningEffort : selected.defaultEffort);
      if (status === 'notLoaded') {
        if (!message.mayResume || message.mode !== 'resume') {
          return { state: 'rejected', detail: '会话由另一客户端运行，请在原客户端修改模型设置。' } as const;
        }
        await connection.request('thread/resume', { threadId, excludeTurns: true, model,
          ...(pickedEffort ? { config: { model_reasoning_effort: pickedEffort } } : {}) });
      } else {
        await connection.request('thread/settings/update', { threadId, model, ...(pickedEffort ? { effort: pickedEffort } : {}) });
      }
    }
    attempted = true;
    const reply = await connection.request<{ queuedSubmission?: { id: string; clientUserMessageId: string } }>('thread/queue/add', {
      threadId, clientUserMessageId: message.requestId, input,
    }, 4400);
    if (reply?.queuedSubmission?.clientUserMessageId !== message.requestId) throw new Error('Codex did not confirm queue entry');
    queued = true;
    queuedId = reply.queuedSubmission.id;
    let live = await readThread(connection, threadId);
    if (message.mode === 'resume' && live.status?.type === 'notLoaded') {
      await connection.request('thread/resume', { threadId, excludeTurns: true });
      live = await readThread(connection, threadId);
    }
    const started = typeof queuedId === 'string' && await startQueuedHead(connection, threadId, live, new Set([queuedId]));
    if (started) return { state: 'processing', ...started } as const;
    return { state: 'queued', queueId: queuedId } as const;
  } catch (error) {
    if (queued) return { state: 'queued', queueId: queuedId, detail: '消息已排队，等待原会话可以处理下一轮。' } as const;
    if (message.mode === 'answer') return error instanceof CodexRpcError || !attempted
      ? { state: 'rejected', detail: '本机 Codex 当前无法直接接收回答，请在原会话回复。' } as const
      : { state: 'unconfirmed', detail: '未收到回答回执，请先查看原会话。' } as const;
    if (message.mode === 'steer') return error instanceof CodexRpcError || !attempted
      ? { state: 'rejected', detail: 'Codex 当前无法接受本轮引导，草稿已保留。' } as const
      : { state: 'unconfirmed', detail: '未收到引导回执，请先查看原会话。' } as const;
    if (error instanceof CodexRpcError || !attempted) return {
      state: 'rejected',
      detail: message.model || message.effort ? 'Codex 未接受本次模型或思考强度设置。' : '本机 Codex 未接受这条消息。',
    } as const;
    return { state: 'unconfirmed', detail: '未收到 Codex 的发送回执，请先查看原会话。' } as const;
  } finally {
    connection?.close();
  }
}
