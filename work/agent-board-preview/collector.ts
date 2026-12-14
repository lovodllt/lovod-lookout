import { parentPort } from 'node:worker_threads';
import { homedir } from 'node:os';
import { relative, resolve } from 'node:path';
import { createAntigravityAppAdapter } from '../agent-lookout/src/collector/adapters/antigravity/app/index.ts';
import { ANTIGRAVITY_HOME_ENV, DEFAULT_HOME as ANTIGRAVITY_CLI_HOME, createAntigravityAdapter } from '../agent-lookout/src/collector/adapters/antigravity/cli/index.ts';
import { createClaudeCodeAdapter } from '../agent-lookout/src/collector/adapters/claude-code/index.ts';
import { CODEX_HOME_ENV, CODEX_OWN_HOME_ENV, createCodexAdapter } from '../agent-lookout/src/collector/adapters/codex/index.ts';
import { WRITER_LOCK_DIR } from '../agent-lookout/src/collector/adapters/codex/writerLocks.ts';
import { createDeepseekHarnessAdapter } from '../agent-lookout/src/collector/adapters/deepseek-harness/index.ts';
import { createGeminiCliAdapter } from '../agent-lookout/src/collector/adapters/gemini-cli/index.ts';
import { createEventStore } from '../agent-lookout/src/collector/eventStore.ts';
import { createHistoryStore } from '../agent-lookout/src/collector/historyStore.ts';
import { createPoller } from '../agent-lookout/src/collector/poller.ts';
import type { Session } from '../agent-lookout/src/core/sessions/session.ts';
import { rulesHeadline } from './activities.ts';
import { CONVERSATION_PAGE_USERS, conversationPage } from './conversationHistory.ts';
import { markdownImagePaths, resolveMarkdownImage } from './conversationImages.ts';
import { settleLinuxSessionLocks } from './linuxSessionLocks.ts';
import { createLogReader } from './logs.ts';
import type { MessageEvents } from './sessionMessages.ts';
import { isTurnEnd, resolveTaskStatus, timelineForStatus } from './sessionStatus.ts';
import { detailSessionIds, HISTORY_AVAILABLE_MS, sessionShowsToolInUse, sessionUpdatedAt, visibleSession } from './sessionVisibility.ts';
import { createSummarizer, readSummarizerConfig } from './summarizer.ts';
import { rulesStage } from './taskStage.ts';
import { display } from './traceFields.ts';
import { detectedTools } from './tools.ts';
import { DEFAULT_TIMELINE_BYTES, limitTimeline } from './timelineBudget.ts';
import { newStats, type Activity, type BoardSession, type Snapshot, type Task, type ToolId, type TaskStatus, type Waiting } from './types.ts';

const env = { ...process.env, AGENT_LOOKOUT_CLAUDE_FEED: 'off', AGENT_LOOKOUT_WAITING_TEXT: 'off', AGENT_LOOKOUT_LAST_MESSAGE: 'off', AGENT_LOOKOUT_ANSWER: 'off', AGENT_LOOKOUT_STOP: 'off' };
const logs = createLogReader(env);
const lockDirectories = {
  codex: resolve(env[CODEX_HOME_ENV]?.trim() || env[CODEX_OWN_HOME_ENV]?.trim() || resolve(homedir(), '.codex'), WRITER_LOCK_DIR),
  antigravity: resolve(env[ANTIGRAVITY_HOME_ENV]?.trim() || resolve(homedir(), ...ANTIGRAVITY_CLI_HOME), 'presence'),
};
const claude = createClaudeCodeAdapter({ env });
let summarizer = createSummarizer(await readSummarizerConfig());
const poller = createPoller({ adapters: [
  createCodexAdapter({ env, io: logs.io }), createGeminiCliAdapter({ env, io: logs.io }), createAntigravityAppAdapter({ env }),
  createAntigravityAdapter({ env }), claude, createDeepseekHarnessAdapter({ env, io: logs.io }),
], events: createEventStore(80), history: createHistoryStore(30), intervalMs: 2400 });
const provider: Record<string, ToolId> = { codex: 'codex', 'claude-code': 'claude', 'gemini-cli': 'gemini', 'antigravity-cli': 'gemini', 'antigravity-app': 'gemini', 'deepseek-harness': 'dsh' };
const names = { codex: 'GPT', claude: 'Claude', gemini: 'Gemini', dsh: 'DSH' } as const;
const sourceSurface: Record<string, string> = { 'gemini-cli': 'Gemini CLI', 'antigravity-cli': 'Antigravity CLI', 'antigravity-app': 'Antigravity 桌面端' };
const surface: Record<string, string> = { desktop: '桌面端', terminal: 'CLI', vscode: 'IDE 扩展', cloud: '云端', browser: '浏览器' };
const generatedWorkspaces = resolve(homedir(), 'Documents/Codex');
const statuses: TaskStatus[] = ['needs-you', 'working', 'failed', 'idle', 'unknown', 'finished'];
let sessions = new Map<string, Session>();
type RoundDetails = Pick<Activity, 'depth' | 'stats' | 'files' | 'tokens' | 'turn' | 'outcome' | 'lastMessage' | 'steps'>;
const rememberedRounds = new Map<string, { lastWriteAt: number | null; details: RoundDetails }>();
let loggedFailure = '';

