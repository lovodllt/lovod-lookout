import { argsOf, arr, clockMs, commandResult, commandText, content, cut, describeCommand, describeTool, display, duration, durationLabel, editAction, messageDigest, num, obj, scriptActions, sentence, standaloneScriptPatch, stripContext, time } from './traceFields.ts';
import { replayGeminiMessages } from './geminiReplay.ts';
import { asyncReplyText, readAsyncPrompt, readAsyncReplies, type AsyncPrompt } from './asyncQuestions.ts';
import { generatedImage, historyImage } from './conversationImages.ts';
import { chatFileName, mentionedChatFiles, splitChatAttachments } from './chatAttachments.ts';
import { summarySentence, summaryText } from './summaryText.ts';
import { antigravityModelVariant, readModelSelection } from './sessionModel.ts';
import { newStats, type Activity, type ConversationEntry, type ConversationFile, type FileChange, type Step, type TaskStatus, type Waiting } from './types.ts';

type Wire = Record<string, any>;
type Action = ReturnType<typeof describeTool>;
type Entry = { step: Step; action?: Action; failureCount?: number };
const actionKinds = new Set(['command', 'read', 'edit', 'search', 'tool', 'agent']);
const endStatus = /^(?:done|completed|success|succeeded|error|failed|cancelled|canceled|interrupted|rejected|aborted|denied|errored|timed_out)$/i;
const abortedStatus = /cancel|interrupt|abort/i;
export const CONVERSATION_USER_LIMIT = 5;

function matchingChangePath(left: string, right: string) {
  left = left.replaceAll('\\', '/');
  right = right.replaceAll('\\', '/');
  return left === right || left.endsWith('/' + right) || right.endsWith('/' + left);
}

function planOf(input: unknown): Activity['plan'] {
  const plan = arr(input).slice(0, 30).flatMap(item => {
    const text = display(typeof item === 'string' ? item : item?.step ?? item?.text ?? item?.content ?? item?.description ?? item?.title ?? item?.Text ?? item?.Description, 250);
    if (!text) return [];
    const state = String(item?.status ?? item?.Status ?? item?.state ?? '').toLowerCase().replace(/[^a-z]/g, '');
    const status = ['completed', 'done', 'complete', 'finished'].includes(state) ? 'done' : ['inprogress', 'active', 'running', 'doing'].includes(state) ? 'active' : 'pending';
    return [{ text, status } as const];
  });
  return plan.length ? plan : undefined;
}

type ChatBody = Pick<ConversationEntry, 'text' | 'images' | 'files' | 'phase'>;
type ChatMetadata = { nativeId?: string; files?: ConversationFile[]; phase?: ConversationEntry['phase'] };

function recentConversation(steps: Step[], chat: Map<string, ChatBody>, userLimit: number | null) {
  const messages: ConversationEntry[] = [];
  let userMessages = 0;
  let oldestUser = -1;
  let previousTurn: string | undefined;
  let previousText: string | undefined;
  const turnDurations = new Map<string, number>();
  for (const step of steps) {
    if (step.kind === 'turn' && step.turnId && step.id.endsWith(':end') && step.durationMs !== undefined) {
      turnDurations.set(step.turnId, step.durationMs);
    }
  }
  for (const step of steps) {
    if (step.kind !== 'user' && step.kind !== 'message') continue;
    const message = chat.get(step.id);
    if (!message) continue;
    if (step.kind === 'message' && step.turnId === previousTurn && message.text === previousText && !message.images?.length) continue;
    previousTurn = step.turnId;
    previousText = step.kind === 'message' ? message.text : undefined;
    messages.push({
      ...message, id: step.id, role: step.kind === 'user' ? 'user' : 'assistant', at: step.at, turnId: step.turnId,
      elapsedMs: message.phase === 'final' && step.turnId ? turnDurations.get(step.turnId) : undefined,
    });
    if (step.kind === 'user') {
      oldestUser = messages.length - 1;
      if (++userMessages === userLimit) break;
    }
  }
  return (oldestUser < 0 ? messages : messages.slice(0, oldestUser + 1)).reverse();
}

function imageBlocks(blocks: unknown) {
  return arr(blocks).flatMap(block => {
    if (!block || block.thought === true) return [];
    const inline = block.inlineData ?? block.inline_data;
    const source = inline ?? block.source;
    const mime = source?.mimeType ?? source?.mime_type ?? source?.media_type;
    if (!/^(input_image|output_image|image|local_?image)$/i.test(String(block.type)) &&
        !(inline && typeof mime === 'string' && mime.startsWith('image/'))) return [];
    const base64 = (inline || source?.type === 'base64') && typeof source?.data === 'string'
      ? `data:${mime};base64,${source.data}` : undefined;
    return [historyImage(block.image_url?.url ?? block.image_url ?? block.url ?? source?.url ?? base64 ?? block.path)
      ?? generatedImage(block.b64_json)];
  });
}

function fileBlocks(blocks: unknown) {
  return arr(blocks).filter(block => /^(input_file|output_file|file|local_?file|document)$/i.test(String(block?.type)))
    .flatMap(block => {
      const name = chatFileName(block.filename ?? block.name ?? block.path);
      return name ? [{ name }] : [];
    });
}

function assistantPhase(value: unknown): ConversationEntry['phase'] {
  if (value === 'commentary') return 'commentary';
  if (value === 'final_answer' || value === 'final') return 'final';
}

