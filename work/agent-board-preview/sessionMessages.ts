import { execFile } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { antigravityAvailable, antigravityConversation, antigravityWorkspace, startAntigravityMessage } from './antigravitySend.ts';
import { asyncReplyText, readAsyncReplies } from './asyncQuestions.ts';
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from './attachmentPolicy.ts';
import { splitChatAttachments } from './chatAttachments.ts';
import { cancelCodexQueue, promoteCodexQueue, queuedMessageDigest, sendNativeCodexMessage, startCodexQueue, type NativeQueuedMessage } from './codexControls.ts';
import { localCodexAvailable, usesLocalCodexHome } from './codexRpc.ts';
import { decodeImage, imageDataUrl, MAX_IMAGES, MAX_IMAGE_BYTES } from './conversationImages.ts';
import { fileIntent, readSessionFile, withSessionFiles, type SessionFile } from './sessionFiles.ts';
import { antigravityLaunchModels } from './sessionLaunches.ts';
import { display, messageDigest } from './traceFields.ts';
import type { MessageEvidence, Task } from './types.ts';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const requestIdPattern = new RegExp('^' + uuid + '$', 'i');
const taskIdPattern = new RegExp('^codex:(' + uuid + ')$');
const ackPattern = new RegExp(`^Queued message (${uuid}) for thread (${uuid})\\.$`, 'im');
const run = promisify(execFile);
const maxMessageLength = 8000;
const receiptLimit = 10;

export type MessageMode = 'queue' | 'resume';
export type MessageAction = MessageMode | 'steer' | 'answer';
export type MessageOutcome = 'completed' | 'interrupted';
export type MessageTurn = { turnId: string; outcome: MessageOutcome };
export type MessageEvents = { inputs: MessageEvidence[]; turns: MessageTurn[] };
type MessageTarget = Pick<Task, 'id' | 'tool' | 'surface' | 'status' | 'cwd' | 'turn'>;
type AntigravityExecution = Omit<ReturnType<typeof startAntigravityMessage>, 'finishFromHistory'>
  & Partial<Pick<ReturnType<typeof startAntigravityMessage>, 'finishFromHistory'>>;
type AntigravityRun = { id: string; startedAt: number; priorTurnAt?: number; execution?: AntigravityExecution; checkedAt?: number; checking?: boolean };
type ReadMessageEvidence = (id: string) => Promise<MessageEvents | undefined>;
type SendResult = { state: 'queued' | 'steered' | 'processing' | 'rejected' | 'unconfirmed'; detail?: string; queueId?: string; turnId?: string };
type SendOptions = { model?: string; effort?: string; mayResume: boolean; expectedTurnId?: string };
type Stored = {
  id: string; task_id: string; digest: string; preview: string; mode: string;
  state: SendResult['state'] | 'steered' | 'dispatching' | 'processing' | 'deleted' | MessageOutcome;
  created_at: number; detail: string | null; turn_id: string | null; preview_meta: string | null;
  queue_id: string | null; queue_client_id: string | null; delivery_digest: string | null;
  dispatch_text: string | null;
  promotion_input: string | null;
};