function messageEvents(parsed: Activity): MessageEvents {
  return {
    inputs: parsed.messageEvidence ?? [],
    turns: parsed.steps.flatMap(step => step.turnId && isTurnEnd(step)
      ? [{ turnId: step.turnId, outcome: step.state === 'done' ? 'completed' : 'interrupted' }]
      : []),
  };
}

function rememberRound(session: Session, activity: Activity) {
  const { depth, stats, files, tokens, turn, outcome, lastMessage, steps } = activity;
  if (depth === 'session-only') return;
  const lastWriteAt = session.lastWriteAt ?? session.startedAt;
  const previous = rememberedRounds.get(session.id);
  if (!previous || (lastWriteAt ?? 0) >= (previous.lastWriteAt ?? 0)) {
    const end = outcome && steps.find(isTurnEnd);
    rememberedRounds.set(session.id, { lastWriteAt, details: { depth, stats, files, tokens, turn, outcome, lastMessage, steps: end ? [end] : [] } });
  }
}

function asTask(session: BoardSession, parsed?: Activity): Task {
  const remembered = rememberedRounds.get(session.id);
  const details = parsed && parsed.depth !== 'session-only' ? parsed
    : remembered && remembered.lastWriteAt === (session.lastWriteAt ?? session.startedAt) ? remembered.details : undefined;
  const headlineActivity = details && (!parsed || parsed.depth === 'session-only')
    ? { ...details, truncated: false } : parsed;
  const { status, statusSince, statusBasis } = resolveTaskStatus(session, headlineActivity);
  const waitingReason = session.waitingReason === 'permission' || session.waitingReason === 'question' ? session.waitingReason : 'other';
  let waiting: Waiting | undefined;
  if (status === 'needs-you') {
    const sample = parsed?.waiting?.text ?? display(session.waitingText ?? session.waitingDetail, 240)
      ?? parsed?.current?.title;
    waiting = { reason: parsed?.waiting?.reason ?? waitingReason, text: sample };
  }
  const pendingQuestion = parsed?.asyncQuestions?.at(-1);
  const current = status === 'working' ? parsed?.current : undefined;
  const title = display(session.name, 220) ?? '未命名会话';
  const projectless = session.source === 'codex' && session.cwd
    && /^\d{4}-\d{2}-\d{2}[/\\][^/\\]+(?:[/\\]|$)/.test(relative(generatedWorkspaces, session.cwd));
  return {
    id: session.id, sessionId: logs.sessionId(session), attachedTo: session.attachedTo, tool: provider[session.source], title,
    surface: session.source === 'codex' && session.surface === 'vscode' && !session.codexIde
      ? 'Codex 客户端' : sourceSurface[session.source] ?? surface[session.surface] ?? '来源未区分',
    project: projectless ? undefined : session.project || undefined, cwd: session.cwd || undefined, updatedAt: sessionUpdatedAt(session), status,
    statusSince, statusBasis, waiting, goal: parsed?.goal, plan: parsed?.plan, current, lastMessage: parsed?.lastMessage, turn: details?.turn,
    turnOutcome: details?.outcome, questionKey: status !== 'finished' && status !== 'failed' ? pendingQuestion?.id : undefined,
    stats: details?.stats ?? newStats(), files: details?.files, tokens: details?.tokens,
    depth: details?.depth ?? 'session-only', headline: rulesHeadline(status, headlineActivity, waiting, title), headlineSource: 'rules', stage: rulesStage(status, parsed, waiting),
  };
}
async function refresh() {
  try {
    const [{ sessions: observedSessions }, installed] = await Promise.all([poller.pollOnce(), detectedTools()]);
    const discovered = await settleLinuxSessionLocks(await logs.supplement(observedSessions), lockDirectories);
    const now = Date.now();
    const detected = new Set(installed.keys());
    for (const session of discovered) {
      const tool = provider[session.source];
      if (tool && sessionShowsToolInUse(session, now)) detected.add(tool);
    }
    const all = discovered.filter(session => detected.has(provider[session.source]) && visibleSession(session.status, sessionUpdatedAt(session), now, HISTORY_AVAILABLE_MS))
      .sort((left, right) => sessionUpdatedAt(right) - sessionUpdatedAt(left));
    const list = [...all].sort((left, right) => {
      const active = (session: Session) => Number(session.status === 'working' || session.status === 'needs-you');
      return active(right) - active(left) || sessionUpdatedAt(right) - sessionUpdatedAt(left);
    }).slice(0, 60);
    const detailIds = detailSessionIds(list, now, 15);
    const activeSummarizer = summarizer;
    const observed = await Promise.all(list.map(async session => {
      const parsed = detailIds.has(session.id) ? await logs.read(session).catch(() => undefined) : undefined;
      if (parsed) rememberRound(session, parsed);
      return { task: asTask(session, parsed), parsed };
    }));
    const visible = observed.filter(({ task }) => visibleSession(task.status, task.status === 'idle' ? task.statusSince ?? task.updatedAt : task.updatedAt, now, HISTORY_AVAILABLE_MS));
    activeSummarizer.retain(new Set(visible.map(({ task }) => task.id)));
    const decorated = visible.map(({ task, parsed }) => activeSummarizer.decorate(task, parsed));
    decorated.sort((left, right) => statuses.indexOf(left.status) - statuses.indexOf(right.status) || right.updatedAt - left.updatedAt);
    sessions = new Map(list.map(session => [session.id, session]));
    for (const id of rememberedRounds.keys()) if (!sessions.has(id)) rememberedRounds.delete(id);
    const tools: Snapshot['tools'] = (Object.keys(names) as ToolId[]).filter(id => detected.has(id)).map(id => {
      const own = decorated.filter(task => task.tool === id);
      return { id, name: names[id], surfaces: [...new Set([...(installed.get(id) ?? []), ...own.map(task => task.surface).filter(value => value !== '来源未区分')])], counts: Object.fromEntries(statuses.map(status => [status, own.filter(task => task.status === status).length])) as Record<TaskStatus, number> };
    });
    if (activeSummarizer === summarizer) {
      const summary = summarizer.report();
      if (summary.lastFailure) {
        const log = `${new Date(summary.lastFailure.at).toISOString()} ${summary.lastFailure.message}`;
        if (log !== loggedFailure) { console.warn('AI 总结', log); loggedFailure = log; }
      }
      parentPort?.postMessage({ kind: 'snapshot', body: { generatedAt: Date.now(), summarizer: summary, tools, tasks: decorated } satisfies Snapshot });
    }
  } catch (error) { console.error('Collection failed:', error); if (!sessions.size) parentPort?.postMessage({ kind: 'unavailable' }); }
  setTimeout(refresh, 2200);
}
// Keep only recently returned image references, never full chat bodies or image bytes.
const references = new Map<string, { path:string; assistant:boolean; at:number }>();
const imageKey = (id:string, message:string, index:number) => JSON.stringify([id,message,index]);
function rememberImages(id:string, entries:NonNullable<Activity['conversation']>) {
  for (const entry of entries) {
    const paths = markdownImagePaths(entry.text);
    paths.slice(0,100).forEach((path,index) => {
      if (path.length > 4096) return;
      const key = imageKey(id,entry.id,index);
      references.delete(key);
      references.set(key,{ path, assistant:entry.role === 'assistant', at:Date.now() });
    });
  }
  while (references.size > 800) references.delete(references.keys().next().value!);
}