function activity(depth: Activity['depth'], truncated: boolean, userLimit: number | null) {
  const entries = new Map<string, Entry>();
  const background = new Map<string, string>();
  const seenMessages = new Map<string, { id: string; nativeId?: string }>();
  const chat = new Map<string, ChatBody>();
  let turnId: string | undefined;
  let turn: Activity['turn'];
  let outcome: Activity['outcome'];
  let failure: string | undefined;
  let plan: Activity['plan'];
  let goal: string | undefined;
  let lastMessage: Activity['lastMessage'];
  let tokens: Activity['tokens'];
  let modelUsage: Activity['modelUsage'];
  let turnSeen = false;

  function setModelUsage(model?: unknown, effort?: unknown) {
    modelUsage = readModelSelection(model, effort);
  }

  function message(id: string, kind: 'user' | 'message', at: number, raw: string, images: (string | null)[] = [], metadata: ChatMetadata = {}) {
    const { nativeId, phase } = metadata;
    const text = display(kind === 'user' ? stripContext(raw) : raw, 24001, true) ?? '';
    const body = cut(text, 24000);
    const prepared = kind === 'user' ? splitChatAttachments(body) : { text: body, files: [] };
    const files = [...prepared.files];
    for (const file of [...(metadata.files ?? []), ...(kind === 'user' ? mentionedChatFiles(raw) : [])]) {
      if (!files.some(item => item.name === file.name)) files.push(file);
    }
    if (!text && !images.length && !files.length) return;
    // Separate image-only replies have no text with which to distinguish them.
    const key = kind === 'message' && !text && images.length
      ? `${turnId}:image:${id}` : `${turnId}:${kind}:${text}`;
    const previous = seenMessages.get(key);
    if (previous && !(nativeId && previous.nativeId && nativeId !== previous.nativeId)
      && Math.abs(at - (entries.get(previous.id)?.step.at ?? at)) < 3000) {
      const prior = chat.get(previous.id);
      if (prior) {
        if (images.length) {
          const combined = prior.images?.slice() ?? [];
          images.forEach((image,index) => {
            const old = combined[index];
            if (!old || (image && (!old.startsWith('data:') || (nativeId && image.startsWith('data:'))))) combined[index] = image;
          });
          prior.images = combined;
        }
        if (files.length) {
          const existing = prior.files ?? [];
          prior.files = [...existing, ...files.filter(file => !existing.some(item => item.name === file.name))];
        }
        if (phase === 'final' || !prior.phase) prior.phase = phase;
      }
      previous.nativeId ??= nativeId;
      return previous.id;
    }
    const chatText = prepared.text + (body === text ? '' : '…');
    const stepText = chatText || (files.length ? `文件附件：${files.map(file => file.name).join('、')}` : '');
    const step = { id, kind, at, title: sentence(stepText) ?? (kind === 'user' ? '用户指令' : 'AI 回复'), text: stepText, state: 'done' as const, turnId };
    entries.set(id, { step });
    chat.set(id, {
      text: chatText, images: images.length ? images : undefined,
      files: files.length ? files : undefined, phase,
    });
    seenMessages.set(key, { id, nativeId });
    if (kind === 'user') goal = cut(text || (images.length ? '图片附件' : '文件附件'), 300);
    else if (!lastMessage || at >= lastMessage.at) lastMessage = { at, text: cut(text || (images.length ? '图片附件' : '文件附件'), 400) };
    return id;
  }

  function start(id: string, at: number, index?: number, emit = true) {
    if (id === turnId && turn) return;
    settleOpen('pending');
    turnSeen = true;
    plan = undefined;
    tokens = undefined;
    outcome = failure = undefined;
    turnId = id;
    turn = { startedAt: at, index };
    if (emit) entries.set(`turn:${id}:start`, { step: { id: `turn:${id}:start`, kind: 'turn', title: '开始处理本轮请求', at, state: 'done', turnId } });
  }

  function settleOpen(state: 'pending' | 'failed') {
    for (const { step } of entries.values()) {
      if (step.turnId !== turnId || step.state !== 'running') continue;
      step.state = state;
      if (state === 'failed') step.detail ??= '回合中断，未记录完成';
    }
    background.clear();
  }

  function end(at: number, state: NonNullable<Activity['outcome']>, reason?: string, id?: string, began?: number, measured?: number) {
    if (id && id !== turnId) {
      if (turnId) return;
      turnId = id;
      for (const { step } of entries.values()) step.turnId ??= id;
    }
    if (!turn && began !== undefined) turn = { startedAt: began };
    if (turn) turn.endedAt = at;
    outcome = state;
    failure = reason;
    settleOpen('pending');
    const elapsed = measured ?? (turn ? Math.max(0, at - turn.startedAt) : undefined);
    const key = `turn:${turnId ?? at}:end`;
    entries.set(key, { step: { id: key, kind: 'turn', title: state === 'aborted' ? '本轮已中断' : state === 'failed' ? '本轮失败' : '本轮处理完成', at, state: state === 'done' ? 'done' : 'failed', turnId, durationMs: elapsed, detail: reason } });
  }

  function updatePlan(id: string, at: number, raw: unknown, explanation?: unknown) {
    const next = planOf(raw);
    if (!next) return;
    if (JSON.stringify(plan) === JSON.stringify(next)) return;
    plan = next;
    const active = plan.find(item => item.status === 'active');
    const text = display([display(explanation), ...plan.map(item => `${{ done: '已完成', active: '进行中', pending: '待处理' }[item.status]} · ${item.text}`)].filter(Boolean).join('\n'), 2000, true);
    entries.set(id, { step: { id, kind: 'plan', title: active ? `推进计划：${active.text}` : `更新计划：${plan[0].text}`, detail: `${plan.filter(item => item.status === 'done').length}/${plan.length} 步已完成`, text, at, state: 'done', turnId } });
  }

  function call(id: string, at: number, action: Action) {
    const target = action.pollId ? entries.get(background.get(action.pollId) ?? '') : undefined;
    const title = target ? `查看后台命令输出：${target.step.title}` : action.pollId ? `查看后台命令输出：会话 ${action.pollId}` : action.title;
    const paths = action.paths?.filter(Boolean);
    const old = entries.get(id);
    if (old) {
      old.action = { ...action, changes: action.changes?.length ? action.changes : old.action?.changes };
      old.step = { ...old.step, title: display(title, 160) ?? old.step.title, command: action.command ?? old.step.command, cwd: action.cwd ?? old.step.cwd, paths: paths?.length ? paths : old.step.paths, diff: action.diff ?? old.step.diff };
      return;
    }
    entries.set(id, { action, step: { id, kind: action.kind, title: display(title, 160) ?? '工具调用', state: 'running', at, turnId, command: action.command, cwd: action.cwd, paths: paths?.length ? paths : undefined, diff: action.diff } });
  }

  function finish(id: string, at: number, raw: unknown, options: { durationMs?: number; running?: boolean; ordered?: boolean } = {}) {
    const entry = entries.get(id);
    if (!entry) return;
    const { step, action } = entry;
    const result = commandResult(raw, step.title.startsWith('跑测试 '));
    step.state = options.running || result.background && !action?.pollId ? 'running' : result.failed ? 'failed' : 'done';
    step.exitCode = result.exitCode ?? step.exitCode;
    step.output = result.output ?? step.output;
    step.durationMs = result.durationMs ?? options.durationMs ?? step.durationMs ?? (options.ordered && at >= step.at ? at - step.at : undefined);
    entry.failureCount = result.failureCount ?? entry.failureCount;
    if (step.kind === 'approval') {
      const status = String(obj(raw).status ?? '');
      step.detail = /^(?:allow|allowed|approve|approved|accept|accepted|granted)$/i.test(status) ? '已批准' : /^(?:deny|denied|reject|rejected)$/i.test(status) ? '已拒绝' : action?.waiting?.reason === 'question' && !result.failed ? '已回答' : undefined;
    }
    if (result.backendId && step.state === 'running') background.set(result.backendId, id);
    if (action?.pollId) {
      const target = entries.get(background.get(action.pollId) ?? '');
      if (target && !result.background && (result.exitCode !== undefined || result.failed)) {
        target.step.state = result.failed ? 'failed' : 'done';
        target.step.exitCode = result.exitCode;
        target.step.output = result.output ?? target.step.output;
        target.step.durationMs = Math.max(at - target.step.at, 0);
        target.failureCount = commandResult(raw, target.step.title.startsWith('跑测试 ')).failureCount ?? target.failureCount;
        background.delete(action.pollId);
      }
    }
  }

  function setTokens(raw: unknown, context?: { used: unknown; window: unknown }) {
    const counters = obj(raw);
    const input = num(counters.input_tokens ?? counters.inputTokens ?? counters.input);
    const output = num(counters.output_tokens ?? counters.outputTokens ?? counters.output);
    const used = num(context?.used);
    const window = num(context?.window);
    const contextPct = used !== undefined && window && window > 0 ? Math.min(100, Math.round(used / window * 100)) : undefined;
    if (input !== undefined || output !== undefined || contextPct !== undefined) tokens = { input: input ?? tokens?.input, output: output ?? tokens?.output, contextPct: contextPct ?? tokens?.contextPct };
  }

  function error(id: string, at: number, raw: unknown) {
    const text = display(raw, 400);
    entries.set(id, { step: { id, kind: 'error', title: text ? `出错：${cut(text, 120)}` : '记录到执行错误', text, at, turnId, state: 'failed' } });
  }

  function result(): Activity {
    const stats = newStats();
    const files = new Map<string, FileChange>();
    let current: Step | undefined;
    let waiting: Waiting | undefined;
    const steps: Step[] = [];
    for (const { step, action, failureCount } of [...entries.values()].sort((left, right) => left.step.at - right.step.at)) {
      if (step.durationMs !== undefined && (!Number.isFinite(step.durationMs) || step.durationMs < 1)) delete step.durationMs;
      if (step.command || step.kind === 'command') {
        step.detail = [step.exitCode ? `退出码 ${step.exitCode}` : undefined, failureCount ? `${failureCount} 个测试失败` : undefined, step.detail].filter(Boolean).join(' · ') || undefined;
      }
      if (step.turnId === turnId) {
        if (step.state === 'running') {
          if (step.kind === 'approval' && action?.waiting) waiting = action.waiting;
          else if (step.kind !== 'wait') current = step;
        }
        if ((step.command || step.kind === 'command') && step.kind !== 'wait') {
          stats.commands++;
          if (step.state === 'failed') stats.commandsFailed++;
        }
        if (action && step.kind !== 'wait' && step.kind !== 'plan') stats.toolCalls++;
        if (step.kind === 'search') stats.searches++;
        if (step.kind === 'agent' && action?.operation === 'spawn') stats.subagents++;
        if (step.kind === 'edit' && step.state === 'done') for (const change of action?.changes ?? []) {
          const prior = files.get(change.path);
          files.set(change.path, prior?.op === 'add' && change.op === 'modify' ? prior : change);
        }
      }
      const previous = steps.at(-1);
      if (step.kind === 'wait' && previous?.kind === 'wait' && step.turnId === previous.turnId && previous.title.replace(/ · ×.*$/, '') === step.title) {
        previous.count = (previous.count ?? 1) + 1;
        previous.durationMs = previous.durationMs && step.durationMs ? previous.durationMs + step.durationMs : undefined;
        previous.state = step.state === 'running' ? 'running' : previous.state === 'failed' || step.state === 'failed' ? 'failed' : step.state;
        previous.title = `${step.title} · ×${previous.count}${previous.durationMs === undefined ? '' : ` · 共 ${durationLabel(previous.durationMs)}`}`;
        previous.output = step.output ?? previous.output;
        previous.detail = step.detail ?? previous.detail;
      } else steps.push({ ...step });
    }
    stats.filesChanged = files.size;
    const newest = steps.reverse();
    const timeline = newest.filter(step => step.text !== '' || !chat.get(step.id)?.images?.length);
    return { depth: !entries.size ? 'session-only' : depth, truncated, steps: timeline, conversation: recentConversation(newest, chat, userLimit), goal, plan, lastMessage, turn, outcome, failure, current, waiting, stats, files: files.size ? [...files.values()].slice(0, 20) : undefined, tokens, modelUsage };
  }

  return { entries, message, start, end, call, finish, updatePlan, setTokens, setModelUsage, result, error, get turnId() { return turnId; }, get turnSeen() { return turnSeen; }, get outcome() { return outcome; } };
}