export class SessionMessageError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function readMessage(raw: unknown, directAnswer: boolean) {
  const body = raw as { requestId?: unknown; text?: unknown; mode?: unknown; images?: unknown; files?: unknown; model?: unknown; effort?: unknown; expectedTurnId?: unknown } | null;
  const input = typeof body?.text === 'string' ? body.text.replace(/\r\n?/g, '\n').trim() : '';
  const id = body?.requestId;
  const mode = body?.mode;
  if (typeof id !== 'string' || !requestIdPattern.test(id)
    || (directAnswer ? mode !== 'answer' : mode !== 'queue' && mode !== 'resume' && mode !== 'steer')) {
    throw new SessionMessageError('发送请求格式不正确。', 400);
  }
  const targetsTurn = mode === 'steer' || mode === 'answer';
  const model = typeof body?.model === 'string' && /^[\w./:-]{1,120}$/.test(body.model) ? body.model : undefined;
  if (body?.model !== undefined && !model) {
    throw new SessionMessageError('模型设置不正确。', 400);
  }
  const effort = typeof body?.effort === 'string' && /^[a-z][a-z0-9_-]{0,24}$/.test(body.effort) ? body.effort : undefined;
  if (body?.effort !== undefined && !effort) throw new SessionMessageError('思考强度设置不正确。', 400);
  const expectedTurnId = typeof body?.expectedTurnId === 'string' && /^[\w.:-]{1,128}$/.test(body.expectedTurnId) ? body.expectedTurnId : undefined;
  if (targetsTurn ? !expectedTurnId || model !== undefined || effort !== undefined : body?.expectedTurnId !== undefined) {
    throw new SessionMessageError('请求需要指定当前回合。', 400);
  }
  const images: string[] = [];
  let bytes = 0;
  if (body?.images !== undefined) {
    if (!Array.isArray(body.images) || body.images.length > MAX_IMAGES) throw new SessionMessageError('一次最多添加 3 张图片。', 400);
    for (const rawImage of body.images) {
      const url = imageDataUrl(rawImage);
      const image = url && decodeImage(url);
      if (!url || !image) throw new SessionMessageError('请选择有效的 PNG、JPG、WEBP 或 GIF 图片。', 400);
      bytes += image.body.length;
      if (bytes > MAX_IMAGE_BYTES) throw new SessionMessageError('一次发送的图片总大小最多 8 MiB。', 400);
      images.push(url);
    }
  }
  const files: SessionFile[] = [];
  if (body?.files !== undefined) {
    if (!Array.isArray(body.files) || body.files.length + images.length > MAX_ATTACHMENTS) {
      throw new SessionMessageError('一次最多添加 3 个附件。', 400);
    }
    for (const rawFile of body.files) {
      const file = readSessionFile(rawFile);
      if (!file) throw new SessionMessageError('请选择有效的文本、文档或图片文件。', 400);
      bytes += file.data.length;
      if (bytes > MAX_ATTACHMENT_BYTES) throw new SessionMessageError('附件总大小最多 8 MiB。', 400);
      files.push(file);
    }
  }
  if ((!input && !images.length && !files.length) || input.length > maxMessageLength || input.includes('\0')) {
    throw new SessionMessageError('指令和文本附件合计最多 8000 个字符。', 400);
  }
  const text = input || (files.length ? '请查看附上的文件。' : '请查看附上的图片。');
  // Keep the saved intent compatible with retries from existing clients.
  const intent = targetsTurn ? JSON.stringify([mode, expectedTurnId])
    : effort ? JSON.stringify([mode, null, model ?? null, effort]) : model ? JSON.stringify([mode, null, model]) : mode;
  return { id: id.toLowerCase(), text, mode: mode as MessageAction, images, files, model, effort, expectedTurnId, intent,
    digest: messageDigest(fileIntent(text, files), images) };
}

let queueCli: { expires: number; result: Promise<string | undefined> } | undefined;
function codexQueueCli() {
  if (queueCli && queueCli.expires > Date.now()) return queueCli.result;
  const supportsQueue = async (executable: string) => {
    try {
      const { stdout } = await run(executable, ['queue', '--help'], { timeout: 1500, maxBuffer: 32 * 1024 });
      return ['--thread', '--message', '--resume'].every(flag => stdout.includes(flag));
    } catch { return false; }
  };
  const result = (async () => {
    if (!usesLocalCodexHome()) return;
    if (await supportsQueue('codex')) return 'codex';
    if (process.platform !== 'win32') return;
    try {
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'],
      { timeout: 2500, maxBuffer: 8192, windowsHide: true });
      if (!stdout.trim()) return;
      const executable = join(stdout.trim(), 'app', 'resources', 'codex.exe');
      if (await supportsQueue(executable)) return executable;
    } catch { /* No supported Windows Codex CLI. */ }
  })();
  queueCli = { expires: Date.now() + 30_000, result };
  return result;
}

async function sendToCodex(thread: string, text: string, mode: MessageAction, requestId: string, images: string[], options: SendOptions): Promise<SendResult> {
  if (mode === 'steer' || mode === 'answer' || images.length || options.model || options.effort || await localCodexAvailable()) {
    return sendNativeCodexMessage(thread, { text, mode, requestId, images, ...options });
  }
  const executable = await codexQueueCli();
  if (!executable) return { state: 'rejected', detail: '本机没有支持消息队列的 Codex CLI。' };
  const args = ['queue', '--thread', thread, '--message=' + text];
  if (mode === 'resume') args.push('--resume');
  try {
    const { stdout, stderr } = await run(executable, args, { timeout: 8000, maxBuffer: 64 * 1024, windowsHide: true });
    const ack = ackPattern.exec(stdout);
    if (!ack || ack[2].toLowerCase() !== thread) {
      return { state: 'unconfirmed', detail: 'Codex 未返回可识别的入队回执。' };
    }
    const resumeFailed = /message was queued, but could not resume/i.test(stderr);
    return { state: 'queued', queueId: ack[1], detail: resumeFailed ? 'Codex 已收进队列，但暂时无法启动会话。若原窗口仍开着，可在那里启动下一轮。' : undefined };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES') return { state: 'rejected', detail: '看板无法启动本机 Codex CLI。' };
    return { state: 'unconfirmed', detail: '未收到 Codex 入队回执，请先查看原会话再决定是否重发。' };
  }
}