parentPort?.on('message', async ({ kind, config, serial, id, limit, maxBytes, before, message, index, markdown }) => {
  if (kind === 'configure') {
    summarizer.dispose();
    summarizer = createSummarizer(config);
    loggedFailure = '';
    return;
  }
  const send = (status: number, body: unknown) => parentPort?.postMessage({ kind: 'detail', serial, status, body });
  const session = sessions.get(id);
  if (!session) { send(404, { error: 'not-found' }); return; }
  try {
    if (kind === 'chat-image') {
      if (markdown) {
        const cached = references.get(imageKey(id,message,index));
        let ref = cached && Date.now()-cached.at < 120_000 ? cached : undefined;
        if (!ref) {
          const find = (activity: Activity) => activity.conversation?.find(entry => entry.id === message);
          const entry = find(await logs.read(session, CONVERSATION_PAGE_USERS+1)) ?? find(await logs.read(session,null));
          const path = entry && markdownImagePaths(entry.text)[index];
          if (path && entry) ref = { path, assistant:entry.role === 'assistant', at:Date.now() };
        }
        if (!ref) { send(404,undefined); return; }
        const result = await resolveMarkdownImage(ref.path,session.cwd,{
          assistant:ref.assistant, workspaces:[...sessions.values()].map(t=>t.cwd),
        });
        send(result.status,result.data);
        return;
      }
      const latest = await logs.read(session, CONVERSATION_PAGE_USERS + 1);
      const found = latest.conversation?.find(entry => entry.id === message)?.images?.[index];
      const image = found ?? (await logs.read(session, null)).conversation?.find(entry => entry.id === message)?.images?.[index];
      send(image ? 200 : 404, image);
      return;
    }
    if (kind === 'conversation') {
      const parsed = await logs.read(session, before ? null : limit + 1);
      // Opening an older conversation can provide end-of-turn evidence outside the periodic detail window.
      if (!before && session.status === 'unknown' && resolveTaskStatus(session, parsed).status !== 'unknown') {
        rememberRound(session, parsed);
      }
      const page = conversationPage(parsed.conversation ?? [], limit, before, parsed.conversationClipped);
      if (!page) { send(409, { error: '对话记录已变化，请重新打开会话窗口。' }); return; }
      rememberImages(id,page.conversation);
      const end = parsed.steps.find(isTurnEnd);
      const turnUsage = !before && parsed.outcome && end?.turnId && parsed.tokens?.input !== undefined && parsed.tokens.output !== undefined
        ? { turnId: end.turnId, input: parsed.tokens.input, output: parsed.tokens.output } : undefined;
      send(200, {
        turnUsage,
        conversation: page.conversation.map(entry => ({ ...entry, images: entry.images?.map(image => image ? 'present' : null) })),
        previousCursor: page.previousCursor,
        conversationClipped: parsed.conversationClipped === true && !page.previousCursor,
        asyncQuestions: before ? undefined : parsed.asyncQuestions,
        modelUsage: before ? undefined : parsed.modelUsage,
        ...messageEvents(parsed),
      } satisfies MessageEvents & Pick<Activity, 'conversation' | 'conversationClipped' | 'asyncQuestions' | 'modelUsage'> & { previousCursor?: string; turnUsage?: typeof turnUsage });
      return;
    }
    if (kind === 'questions') {
      const parsed = await logs.read(session);
      send(200, parsed.asyncQuestions ?? []);
      return;
    }
    const parsed = await logs.read(session);
    if (kind === 'message-evidence') { send(200, messageEvents(parsed)); return; }
    rememberRound(session, parsed);
    const steps = timelineForStatus(resolveTaskStatus(session, parsed).status, parsed.steps);
    const result = limitTimeline(steps, maxBytes ?? DEFAULT_TIMELINE_BYTES);
    const fileChanges = parsed.depth === 'session-only' ? undefined : {
      files: parsed.files ?? [], total: parsed.stats.filesChanged, turnStartedAt: parsed.turn?.startedAt,
    };
    const roundStats = parsed.depth === 'session-only' ? undefined : {
      depth: parsed.depth, stats: parsed.stats, tokens: parsed.tokens, turn: parsed.turn, updatedAt: sessionUpdatedAt(session),
    };
    send(200, { id, ...result, truncated: parsed.truncated || result.limitedByLength, fileChanges, roundStats });
  } catch { send(500, { error: '时间线读取失败' }); }
});
void refresh();