function jsonLines(raw: string): Wire[] {
  const result: Wire[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    try { result.push(obj(JSON.parse(line))); } catch {}
  }
  return result;
}

const codexEnd: Record<string, 'done' | 'aborted' | 'failed'> = { task_complete: 'done', turn_complete: 'done', turn_completed: 'done', turn_aborted: 'aborted', task_aborted: 'aborted', turn_failed: 'failed', task_failed: 'failed' };
const codexLegacy: Record<string, string> = { exec_command: 'exec_command', patch_apply: 'apply_patch', mcp_tool_call: 'mcp', web_search: 'web_search' };

export function parseCodex(raw: string, truncated = false, userLimit: number | null = CONVERSATION_USER_LIMIT): Activity {
  const board = activity('full', truncated, userLimit);
  const inputEvidence: NonNullable<Activity['messageEvidence']> = [];
  const asyncQuestions = new Map<string, { prompt: AsyncPrompt; accepted: boolean }>();
  function userMessage(id: string, at: number, text: string, images: (string | null)[] = [], clientId?: string, nativeId = clientId, files?: ConversationFile[]) {
    const replies = readAsyncReplies(text);
    for (const reply of replies) {
      const record = asyncQuestions.get(reply.callId);
      if (!record?.prompt.questions.some(question => question.id === reply.id)) continue;
      record.prompt.questions = record.prompt.questions.filter(question => question.id !== reply.id);
      if (record.prompt.questions.length) continue;
      asyncQuestions.delete(reply.callId);
      board.finish(`call:${reply.callId}`, at, {}, { ordered: true });
    }
    const shown = replies.length ? asyncReplyText(replies) : text;
    const messageId = board.message(id, 'user', at, shown, images, { nativeId, files });
    if (board.turnId && messageId) inputEvidence.push({ digest: messageDigest(text, images.filter((image): image is string => !!image?.startsWith('data:'))), at, turnId: board.turnId, messageId, clientId });
  }
  const calls = new Map<string, { id: string; names: string[]; children: string[]; native: Set<string>; orderedResults: boolean; standalonePatch: boolean }>();
  const nativeIds = new Map<string, string>();
  let textTurn: string | undefined;
  let turnTokens = { input_tokens: 0, output_tokens: 0 };
  let cwd: string | undefined;
  let window: number | undefined;
  let rollbacks = false;
  const rows = jsonLines(raw);
  const hasUsageRecords = rows.some(row => row.type === 'token_usage_record');
  const markers = rows.some(row => row.type === 'event_msg' && (['task_started', 'turn_started'].includes(row.payload?.type) || Object.hasOwn(codexEnd, row.payload?.type)));
  for (const row of rows) {
    const payload = obj(row.payload);
    const kind = String(payload.type ?? '');
    const at = time(row.timestamp);
    if (at === undefined) continue;
    const wireId = String(row.ordinal ?? row.timestamp);
    const originalId = display(payload.call_id ?? payload.id, 180) ?? wireId;
    if (row.type === 'session_meta' || row.type === 'turn_context') {
      cwd = display(payload.cwd, 900) ?? cwd;
      if (row.type === 'turn_context' && typeof payload.model === 'string') board.setModelUsage(payload.model, payload.effort);
      continue;
    }
    if (row.type === 'token_usage_record') {
      if (payload.turn_id && board.turnId && payload.turn_id !== board.turnId) continue;
      board.setTokens(payload.turn_token_usage ?? payload.usage, { used: payload.usage?.input_tokens, window });
      continue;
    }
    if (row.type === 'event_msg') {
      const turnId = display(payload.turn_id, 180);
      if (kind === 'task_started' || kind === 'turn_started') {
        textTurn = turnId ?? wireId;
        turnTokens = { input_tokens: 0, output_tokens: 0 };
        window = num(payload.model_context_window) ?? window;
        board.start(textTurn, time(payload.started_at) ?? at, num(payload.turn_index));
        continue;
      }
      if (turnId && board.turnId && turnId !== board.turnId) continue;
      if (Object.hasOwn(codexEnd, kind)) {
        board.message(`message:${wireId}:final`, 'message', at, content(payload.last_agent_message), [], { phase: codexEnd[kind] === 'done' ? 'final' : undefined });
        board.end(time(payload.completed_at) ?? at, codexEnd[kind], kind.includes('fail') ? display(payload.error?.message ?? payload.message ?? payload.reason, 150) : undefined, turnId, time(payload.started_at), duration(payload.duration_ms));
        continue;
      }
      if (kind === 'thread_rolled_back') { rollbacks = true; board.setModelUsage(); continue; }
      if (kind === 'token_count') {
        const info = obj(payload.info);
        const usage = obj(info.last_token_usage);
        window = num(info.model_context_window) ?? window;
        if (num(usage.input_tokens) !== undefined) {
          turnTokens.input_tokens += usage.input_tokens;
          turnTokens.output_tokens += num(usage.output_tokens) ?? 0;
          if (!hasUsageRecords) board.setTokens(turnTokens, { used: usage.input_tokens, window });
          else board.setTokens({}, { used: usage.input_tokens, window });
        }
        continue;
      }
      if (kind === 'user_message' || kind === 'agent_message') {
        if (kind === 'user_message') {
          const images = [...arr(payload.images), ...arr(payload.local_images ?? payload.localImages)].map(historyImage);
          userMessage(`message:${wireId}`, at, content(payload.message), images);
        }
        else board.message(`message:${wireId}`, 'message', at, content(payload.message), [], { phase: assistantPhase(payload.phase) });
        continue;
      }
      if (kind === 'plan_update') { board.updatePlan(`plan:${wireId}`, at, payload.plan, payload.explanation); continue; }
      if (kind === 'error' && payload.will_retry !== true) { board.error(`error:${wireId}`, at, payload.message ?? payload.error); continue; }
      if (/^(?:exec_approval_request|apply_patch_approval_request|request_user_input|approval_request|approval_response|approval_decision)$/.test(kind)) {
        const action = describeTool(kind === 'request_user_input' ? kind : 'permission_request', { ...payload, command: commandText(payload.command) });
        const id = `approval:${payload.approval_id ?? payload.request_id ?? originalId}`;
        if (/response|decision/.test(kind)) board.finish(id, at, { status: payload.decision }, { ordered: true });
        else if (!board.entries.has(`call:${originalId}`)) board.call(id, at, action);
        continue;
      }
      const item = obj(payload.item);
      const modern = kind === 'item_started' || kind === 'item_completed';
      const legacy = /^(.*)_(begin|end)$/.exec(kind);
      if (modern || (legacy && codexLegacy[legacy[1]])) {
        const source = modern ? item : payload;
        const label = modern ? String(item.type) : legacy![1];
        const started = kind === 'item_started' || legacy?.[2] === 'begin';
        const end = clockMs(payload.completed_at_ms) ?? at;
        const begin = clockMs(payload.started_at_ms) ?? num(source.started_at_ms) ?? at;
        const nativeId = String(source.id ?? source.call_id ?? wireId);
        if (label === 'UserMessage' || label === 'AgentMessage') {
          if (!started && label === 'UserMessage') {
            const clientId = display(source.client_id, 100);
            userMessage(`message:${nativeId}`, at, content(source.content), imageBlocks(source.content), clientId, clientId ?? nativeId, fileBlocks(source.content));
          }
          if (!started && label === 'AgentMessage' && !/analysis|reasoning/.test(String(source.phase))) {
            board.message(`message:${nativeId}`, 'message', at, content(source.content), imageBlocks(source.content), { phase: assistantPhase(source.phase) });
          }
          continue;
        }
        if (label === 'Reasoning') continue;
        let action: Action;
        if (/CommandExecution|^exec_command$/.test(label) && commandText(source.command ?? source.cmd)) action = describeCommand(commandText(source.command ?? source.cmd)!, display(source.cwd, 900) ?? cwd);
        else if (/FileChange|patch_apply/.test(label)) action = editAction(source.changes ?? source.patch);
        else if (/McpToolCall|^mcp_tool_call$/.test(label)) action = describeTool(source.tool ?? source.invocation?.tool ?? 'MCP', source.arguments ?? source.invocation?.arguments);
        else if (/WebSearch|web_search/.test(label) || (label === 'Extension' && source.kind === 'web.search')) action = describeTool('search_web', { query: source.query ?? source.action?.query });
        else if (/CollabAgentToolCall|CollabToolCall/.test(label)) action = describeTool(source.tool ?? 'spawn_agent', { prompt: source.prompt, targets: source.receiver_thread_ids });
        else if (label === 'SubAgentActivity') {
          const target = display(source.agent_path ?? source.agentPath ?? source.agent_thread_id ?? source.agentThreadId, 80) ?? '子任务';
          const operation = String(source.kind ?? '').toLowerCase();
          const verb = operation === 'completed' ? '子 Agent 完成' : operation === 'interacted' ? '与子 Agent 交互' : operation === 'spawned' || operation === 'started' ? '启动子 Agent' : '子 Agent 状态更新';
          action = { kind: 'agent', title: `${verb}：${target}`, operation: verb === '启动子 Agent' ? 'spawn' : operation };
        }
        else continue;
        const possible = [...calls.values()].reverse().filter(call => call.children.length || board.entries.has(call.id));
        let id = nativeIds.get(nativeId) ?? (source.call_id ? calls.get(source.call_id)?.id : undefined);
        if (!id) {
          for (const call of possible.slice(0, 24)) {
            const match = (call.children.length ? call.children : [call.id]).find(candidate => {
              const entry = board.entries.get(candidate);
              if (!entry || call.native.has(candidate) || (entry.step.turnId !== board.turnId) || Math.abs(begin - entry.step.at) > 120_000) return false;
              if (action.command) return action.command === entry.step.command;
              if (action.kind === 'edit') return entry.step.kind === 'edit' && (!action.paths || !entry.step.paths || action.paths.some(path => entry.step.paths?.some(other => matchingChangePath(path, other))));
              return action.kind === entry.step.kind && (action.title === entry.step.title || call.names.includes(String(source.tool ?? source.invocation?.tool ?? label)));
            });
            if (match) { id = match; call.native.add(match); break; }
          }
        }
        id ??= `native:${nativeId}`;
        nativeIds.set(nativeId, id);
        board.call(id, begin, action);
        if (!started) {
          const result = obj(source.result);
          board.finish(id, end, { ...result, ...source, isError: result.isError, output: source.aggregated_output ?? source.output ?? (source.stderr || source.stdout ? [source.stdout, source.stderr].filter(Boolean).join('\n') : source.formatted_output ?? result.content) }, { durationMs: duration(source.duration) ?? (begin <= end && begin !== at ? end - begin : undefined) });
        }
        continue;
      }
      continue;
    }
    if (row.type !== 'response_item') continue;
    if (kind === 'image_generation_call' && !/analysis|reasoning/.test(String(payload.phase))) {
      const image = generatedImage(payload.result);
      if (image) board.message('image:'+originalId, 'message', at, '', [image], {nativeId:originalId});
      continue;
    }
    if (kind === 'message' && (payload.role === 'user' || payload.role === 'assistant') && !/analysis|reasoning/.test(String(payload.phase))) {
      const isUser = payload.role === 'user';
      const metadata = arr(payload.internal_chat_message_metadata_passthrough?.content_item_metadata);
      const blocks = isUser && Array.isArray(payload.content) && payload.content.length === metadata.length
        ? payload.content.filter((_: unknown, index: number) => !metadata[index]?.provenance?.type || metadata[index].provenance.type === 'user')
        : payload.content;
      const text = content(blocks);
      const images = imageBlocks(blocks);
      if (isUser && !markers && (stripContext(text) || images.length)) board.start(`inferred:${originalId}`, at, undefined, false);
      if (isUser) userMessage(`message:${originalId}`, at, text, images, undefined, undefined, fileBlocks(blocks));
      else board.message(`message:${originalId}`, 'message', at, text, images, { phase: assistantPhase(payload.phase) });
      if (!markers && payload.phase === 'final_answer') board.end(at, 'done');
      continue;
    }
    if (kind === 'function_call' || kind === 'custom_tool_call' || kind === 'web_search_call') {
      const name = String(payload.name ?? (kind === 'web_search_call' ? 'search_web' : 'tool'));
      const value = payload.arguments ?? payload.input ?? payload.action;
      const args = argsOf(value);
      if (/update_plan/.test(name)) { board.updatePlan(`plan:${originalId}`, at, args.plan, args.explanation); continue; }
      const id = `call:${originalId}`;
      if (name === 'request_user_input_async') {
        const prompt = readAsyncPrompt(originalId, board.turnId, args.questions);
        if (prompt) asyncQuestions.set(originalId, { prompt, accepted: false });
      }
      const script = name === 'exec' ? (typeof payload.input === 'string' ? payload.input : args.code ?? args.input) : undefined;
      const children: string[] = [];
      const standalonePatch = typeof script === 'string' ? standaloneScriptPatch(script) : undefined;
      const actions = standalonePatch ? [standalonePatch] : typeof script === 'string' ? scriptActions(script) : [];
      if (actions.length) for (const [index, action] of actions.entries()) {
        const child = `${id}:${index}`;
        children.push(child);
        board.call(child, at, action);
      } else board.call(id, at, describeTool(name, { ...args, ...(typeof script === 'string' ? { code: script } : {}), ...(name === 'apply_patch' && typeof value === 'string' && !Object.keys(args).length ? { patch: value } : {}), cwd: args.cwd ?? cwd }));
      calls.set(originalId, { id, children, names: [name], native: new Set(), standalonePatch: !!standalonePatch,
        orderedResults: typeof script === 'string' && /Promise\.allSettled\s*\(\s*\[/.test(script) });
      if (kind === 'web_search_call' && endStatus.test(String(payload.status))) board.finish(id, at, payload);
      continue;
    }
    if (kind === 'function_call_output' || kind === 'custom_tool_call_output') {
      const record = calls.get(originalId);
      const id = record?.id ?? `call:${originalId}`;
      if (record?.names.includes('request_user_input_async')) {
        // This receipt confirms delivery to the client. The answer arrives in a later user message.
        if (argsOf(payload.output).accepted === true) {
          const request = asyncQuestions.get(originalId);
          if (request) request.accepted = true;
          continue;
        }
        asyncQuestions.delete(originalId);
        board.finish(id, at, { isError: true, output: payload.output }, { ordered: true });
        continue;
      }
      if (record?.children.length) {
        const patchReceipt = record.standalonePatch ? content(payload.output) : '';
        const settled = record.orderedResults ? arr(payload.output).map(block => argsOf(block?.text)).filter(block => block.status === 'fulfilled' || block.status === 'rejected') : [];
        for (const [index, child] of record.children.entries()) {
          if (record.native.has(child)) continue;
          const entry = board.entries.get(child);
          if (entry?.step.state !== 'running') continue;
          if (settled.length === record.children.length) {
            const item = settled[index];
            const settledResult = item.status === 'fulfilled' ? typeof item.value === 'string' ? { output: item.value } : obj(item.value) : { isError: true, output: item.reason?.message ?? item.reason };
            board.finish(child, at, settledResult);
          } else if (/^Script completed\b/m.test(patchReceipt)) {
            const reported = argsOf(/^Output:\s*\n([\s\S]*)$/m.exec(patchReceipt)?.[1]);
            board.finish(child, at, { ...reported, output: patchReceipt }, { ordered: true });
          } else entry.step.state = 'pending';
        }
      } else if (board.entries.has(id)) {
        const out = payload.output;
        const result = typeof out === 'string' || Array.isArray(out) ? { output: out } : obj(out);
        board.finish(id, at, result, { ordered: true });
      }
      continue;
    }
  }
  const result = board.result();
  const pendingQuestions = [...asyncQuestions]
    .filter(([callId, request]) => request.accepted && board.entries.get(`call:${callId}`)?.step.state === 'running')
    .map(([, request]) => request.prompt);
  if (pendingQuestions.length) result.asyncQuestions = pendingQuestions;
  result.messageEvidence = inputEvidence.slice(-100);
  if (rollbacks) result.truncated = true;
  return result;
}

export function parseAntigravity(raw: string, truncated = false, userLimit: number | null = CONVERSATION_USER_LIMIT): Activity {
  const board = activity('full', truncated, userLimit);
  const inputEvidence: NonNullable<Activity['messageEvidence']> = [];
  const pending: { id: string; index: number; at: number }[] = [];
  const newest = new Map<number, Wire>();
  let tokens = { input: 0, output: 0 };
  let recognizable = false;
  const rows = jsonLines(raw);
  for (const row of rows) if (num(row.step_index) !== undefined) newest.set(row.step_index, row);
  for (const row of [...newest.values()].sort((left, right) => left.step_index - right.step_index)) {
    const at = time(row.created_at);
    if (at === undefined) continue;
    const index = row.step_index;
    const status = String(row.status ?? '');
    const text = content(row.content);
    if (row.type === 'USER_INPUT') {
      if (board.turnSeen && !board.outcome) board.end(at, 'done');
      pending.length = 0;
      tokens = { input: 0, output: 0 };
      board.start(String(index), at);
      const messageId = board.message(`user:${index}`, 'user', at, text, imageBlocks(row.content));
      // Antigravity wraps the submitted body and appends metadata to USER_INPUT.
      const submittedText = /^<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>(?=\s*(?:<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>|$))/.exec(text)?.[1] ?? text;
      if (messageId && submittedText) inputEvidence.push({ digest: messageDigest(submittedText), at, turnId: String(index), messageId });
    } else if (row.type === 'PLANNER_RESPONSE') {
      pending.length = 0;
      if (typeof row.model === 'string') {
        const variant = antigravityModelVariant(row.model);
        board.setModelUsage(variant?.[1] ?? row.model, variant?.[2]);
      }
      const calls = arr(row.tool_calls);
      if (calls.length) recognizable = true;
      board.message(`message:${index}`, 'message', at, text, imageBlocks(row.content));
      if (num(row.input_tokens) !== undefined || num(row.output_tokens) !== undefined) {
        tokens.input += num(row.input_tokens) ?? 0;
        tokens.output += num(row.output_tokens) ?? 0;
        board.setTokens(tokens);
      }
      for (const [offset, call] of calls.entries()) {
        if (typeof call?.name !== 'string') continue;
        const name: string = call.name;
        const args = argsOf(call.args);
        const id = `call:${index}:${offset}`;
        const action = describeTool(name, args);
        if (action.kind === 'plan') board.updatePlan(id, at, args.steps ?? args.plan);
        else board.call(id, at, action);
        pending.push({ id, index: index + offset + 1, at });
      }
      if (abortedStatus.test(status)) board.end(at, 'aborted');
      else if (status === 'ERROR') board.end(at, 'failed', sentence(text));
      else if (!calls.length && status === 'DONE') board.end(at, 'done');
    } else if (row.type === 'GENERIC' || /TOOL|COMMAND/i.test(String(row.type))) {
      const item = pending.find(call => call.index === index);
      if (!item) continue;
      const begin = time(text.match(/^Created At: (.+)$/im)?.[1]) ?? item.at;
      const end = time(text.match(/^Completed At: (.+)$/im)?.[1]);
      const body = text.replace(/^(?:(?:Created|Completed) At: [^\n]+\n)+/i, '');
      const entry = board.entries.get(item.id);
      if (/WAITING|APPROVAL/.test(status) && entry && !entry.action?.waiting) {
        const action = describeTool('permission_request', { reason: entry.step.title });
        board.call(`approval:${item.id}`, begin, action);
      }
      if (endStatus.test(status) || end !== undefined) {
        board.finish(item.id, end ?? at, { status, output: body, exit_code: row.exit_code }, { durationMs: end !== undefined && end >= begin ? end - begin : undefined });
        board.finish(`approval:${item.id}`, end ?? at, { status }, { ordered: true });
      }
    } else if (row.type === 'ERROR_MESSAGE') {
      board.error(`error:${index}`, at, text);
      board.end(at, 'failed', sentence(text));
    }
  }
  const result = board.result();
  result.messageEvidence = inputEvidence.slice(-100);
  if (!recognizable && result.depth === 'full') result.depth = 'partial';
  return result;
}

export function parseClaude(raw: string, truncated = false, userLimit: number | null = CONVERSATION_USER_LIMIT): Activity {
  const board = activity('full', truncated, userLimit);
  const rows = jsonLines(raw);
  let lastAssistant: { at: number; terminal: boolean } | undefined;
  let tokens = { input: 0, output: 0 };
  const usageSeen = new Set<string>();
  for (const row of rows) {
    if (row.isSidechain === true) continue;
    const at = time(row.timestamp);
    if (at === undefined) continue;
    const id = String(row.uuid ?? row.message?.id ?? row.timestamp);
    const message = obj(row.message);
    const blocks = arr(message.content);
    if (row.type === 'user' && message.role === 'user') {
      for (const block of blocks) if (block?.type === 'tool_result') {
        const callId = `call:${block.tool_use_id}`;
        board.finish(callId, at, { output: block.content, isError: block.is_error, ...obj(row.toolUseResult) }, { ordered: true });
      }
      if (!blocks.some(block => block?.type === 'tool_result')) {
        const text = stripContext(content(message.content));
        const images = imageBlocks(blocks);
        if ((!text && !images.length) || row.isMeta) continue;
        if (/^\[Request interrupted by user/i.test(text)) { board.end(at, 'aborted'); lastAssistant = undefined; continue; }
        if (board.turnSeen && !board.outcome && lastAssistant?.terminal) board.end(lastAssistant.at, 'done');
        board.start(id, at);
        board.message(`user:${id}`, 'user', at, text, images);
        lastAssistant = undefined;
        tokens = { input: 0, output: 0 };
      }
    } else if (row.type === 'assistant' && message.role === 'assistant') {
      if (typeof message.model === 'string' && message.model !== '<synthetic>' && row.isApiErrorMessage !== true) board.setModelUsage(message.model);
      const text = content(message.content);
      const images = imageBlocks(blocks);
      board.message(`message:${id}`, 'message', at, text, images);
      const calls = blocks.filter(block => block?.type === 'tool_use');
      for (const call of calls) {
        const name = String(call.name ?? 'tool');
        const args = argsOf(call.input);
        const action = describeTool(name, { ...args, cwd: row.cwd });
        if (action.kind === 'plan') board.updatePlan(`plan:${call.id}`, at, args.todos ?? args.plan);
        else board.call(`call:${call.id}`, at, action);
      }
      if (message.usage && !usageSeen.has(String(message.id ?? id))) {
        usageSeen.add(String(message.id ?? id));
        const usage = obj(message.usage);
        tokens.input += (num(usage.input_tokens) ?? 0) + (num(usage.cache_read_input_tokens) ?? 0) + (num(usage.cache_creation_input_tokens) ?? 0);
        tokens.output += num(usage.output_tokens) ?? 0;
        board.setTokens(tokens);
      }
      lastAssistant = { at, terminal: !calls.length && (!!text || images.length > 0) && (message.stop_reason === 'end_turn' || message.stop_reason === 'stop_sequence' || message.stop_reason == null) };
    } else if (row.type === 'system' && row.subtype === 'turn_duration') board.end(at, 'done', undefined, undefined, undefined, duration(row.durationMs));
    else if (row.type === 'system' && row.subtype === 'api_error') board.error(`error:${id}`, at, row.error?.message ?? row.error);
  }
  if (lastAssistant?.terminal && !board.outcome) board.end(lastAssistant.at, 'done');
  return board.result();
}

export function parseDsh(raw: string, truncated = false, userLimit: number | null = CONVERSATION_USER_LIMIT): Activity {
  const board = activity('partial', truncated, userLimit);
  let tokens = { input: 0, output: 0 };
  for (const row of jsonLines(raw)) {
    const data = obj(row.data);
    const at = time(row.time ?? row.createdAt);
    if (at === undefined) continue;
    const id = String(row.seq ?? row.time);
    switch (row.type) {
      case 'turn/start':
        tokens = { input: 0, output: 0 };
        board.start(String(data.turn ?? id), at, num(data.turn));
        break;
      case 'turn/end': {
        const reason = String(data.reason?.kind ?? data.reason ?? '');
        board.end(at, abortedStatus.test(reason) ? 'aborted' : /error|fail/.test(reason) ? 'failed' : 'done', display(data.reason?.message, 150), data.turn === undefined ? undefined : String(data.turn));
        break;
      }
      case 'user/message': board.message(`user:${id}`, 'user', at, content(data.message?.content ?? data.content)); break;
      case 'assistant/message':
        board.message(`message:${id}`, 'message', at, content(data.message?.content ?? data.content));
        if (data.usage) {
          tokens.input += num(data.usage.inputTokens) ?? 0;
          tokens.output += num(data.usage.outputTokens) ?? 0;
          board.setTokens(tokens);
        }
        break;
      case 'tool/call': {
        const name = String(data.name ?? 'tool');
        const args = argsOf(data.arguments);
        const callId = `call:${data.callId ?? id}`;
        if (name === 'run_code' && typeof (args.code ?? args.script) === 'string') {
          const actions = scriptActions(args.code ?? args.script);
          const action = actions.length === 1 ? actions[0] : describeTool(name, args);
          board.call(callId, at, action);
        } else if (name === 'exit_plan_mode') board.call(callId, at, describeTool('permission_request', { reason: sentence(args.plan, 110) ?? '审批实施计划' }));
        else {
          const action = describeTool(name, args);
          if (action.kind === 'plan') board.updatePlan(callId, at, args.plan ?? args.todos ?? args.steps);
          else board.call(callId, at, action);
        }
        break;
      }
      case 'tool/result': {
        const result = obj(data.message);
        board.finish(`call:${result.toolCallId ?? data.callId ?? result.source?.callId}`, at, { ...data, ...result, output: result.content ?? data.output }, { ordered: true });
        break;
      }
      case 'approval/asked': {
        const pendingCall = board.entries.get(`call:${data.callId}`)?.step;
        board.call(`approval:${data.id}`, at, describeTool('permission_request', { command: commandText(data.command ?? data.args?.command), reason: data.description ?? data.summary ?? data.title ?? data.reason ?? pendingCall?.title ?? data.toolName ?? data.tool }));
        break;
      }
      case 'approval/decided':
        board.finish(`approval:${data.id}`, at, { status: data.outcome?.kind ?? data.outcome ?? data.decision }, { ordered: true });
        break;
    }
  }
  return board.result();
}

export function parseGeminiCli(raw: string, truncated = false, userLimit: number | null = CONVERSATION_USER_LIMIT): Activity {
  const board = activity('partial', truncated, userLimit);
  const messages = replayGeminiMessages(jsonLines(raw), truncated);
  let lastTerminal: number | undefined;
  let tokens = { input: 0, output: 0 };
  for (const [id, row] of messages) {
    const at = time(row.timestamp);
    if (at === undefined) continue;
    const text = content(row.content);
    if (row.type === 'user') {
      if (lastTerminal !== undefined && !board.outcome) board.end(lastTerminal, 'done');
      lastTerminal = undefined;
      tokens = { input: 0, output: 0 };
      board.start(id, at);
      board.message(`user:${id}`, 'user', at, text, imageBlocks(row.content));
    } else if (row.type === 'gemini') {
      if (typeof row.model === 'string') board.setModelUsage(row.model);
      const images = imageBlocks(row.content);
      board.message(`message:${id}`, 'message', at, text, images);
      const calls = arr(row.toolCalls);
      lastTerminal = !calls.length && (text || images.length) ? at : undefined;
      if (row.tokens) {
        tokens.input += num(row.tokens.input) ?? 0;
        tokens.output += (num(row.tokens.output) ?? 0) + (num(row.tokens.thoughts) ?? 0);
        board.setTokens(tokens);
      }
      for (const [index, call] of calls.entries()) {
        const callId = `call:${call.id ?? `${id}:${index}`}`;
        const action = describeTool(String(call.name ?? call.displayName ?? 'tool'), call.args);
        if (action.kind === 'plan') board.updatePlan(callId, at, argsOf(call.args).todos ?? argsOf(call.args).plan);
        else board.call(callId, time(call.startTime) ?? at, action);
        if (endStatus.test(String(call.status ?? '')) || call.result) {
          const result = arr(call.result).map(item => item?.functionResponse?.response?.output ?? item?.functionResponse?.response?.error ?? content(item)).filter(Boolean).join('\n');
          board.finish(callId, time(call.timestamp) ?? at, { status: call.status, output: result || content(call.resultDisplay ?? call.result), ...obj(call.result) }, { durationMs: duration(call.durationMs) });
        }
      }
    } else if (row.type === 'error') board.error(`error:${id}`, at, text);
  }
  if (lastTerminal !== undefined && !board.outcome) board.end(lastTerminal, 'done');
  return board.result();
}

const labels: Record<TaskStatus, string> = { working: '工作中', 'needs-you': '等待你处理', idle: '空闲', finished: '已结束', failed: '失败', unknown: '状态未知' };
export function rulesHeadline(status: TaskStatus, activity?: Activity, waiting?: Waiting, title?: string): string {
  const headline = (text: string) => summaryText(text, 40) ?? labels[status];
  if (status === 'needs-you') {
    const verb = waiting?.reason === 'permission' ? '等你批准' : waiting?.reason === 'question' ? '等你回答' : '等你处理';
    return headline(waiting?.text ? `${verb}：${waiting.text.replace(/^(?:等你批准|等你回答|等你处理)：\s*/, '')}` : verb);
  }
  if (!activity || activity.depth === 'session-only') return `${labels[status]}（该工具暂无执行细节）`;
  if (activity.current && status === 'working') {
    const current = activity.current;
    if (current.title === '类型检查 tsc') return '正在用 tsc 检查类型';
    if (current.kind === 'edit' && (current.paths?.length ?? 0) > 1) return headline(`正在修改 ${current.paths!.length} 个文件：${current.paths![0].split('/').at(-1)} 等`);
    return headline(`正在${current.title}`);
  }
  const active = activity.plan?.findIndex(step => step.status === 'active') ?? -1;
  if (active >= 0 && !activity.outcome && status === 'working') return headline(`第 ${active + 1}/${activity.plan!.length} 步 · ${activity.plan![active].text}`);
  const since = activity.turn?.startedAt ?? 0;
  const latestAction = activity.steps.find(step => step.at >= since && actionKinds.has(step.kind) && (step.state === 'done' || step.state === 'failed'));
  const message = activity.lastMessage && activity.lastMessage.at >= since ? summarySentence(activity.lastMessage.text) : undefined;
  if (status !== 'working') {
    if (activity.outcome === 'aborted') return '最近一轮已中断';
    if (activity.outcome === 'failed' || status === 'failed') return headline(`失败：${activity.failure ?? activity.steps.find(step => step.at >= since && step.state === 'failed' && step.kind !== 'turn')?.title ?? message ?? '本轮未完成'}`);
    if (activity.outcome === 'done') return headline(`${status === 'unknown' ? '最近一轮完成' : '已完成'}：${message ?? latestAction?.title ?? '本轮处理'}`);
  }
  if (status === 'working' && message && (!latestAction || /^运行脚本：\w+ (?:内联脚本|脚本)$/.test(latestAction.title))) {
    return headline(`最新说明：${message}`);
  }
  const last = latestAction?.title ?? message ?? summarySentence(activity.goal) ?? summaryText(title, 35);
  return headline((status === 'working' ? '最近：' : `${labels[status]} · 上次：`) + (last ?? '未记录具体操作'));
}