export function createSessionMessages(
  path = process.env.BOARD_INTERVENTION_DB || fileURLToPath(new URL('../../logs/session-messages.sqlite', import.meta.url)),
  send = sendToCodex,
  canQueue = async () => await localCodexAvailable() || Boolean(await codexQueueCli()),
  agy: {
    available: typeof antigravityAvailable; workspace: typeof antigravityWorkspace;
    start: (id: string, cwd: string, text: string, model?: string) => AntigravityExecution;
    models?: typeof antigravityLaunchModels;
  } = { available: antigravityAvailable, workspace: antigravityWorkspace,
    start: (id, cwd, text, model) => startAntigravityMessage(id, cwd, text, undefined, model) },
  wakeCodexQueue = startCodexQueue,
  promoteNativeQueue = promoteCodexQueue,
  cancelNativeQueue = cancelCodexQueue,
) {
  let store: DatabaseSync | undefined;
  let cli: { expires: number; check: Promise<boolean> } | undefined;
  let agyCli: { expires: number; check: Promise<boolean> } | undefined;
  const sending = new Set<string>();
  const agyRunning = new Map<string, AntigravityRun>();
  const codexWaking = new Set<string>();

  function database() {
    if (store) return store;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        PRAGMA busy_timeout = 3000;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, digest TEXT NOT NULL,
          preview TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL,
          created_at INTEGER NOT NULL, detail TEXT, turn_id TEXT, preview_meta TEXT,
          queue_id TEXT, queue_client_id TEXT, delivery_digest TEXT, dispatch_text TEXT, dispatch_model TEXT, promotion_input TEXT
        );
        CREATE INDEX IF NOT EXISTS messages_by_task ON messages (task_id, created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS messages_pending_text ON messages (task_id, digest)
          WHERE state IN ('dispatching', 'unconfirmed', 'queued');
      `);
      const columns = db.prepare('PRAGMA table_info(messages)').all();
      for (const name of ['preview_meta', 'queue_id', 'queue_client_id', 'delivery_digest', 'dispatch_text', 'dispatch_model', 'promotion_input']) {
        if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE messages ADD COLUMN ${name} TEXT`);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.close();
      throw error;
    }
    store = db;
    return db;
  }

  function agyBusy(task: MessageTarget) {
    return agyRunning.has(task.id) || task.status === 'working' || task.status === 'needs-you';
  }

  async function capability(task: MessageTarget) {
    const agyId = antigravityConversation(task);
    if (agyId) {
      if (task.status === 'unknown') return { reason: '暂时无法确认 Antigravity 会话状态。', canDraft: true } as const;
      if (!agyCli || agyCli.expires < Date.now()) agyCli = { expires: Date.now() + 30_000, check: agy.available() };
      if (!await agyCli.check) return { reason: '本机没有可恢复会话的 Antigravity CLI。', canDraft: true } as const;
      if (!await agy.workspace(task, agyId)) return { reason: '未能确认原会话的工作目录，请先在 CLI 打开该会话。', canDraft: true } as const;
      return { mode: agyBusy(task) ? 'queue' as const : 'resume' as const, canDraft: true };
    }
    if (task.tool === 'gemini' && task.surface === 'Antigravity 桌面端') {
      return { reason: '可在看板查看对话。发送消息请在原 Antigravity 桌面会话中操作。' } as const;
    }
    if (!taskIdPattern.test(task.id) || task.tool !== 'codex' || !['CLI', '桌面端'].includes(task.surface)) {
      return { reason: '当前会话仅支持查看。' } as const;
    }
    if (!cli || cli.expires < Date.now()) cli = { expires: Date.now() + 30_000, check: canQueue() };
    if (!await cli.check) return { reason: '本机没有可用的 Codex 消息队列。', canDraft: true } as const;
    if (task.status === 'unknown') return { reason: '暂时无法确认会话状态。', canDraft: true } as const;
    const mode: MessageMode = task.status === 'working' || task.status === 'needs-you' ? 'queue' : 'resume';
    return { mode } as const;
  }

  async function dispatchReady(tasks: MessageTarget[], readEvidence?: ReadMessageEvidence) {
    if (!store && !existsSync(path)) return;
    await Promise.all([dispatchAntigravityReady(tasks, readEvidence), dispatchCodexReady(tasks)]);
  }

  async function dispatchCodexReady(tasks: MessageTarget[]) {
    const ready = tasks.filter(task => task.tool === 'codex' && task.status !== 'working' && task.status !== 'needs-you');
    if (!ready.length) return;
    const db = database();
    const pending = db.prepare("SELECT queue_id FROM messages WHERE task_id = ? AND state = 'queued' AND queue_id IS NOT NULL");
    const started = db.prepare("UPDATE messages SET state = 'processing', turn_id = ?, detail = NULL WHERE task_id = ? AND queue_id = ? AND state = 'queued'");
    await Promise.all(ready.map(async task => {
      if (codexWaking.has(task.id)) return;
      const owned = new Set((pending.all(task.id) as { queue_id: string }[]).map(row => row.queue_id));
      if (!owned.size) return;
      codexWaking.add(task.id);
      try {
        const result = await wakeCodexQueue(task, owned);
        if (result) started.run(result.turnId, task.id, result.queueId);
      } finally { codexWaking.delete(task.id); }
    }));
  }

  async function settleAntigravityRun(task: MessageTarget, run: AntigravityRun, readEvidence?: ReadMessageEvidence) {
    const finish = run.execution?.finishFromHistory;
    const earliest = Math.floor(run.startedAt / 1000) * 1000;
    if (!finish || !readEvidence || run.checking || (run.checkedAt && Date.now() - run.checkedAt < 4000)
      || (task.turn?.endedAt !== undefined && task.turn.endedAt < earliest)) return;
    const row = getReceiptRow(task.id, run.id);
    if (!row || row.state !== 'processing') return;
    run.checking = true;
    run.checkedAt = Date.now();
    try {
      const events = await readEvidence(task.id);
      if (agyRunning.get(task.id) !== run || !events) return;
      const input = events.inputs.findLast(item => item.digest === (row.delivery_digest ?? row.digest)
        && item.at >= earliest && (run.priorTurnAt === undefined || item.at > run.priorTurnAt)
        && (row.turn_id === null || item.turnId === row.turn_id)
        && (task.turn === undefined || item.at === task.turn.startedAt));
      const turn = input && events.turns.find(item => item.turnId === input.turnId);
      if (!turn) return;
      database().prepare("UPDATE messages SET turn_id = ? WHERE id = ? AND state = 'processing' AND turn_id IS NULL")
        .run(turn.turnId, run.id);
      finish(turn.outcome);
    } finally { run.checking = false; }
  }

  async function dispatchAntigravityReady(tasks: MessageTarget[], readEvidence?: ReadMessageEvidence) {
    const ready = tasks.filter(task => antigravityConversation(task) && !['working', 'needs-you', 'unknown'].includes(task.status));
    if (!ready.length) return;
    const db = database();
    const next = db.prepare("SELECT id, dispatch_text, dispatch_model FROM messages WHERE task_id = ? AND state = 'queued' AND dispatch_text IS NOT NULL ORDER BY created_at, rowid LIMIT 1");
    const claim = db.prepare("UPDATE messages SET state = 'dispatching', dispatch_text = NULL, dispatch_model = NULL WHERE id = ? AND state = 'queued' AND dispatch_text IS NOT NULL");
    const accepted = db.prepare("UPDATE messages SET state = ?, detail = ? WHERE id = ? AND state = 'dispatching'");
    const settled = db.prepare("UPDATE messages SET state = ?, detail = ? WHERE id = ? AND state IN ('processing', 'unconfirmed')");
    await Promise.all(ready.map(async task => {
      const active = agyRunning.get(task.id);
      if (active) { await settleAntigravityRun(task, active, readEvidence); return; }
      const queued = next.get(task.id) as { id: string; dispatch_text: string; dispatch_model?: string } | undefined;
      if (!queued) return;
      const id = antigravityConversation(task)!;
      const run: AntigravityRun = { id: queued.id, startedAt: Date.now(), priorTurnAt: task.turn?.startedAt };
      agyRunning.set(task.id, run);
      let launched = false;
      try {
        const cap = await capability(task);
        if (!cap.mode) return;
        const cwd = await agy.workspace(task, id);
        if (!cwd || !claim.run(queued.id).changes) return;
        run.startedAt = Date.now();
        const execution = agy.start(id, cwd, queued.dispatch_text, queued.dispatch_model ?? undefined);
        run.execution = execution;
        const ack = await execution.started;
        accepted.run(ack.state, ack.detail ?? null, queued.id);
        launched = true;
        void execution.done.then(result => settled.run(result.state, result.detail ?? null, queued.id))
          .catch(() => console.error('Could not record Antigravity CLI result'))
          .finally(() => agyRunning.delete(task.id));
      } catch {
        accepted.run('rejected', '暂时无法启动 Antigravity CLI。', queued.id);
      } finally {
        if (!launched) agyRunning.delete(task.id);
      }
    }));
  }

  function view(row: Stored) {
    const active = sending.has(row.id) || agyRunning.get(row.task_id)?.id === row.id;
    const state = row.state === 'dispatching' ? active ? 'sending' : 'unconfirmed' : row.state;
    const meta = row.preview_meta ? JSON.parse(row.preview_meta) as { files: { name: string }[]; imageCount: number } : undefined;
    return {
      id: row.id, text: row.preview, at: row.created_at, state, detail: row.detail ?? undefined, queueId: row.queue_id ?? undefined,
      deliveryConfirmed: !!row.turn_id || state === 'steered',
      files: meta?.files.length ? meta.files : undefined, images: meta?.imageCount ? Array<null>(meta.imageCount).fill(null) : undefined,
    };
  }

  function includeConversationMessage(row: Stored, events?: MessageEvents) {
    const input = row.turn_id && events?.inputs.find(item =>
      item.turnId === row.turn_id && (item.clientId === row.id || item.clientId === row.queue_client_id
        || item.digest === (row.delivery_digest ?? row.digest)) && item.messageId);
    return { ...view(row), conversationMessageId: input ? input.messageId : undefined };
  }

  function rows(taskId: string, limit: number) {
    return database().prepare("SELECT * FROM messages WHERE task_id = ? AND state <> 'deleted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(taskId, limit) as Stored[];
  }

  function getReceiptRow(taskId: string, id: string) {
    if (!store && !existsSync(path)) return;
    return database().prepare("SELECT * FROM messages WHERE task_id = ? AND id = ? AND state <> 'deleted'").get(taskId, id) as Stored | undefined;
  }

  function receipt(task: MessageTarget, id: string) {
    const row = getReceiptRow(task.id, id);
    if (row) return view(row);
  }

  function checkReceipt(task: MessageTarget, id: string) {
    if (!requestIdPattern.test(id)) throw new SessionMessageError('发送回执编号不正确。', 400);
    if (!store && !existsSync(path)) return null;
    const row = database().prepare('SELECT * FROM messages WHERE task_id = ? AND id = ?').get(task.id, id) as Stored | undefined;
    return row ? view(row) : null;
  }

  async function promote(task: MessageTarget, id: unknown, expectedTurnId: unknown, questionId?: string) {
    if (task.tool !== 'codex' || !taskIdPattern.test(task.id) || !['CLI', '桌面端'].includes(task.surface)) {
      throw new SessionMessageError('当前会话不支持引导队列消息。', 409);
    }
    if (typeof id !== 'string' || !requestIdPattern.test(id)
      || typeof expectedTurnId !== 'string' || !/^[\w.:-]{1,128}$/.test(expectedTurnId)) {
      throw new SessionMessageError('请指定排队消息和当前回合。', 400);
    }
    const row = getReceiptRow(task.id, id);
    if (!row) throw new SessionMessageError('找不到这条排队消息。', 404);
    if (row.state !== 'queued') return view(row);
    if (!row.queue_id || !requestIdPattern.test(row.queue_id) || codexWaking.has(task.id)) {
      throw new SessionMessageError('暂时无法核对原队列，请稍后重试。', 409);
    }
    const db = database();
    const startedAt = Date.now();
    const claim = db.prepare("UPDATE messages SET state = 'dispatching', promotion_input = ? WHERE id = ? AND state = 'queued' AND queue_id = ?");
    if (!claim.run(JSON.stringify({ startedAt }), row.id, row.queue_id).changes) return view(getReceiptRow(task.id, id)!);
    const preserve = db.prepare('UPDATE messages SET promotion_input = ?, queue_client_id = ?, delivery_digest = ? WHERE id = ?');
    const settle = db.prepare(`UPDATE messages SET state = ?, detail = ?, queue_id = ?, turn_id = ?,
      promotion_input = CASE WHEN ? = 'unconfirmed' THEN promotion_input ELSE NULL END
      WHERE id = ? AND state = 'dispatching'`);
    sending.add(row.id);
    try {
      const result = await promoteNativeQueue(task, row.queue_id, expectedTurnId, questionId, item => {
        preserve.run(JSON.stringify({ startedAt, item }), item.clientUserMessageId, queuedMessageDigest(item), row.id);
      });
      settle.run(result.state, 'detail' in result ? result.detail : null,
        'queueId' in result ? result.queueId : result.state === 'unconfirmed' ? row.queue_id : null,
        'turnId' in result ? result.turnId : null, result.state, row.id);
      return view(getReceiptRow(task.id, id)!);
    } finally { sending.delete(row.id); }
  }

  async function cancelQueued(task: MessageTarget, id: unknown) {
    const agyId = antigravityConversation(task);
    if (!agyId && (task.tool !== 'codex' || !taskIdPattern.test(task.id) || !['CLI', '桌面端'].includes(task.surface))) {
      throw new SessionMessageError('当前会话不支持取消排队。', 409);
    }
    if (typeof id !== 'string' || !requestIdPattern.test(id)) throw new SessionMessageError('请指定排队消息。', 400);
    const db = database();
    const find = db.prepare('SELECT * FROM messages WHERE task_id = ? AND id = ?');
    const row = find.get(task.id, id) as Stored | undefined;
    if (!row) throw new SessionMessageError('找不到这条排队消息。', 404);
    if (row.state === 'deleted') return view(row);
    if (row.state !== 'queued' || row.mode === 'answer') throw new SessionMessageError('这条消息已经不能取消排队。', 409);
    if (agyId) {
      const deleted = db.prepare("UPDATE messages SET state = 'deleted', detail = NULL, dispatch_text = NULL, dispatch_model = NULL WHERE id = ? AND state = 'queued' AND dispatch_text IS NOT NULL");
      if (!deleted.run(id).changes) throw new SessionMessageError('这条消息已经开始发送。', 409);
      return view(find.get(task.id, id) as Stored);
    }
    if (!row.queue_id || !requestIdPattern.test(row.queue_id) || codexWaking.has(task.id)) {
      throw new SessionMessageError('暂时无法核对原队列，请稍后重试。', 409);
    }
    const claim = db.prepare("UPDATE messages SET state = 'dispatching', promotion_input = ? WHERE id = ? AND state = 'queued' AND queue_id = ?");
    if (!claim.run(JSON.stringify({ startedAt: Date.now() }), id, row.queue_id).changes) {
      throw new SessionMessageError('排队消息状态已变化，请刷新后再试。', 409);
    }
    sending.add(id);
    try {
      const result = await cancelNativeQueue(task, row.queue_id);
      db.prepare(`UPDATE messages SET state = ?, detail = ?, queue_id = ?,
        promotion_input = CASE WHEN ? = 'unconfirmed' THEN promotion_input ELSE NULL END
        WHERE id = ? AND state = 'dispatching'`).run(result.state, 'detail' in result ? result.detail : null,
        result.state === 'deleted' ? null : row.queue_id, result.state, id);
      return view(find.get(task.id, id) as Stored);
    } finally { sending.delete(id); }
  }

  function linkQueuedReceipts(taskId: string, queue: NativeQueuedMessage[]) {
    const outstanding = database().prepare(`
      SELECT * FROM messages WHERE task_id = ? AND turn_id IS NULL AND
        (state IN ('queued', 'unconfirmed') OR state = 'dispatching' AND promotion_input IS NOT NULL)
    `).all(taskId) as Stored[];
    const entries = queue.map(item => ({ item, digest: queuedMessageDigest(item) }));
    const link = database().prepare(`
      UPDATE messages SET queue_id = ?, queue_client_id = ?, delivery_digest = ? WHERE id = ?
    `);
    const restore = database().prepare("UPDATE messages SET state = 'queued', detail = NULL, promotion_input = NULL WHERE id = ?");
    for (const { item, digest } of entries) {
      let receipt = outstanding.find(row => row.queue_id === item.id || row.id === item.clientUserMessageId
        || (row.queue_client_id && row.queue_client_id === item.clientUserMessageId));
      if (!receipt && entries.filter(entry => entry.digest === digest).length === 1) {
        const matches = outstanding.filter(row => !row.queue_id && (row.delivery_digest ?? row.digest) === digest);
        if (matches.length === 1) receipt = matches[0];
      }
      if (receipt && (receipt.queue_id !== item.id || receipt.queue_client_id !== item.clientUserMessageId || receipt.delivery_digest !== digest)) {
        link.run(item.id, item.clientUserMessageId, digest, receipt.id);
      }
      if (receipt?.promotion_input && !sending.has(receipt.id)
        && (receipt.state !== 'dispatching' || Date.now() - JSON.parse(receipt.promotion_input).startedAt > 30_000)) restore.run(receipt.id);
    }
  }

  async function list(task: MessageTarget, evidence?: MessageEvents, nativeQueue?: NativeQueuedMessage[]) {
    const cap = await capability(task);
    const agyId = antigravityConversation(task);
    if (!agyId && (task.tool !== 'codex' || !taskIdPattern.test(task.id))) return { ...cap, messages: [] };
    if (!agyId && nativeQueue?.length) linkQueuedReceipts(task.id, nativeQueue);
    let recent = rows(task.id, receiptLimit);
    const canAttachImages = Boolean(!agyId && cap.mode && await localCodexAvailable());
    const canAttachFiles = Boolean(cap.mode);
    const activeStates = agyId
      ? ['processing', 'completed', 'interrupted', 'unconfirmed']
      : ['queued', 'steered', 'unconfirmed', 'dispatching', 'processing'];
    if (evidence && recent.some(row => activeStates.includes(row.state))) {
      const noteInput = database().prepare(`
        UPDATE messages SET state = CASE WHEN state IN ('completed', 'interrupted') THEN state ELSE 'processing' END, turn_id = ?, promotion_input = NULL
        WHERE id = ? AND state IN ('queued', 'steered', 'unconfirmed', 'dispatching', 'processing', 'completed', 'interrupted') AND turn_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM messages WHERE task_id = ? AND COALESCE(delivery_digest, digest) = ? AND turn_id = ?)
      `);
      const noteSteer = database().prepare("UPDATE messages SET turn_id = ? WHERE id = ? AND turn_id IS NULL AND state = 'steered'");
      const noteEnd = database().prepare(`UPDATE messages SET state = ?, detail = NULL WHERE id = ? AND turn_id = ?
        AND (state IN ('processing', 'steered') OR (state = 'interrupted' AND ? = 'completed'))`);
      for (const row of recent.reverse()) {
        if (sending.has(row.id) || !activeStates.includes(row.state)) continue;
        if (!row.turn_id && row.state === 'steered') {
          const turnId = /^\["steer","([\w.:-]{1,128})"\]$/.exec(row.mode)?.[1];
          if (turnId && noteSteer.run(turnId, row.id).changes) row.turn_id = turnId;
        }
        if (!row.turn_id) {
          const digest = row.delivery_digest ?? row.digest;
          const direct = evidence.inputs.find(item => item.clientId === row.id || item.clientId === row.queue_client_id);
          const candidates = direct ? [direct] : evidence.inputs.filter(item => {
            // Antigravity records log timestamps to the second; receipts keep milliseconds.
            const earliest = agyId && item.at % 1000 === 0 ? Math.floor(row.created_at / 1000) * 1000 : row.created_at;
            return item.digest === digest && item.at >= earliest;
          });
          for (const input of candidates) {
            if (!noteInput.run(input.turnId, row.id, task.id, digest, input.turnId).changes) continue;
            row.turn_id = input.turnId;
            break;
          }
        }
        const turn = row.turn_id && evidence.turns.find(item => item.turnId === row.turn_id);
        if (turn && (!agyId || !agyRunning.has(task.id))) noteEnd.run(turn.outcome, row.id, turn.turnId, turn.outcome);
      }
      recent = rows(task.id, receiptLimit);
    }
    const canCancelQueued = recent.filter(row => row.state === 'queued' && row.mode !== 'answer'
      && (agyId ? row.dispatch_text !== null : nativeQueue?.some(item => item.id === row.queue_id))).map(row => row.id);
    return { ...cap, canAttachImages, canAttachFiles, canCancelQueued, messages: recent.map(row => {
      const message = includeConversationMessage(row, evidence);
      if (message.state !== 'queued' || message.queueId || message.detail) return message;
      const detail = cap.reason || (task.status === 'needs-you' ? '等待原会话处理当前问题。'
        : agyBusy(task) ? '等待当前回合结束。' : '等待本机调度发送。');
      return { ...message, detail };
    }) };
  }

  async function submit(task: MessageTarget, raw: unknown, directAnswer = false) {
    const body = readMessage(raw, directAnswer);
    const agyId = antigravityConversation(task);
    const thread = task.tool === 'codex' ? taskIdPattern.exec(task.id)?.[1] : undefined;
    if (!thread && !agyId) throw new SessionMessageError('当前会话仅支持查看。', 409);
    if (agyId && (body.mode === 'steer' || body.mode === 'answer' || body.images.length)) {
      throw new SessionMessageError('Antigravity CLI 可继续会话或排队发送，当前无法引导正在运行的回合。', 400);
    }
    const db = database();
    const find = db.prepare('SELECT * FROM messages WHERE id = ?');
    const existing = () => {
      const row = find.get(body.id) as Stored | undefined;
      if (!row) return;
      if (directAnswer && row.task_id === task.id && row.mode === body.intent && row.state === 'rejected') return;
      if (row.task_id !== task.id || row.digest !== body.digest || row.mode !== body.intent) {
        throw new SessionMessageError('此发送请求已用于另一条指令。', 409);
      }
      return view(row);
    };
    const previous = find.get(body.id) as Stored | undefined;
    const retryAnswer = directAnswer && previous?.state === 'rejected' && previous.task_id === task.id && previous.mode === body.intent;
    if (previous && !retryAnswer) return existing()!;
    const cap = body.mode === 'steer' || body.mode === 'answer' ? { mode: body.mode } : await capability(task);
    const sendMode = cap.mode;
    if (!sendMode) throw new SessionMessageError(('reason' in cap && cap.reason) || '当前会话暂时无法发送。', 409);
    let dispatchModel: string | null = null;
    if (agyId && (body.model || body.effort)) {
      const selected = (await (agy.models ?? antigravityLaunchModels)()).find(model => model.id === body.model);
      if (!selected || (body.effort && !selected.efforts?.includes(body.effort))) {
        throw new SessionMessageError('所选模型或思考强度已不可用。', 400);
      }
      const effort = body.effort ?? selected.defaultEffort;
      dispatchModel = effort ? selected.id + '-' + effort : selected.id;
    }
    const replies = readAsyncReplies(body.text);
    const preview = replies.length ? { text: asyncReplyText(replies), files: [] } : splitChatAttachments(body.text);
    const receiptFiles = [...body.files, ...preview.files].map(({ name }) => ({ name }));
    const previewMeta = receiptFiles.length || body.images.length
      ? JSON.stringify({ files: receiptFiles, imageCount: body.images.length })
      : null;
    const previewText = display(preview.text, 300, true) ?? (previewMeta ? '' : '指令已提交');
    const inserted = retryAnswer ? db.prepare(`
      UPDATE messages SET state = 'dispatching', digest = ?, preview = ?, created_at = ?, detail = NULL,
        turn_id = NULL, preview_meta = ?, queue_id = NULL, queue_client_id = NULL, delivery_digest = NULL
      WHERE id = ? AND state = 'rejected'
    `).run(body.digest, previewText, Date.now(), previewMeta, body.id) : db.prepare(`
      INSERT OR IGNORE INTO messages (id, task_id, digest, preview, mode, state, created_at, preview_meta)
      VALUES (?, ?, ?, ?, ?, 'dispatching', ?, ?)
    `).run(body.id, task.id, body.digest, previewText, body.intent, Date.now(), previewMeta);
    if (!inserted.changes) {
      const pending = existing();
      if (pending) return pending;
      throw new SessionMessageError('相同指令仍在等待回执，请查看对话中的发送记录。', 409);
    }
    sending.add(body.id);
    try {
      let deliveryText: string;
      try {
        deliveryText = await withSessionFiles(path, body.id, body.text, body.files);
      } catch {
        db.prepare("UPDATE messages SET state = 'rejected', detail = ? WHERE id = ?")
          .run('无法在会话所在设备保存附件。', body.id);
        return view(find.get(body.id) as Stored);
      }
      if (body.files.length) db.prepare('UPDATE messages SET delivery_digest = ? WHERE id = ?')
        .run(messageDigest(deliveryText, body.images), body.id);
      if (agyId) {
        db.prepare("UPDATE messages SET state = 'queued', dispatch_text = ?, dispatch_model = ? WHERE id = ? AND state = 'dispatching'")
          .run(deliveryText, dispatchModel, body.id);
        void dispatchReady([task]).catch(() => console.error('Could not process the Antigravity message queue'));
        return view(find.get(body.id) as Stored);
      }
      const result = await send(thread!, deliveryText, sendMode, body.id, body.images, {
        model: body.model, ...(body.effort ? { effort: body.effort } : {}), mayResume: task.status === 'finished' || task.status === 'failed', expectedTurnId: body.expectedTurnId,
      });
      db.prepare("UPDATE messages SET state = ?, detail = ?, queue_id = ?, turn_id = ? WHERE id = ? AND state = 'dispatching'")
        .run(result.state, result.detail ?? null, result.queueId ?? null,
          result.turnId ?? (result.state === 'steered' ? body.expectedTurnId ?? null : null), body.id);
      return view(find.get(body.id) as Stored);
    } finally {
      sending.delete(body.id);
    }
  }

  function close() {
    store?.close();
    store = undefined;
  }

  return { list, submit, receipt, checkReceipt, promote, cancelQueued, dispatchReady, close };
}
