import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { actionRefusalFor, refusalFor } from '../agent-lookout/src/collector/handler.ts';
import { createApiSettings, SettingsError } from './apiSettings.ts';
import { lookoutBuild } from './buildInfo.mjs';
import { asyncAnswerId, encodeAsyncAnswer, type AsyncPrompt } from './asyncQuestions.ts';
import { codexThreadId, decideCommand, answerCodexQuestion, codexControls, codexQueue, CodexControlError, switchCodexModel, switchCodexServiceTier } from './codexControls.ts';
import { localCodexAvailable } from './codexRpc.ts';
import { decodeImage, IMAGE_DATA_URL_LIMIT, markdownImagePaths } from './conversationImages.ts';
import { chatImageArchive, chatImageKey, type ChatImageKey } from './chatImageArchive.ts';
import { CONVERSATION_PAGE_USERS } from './conversationHistory.ts';
import { CONVERSATION_USER_LIMIT } from './activities.ts';
import { createSessionMessages, SessionMessageError, type MessageEvents } from './sessionMessages.ts';
import { parseTimelineBytes } from './timelineBudget.ts';
import { readCodexQuota } from './codexQuota.ts';
import { readStatuslineQuotas } from './statuslineQuota.ts';
import { geminiSubscriptionAge, readGeminiSubscription } from './statuslineQuotaBridge.mjs';
import { geminiRenewalLeadMs, geminiSubscriptionDue, readAntigravityQuota, refreshAntigravitySubscription } from './antigravityQuota.ts';
import { compactQuotas } from './quotaSnapshot.ts';
import { antigravityLaunchModels, createSessionLaunches, SessionLaunchError } from './sessionLaunches.ts';
import { readModelSelection } from './sessionModel.ts';
import { prepareSnapshot, sendJsonGet } from './httpJson.ts';
import { createDelegations } from './delegations.ts';
import { defaultProjectRoot } from './teamWorkspace.ts';
import { createTeamProjects } from './teamProjects.ts';
import { createSessionMeta, readSessionPatch, sessionMetaId } from './sessionMeta.ts';
import { requestTask, SESSION_LAUNCH_BODY_LIMIT, SESSION_LAUNCH_HEADER, sessionLaunchRoute, SyncError } from './syncProtocol.ts';
import type { Activity, SessionModelDetails, Snapshot, SubscriptionQuota, Task, ToolId, ToolQuotas } from './types.ts';

const dist = fileURLToPath(new URL('../agent-board-web/dist', import.meta.url));
const port = process.env.BOARD_PORT ?? '4780';
if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error('BOARD_PORT 必须是 0 到 65535 的整数');
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.map': 'application/json',
};
const collector = new Worker(new URL(import.meta.url.endsWith('.ts') ? './collector.ts' : './collector.js', import.meta.url));
const settings = createApiSettings();
const messages = createSessionMessages();
const savedImages = chatImageArchive();
const launches = createSessionLaunches();
const delegations = createDelegations(process.env.BOARD_INTERVENTION_DB);
const sessionMeta = createSessionMeta(process.env.BOARD_INTERVENTION_DB);
const collectorBuild = lookoutBuild();
const settingsPath = '/api/v2/settings/summarizer';
let snapshot: Snapshot | undefined;
let replySnapshot: ReturnType<typeof prepareSnapshot> | undefined;
let codexQuota: SubscriptionQuota | undefined;
let nextCodexCheck = 0;
let geminiQuota: SubscriptionQuota | undefined;
let geminiSubscription: string | undefined;
let nextGeminiCheck = 0;
let nextGeminiSubscriptionCheck = 0;
let quotas: ToolQuotas | undefined;
let launchers: ToolId[] | undefined;
let readingQuotas = false;
let ready: () => void;
const initial = new Promise<void>(done => { ready = done; });
let serial = 0;
const pending = new Map<number, (value: { status: number; body: unknown }) => void>();

function publishSnapshot() {
  if (!snapshot) return;
  const labeled = sessionMeta.snapshot(snapshot.tasks, 'local|');
  replySnapshot = prepareSnapshot({
    ...snapshot, ...labeled, capabilities: { ...labeled.capabilities, delegations: true, teams: true }, collectorBuild, quotas: compactQuotas(quotas), launchers,
  });
}

async function refreshLaunchers() {
  launchers = await launches.available();
  publishSnapshot();
}

async function checkGeminiQuota(statusline?: SubscriptionQuota) {
  const now = Date.now();
  const proof = await readGeminiSubscription(now);
  if (process.platform === 'linux' && now >= nextGeminiSubscriptionCheck && geminiSubscriptionDue(proof?.verifiedAt, now)) {
    nextGeminiSubscriptionCheck = now + geminiRenewalLeadMs;
    void refreshAntigravitySubscription().then(checked => {
      if (checked) nextGeminiSubscriptionCheck = Date.now() + geminiSubscriptionAge - geminiRenewalLeadMs;
    }).catch(() => undefined);
  }
  const subscription = proof?.id ?? (statusline ? 'legacy-statusline' : undefined);
  if (subscription !== geminiSubscription) {
    geminiSubscription = subscription;
    geminiQuota = undefined;
    nextGeminiCheck = 0;
  }
  if (!subscription) return;
  if (Date.now() >= nextGeminiCheck) {
    nextGeminiCheck = Date.now() + 5 * 60_000;
    geminiQuota = await readAntigravityQuota(true).catch(() => undefined) ?? geminiQuota;
  }
  const fresh = compactQuotas({ gemini: geminiQuota })?.gemini;
  if (!fresh || !statusline) return fresh ?? statusline;
  const [newer, older] = fresh.updatedAt > statusline.updatedAt ? [fresh, statusline] : [statusline, fresh];
  return {
    ...newer,
    fiveHour: newer.fiveHour ?? older.fiveHour,
    weekly: newer.weekly ?? older.weekly,
  };
}

async function refreshQuotas() {
  if (readingQuotas) return;
  readingQuotas = true;
  try {
    async function checkCodex() {
      if (Date.now() < nextCodexCheck) return codexQuota;
      nextCodexCheck = Date.now() + 60_000;
      codexQuota = await readCodexQuota().catch(() => undefined);
      return codexQuota;
    }
    const [codex, statusline] = await Promise.all([
      checkCodex(), readStatuslineQuotas().catch(() => undefined),
    ]);
    quotas = { ...statusline, codex, gemini: await checkGeminiQuota(statusline?.gemini) };
    publishSnapshot();
  } finally {
    readingQuotas = false;
  }
}

void refreshQuotas();
setInterval(() => void refreshQuotas(), 5000).unref();
void refreshLaunchers();
setInterval(() => void refreshLaunchers(), 30_000).unref();

collector.on('message', ({ kind, body, serial, status }) => {
  if (kind === 'snapshot') {
    snapshot = body;
    publishSnapshot();
    ready();
    void messages.dispatchReady(body.tasks, async id => {
      const detail = await collectedDetail('message-evidence', id, {});
      if (detail.status === 200) return detail.body as MessageEvents;
    }).catch(() => console.error('Could not process the session message queue'));
  }
  if (kind === 'unavailable') ready();
  if (kind === 'detail') pending.get(serial)?.({ status, body });
});
collector.on('error', error => { console.error('Collector stopped:', error); process.exit(1); });

function json(response: ServerResponse, code: number, value: unknown) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

const bodyLimit = 16 * 1024;
const messageBodyLimit = IMAGE_DATA_URL_LIMIT + 64 * 1024;
async function readJsonBody(request: IncomingMessage, limit = bodyLimit) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new SettingsError('请求内容过大。', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new SettingsError('请求格式不正确。'); }
}

async function apiSettings(request: IncomingMessage, response: ServerResponse, operation: 'save' | 'test' | 'models') {
  if (operation === 'save' && request.method === 'GET') {
    json(response, 200, await settings.read());
    return;
  }
  if (request.method !== 'POST') {
    response.setHeader('Allow', operation === 'save' ? 'GET, POST' : 'POST');
    json(response, 405, { error: 'method-not-allowed' });
    return;
  }
  if (request.headers.origin !== 'http://' + request.headers.host
    || request.headers['x-board-settings'] !== '1'
    || !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    json(response, 403, { error: '请在本机看板内操作。' });
    return;
  }
  const body = await readJsonBody(request);
  if (operation === 'test') {
    json(response, 200, await settings.test(body));
    return;
  }
  if (operation === 'models') {
    json(response, 200, await settings.models(body));
    return;
  }
  const result = await settings.save(body);
  collector.postMessage({ kind: 'configure', config: result.runtime });
  json(response, 200, result.view);
}

async function collectedDetail(kind: 'timeline' | 'conversation' | 'chat-image' | 'questions' | 'message-evidence', id: string, options: {
  limit?: number; maxBytes?: number; before?: string; message?: string; index?: number; markdown?: boolean;
}) {
  await initial;
  return new Promise<{status: number; body: unknown}>(done => {
    const key = ++serial;
    const timer = setTimeout(() => {
      pending.delete(key);
      done({ status: 500, body: { error: '读取会话记录超时' } });
    }, kind === 'chat-image' ? 18_000 : 8000);
    pending.set(key, value => { clearTimeout(timer); pending.delete(key); done(value); });
    collector.postMessage({ kind, serial: key, id, ...options });
  });
}

const answeredStates = new Set(['steered', 'processing', 'completed', 'interrupted']);

async function answerAsyncQuestion(task: Task, questionId: string, answers: unknown) {
  if (!codexThreadId(task)) throw new SessionMessageError('当前会话仅支持查看。', 409);
  const requestId = asyncAnswerId(task.id, questionId);
  const previous = messages.receipt(task, requestId);
  if (previous && answeredStates.has(previous.state)) return { confirmed: true };
  const detail = await collectedDetail('questions', task.id, {});
  if (detail.status !== 200) throw new SessionMessageError('暂时无法读取待回答的问题。', detail.status);
  const prompt = (detail.body as AsyncPrompt[]).find(item => item.id === questionId);
  if (!prompt) throw new SessionMessageError('这个问题已处理或当前回合已结束。', 409);
  if (!prompt.turnId) throw new SessionMessageError('未能确认提问所在的回合，请在原会话回复。', 409);
  if (!await localCodexAvailable()) throw new SessionMessageError('本机 Codex 未开放直接回复接口，请在原会话回复。', 409);
  if (previous?.state === 'queued') {
    const result = await messages.promote(task, requestId, prompt.turnId, prompt.id);
    return { confirmed: answeredStates.has(result.state), queued: result.state === 'queued', detail: result.detail };
  }
  const text = encodeAsyncAnswer(prompt, answers);
  if (!text) throw new SessionMessageError('请为每个问题选择或填写有效答案。', 400);
  const receipt = await messages.submit(task, {
    requestId, text, mode: 'answer', expectedTurnId: prompt.turnId,
  }, true);
  if (receipt.state === 'rejected') throw new SessionMessageError(receipt.detail ?? 'Codex 未接受回答。', 409);
  return { confirmed: answeredStates.has(receipt.state), queued: receipt.state === 'queued', detail: receipt.detail };
}

async function taskMessages(request: IncomingMessage, response: ServerResponse, id: string, url: URL) {
  if (request.method !== 'GET' && request.method !== 'POST') {
    response.setHeader('Allow', 'GET, POST');
    json(response, 405, { error: 'method-not-allowed' });
    return;
  }
  const submit = request.method === 'POST';
  let body: unknown;
  if (submit) {
    const refused = actionRefusalFor(request, 'board-session-message', messageBodyLimit);
    if (refused || request.headers.origin !== 'http://' + request.headers.host) {
      response.setHeader('Connection', 'close');
      json(response, refused?.status ?? 403, { error: '请在本机看板内发送指令。' });
      return;
    }
    body = await readJsonBody(request, messageBodyLimit);
  }
  await initial;
  const task = snapshot?.tasks.find(item => item.id === id);
  if (!task) { json(response, 404, { error: '当前看板已找不到这条会话。' }); return; }
  if (submit) {
    const action = body as { type?: unknown; approvalId?: unknown; decision?: unknown; questionId?: unknown; answers?: unknown; model?: unknown; effort?: unknown;
      messageId?: unknown; expectedTurnId?: unknown; serviceTier?: unknown; index?: unknown; source?: unknown } | null;
    if (action?.type === 'save-image') {
      const key = chatImageKey(action.messageId, action.index, action.source);
      if (!key) throw new SessionMessageError('无效的会话图片。', 400);
      if (!await savedImages.has(id, key)) {
        const data = await readChatImage(id, key);
        if (!data || !decodeImage(data)) throw new SessionMessageError('未能读取原图，图片可能已被清理。', 404);
        await savedImages.save(id, key, data);
      }
      json(response, 200, { saved: true });
      return;
    }
    const result = action?.type === 'approval' ? await decideCommand(task, action)
      : action?.type === 'answer'
      ? typeof action.questionId === 'string' && action.questionId.startsWith('async:')
        ? await answerAsyncQuestion(task, action.questionId, action.answers)
        : await answerCodexQuestion(task, action)
      : action?.type === 'steer-queued' ? await messages.promote(task, action.messageId, action.expectedTurnId)
        : action?.type === 'cancel-queued' ? await messages.cancelQueued(task, action.messageId)
          : action?.type === 'model' ? await switchCodexModel(task, action.model, action.effort)
            : action?.type === 'service-tier' ? await switchCodexServiceTier(task, action.serviceTier)
        : await messages.submit(task, body);
    json(response, 200, result);
    return;
  }
  const checkReceipt = url.searchParams.get('receipt');
  if (checkReceipt !== null) {
    json(response, 200, { receipt: messages.checkReceipt(task, checkReceipt) });
    return;
  }
  const before = url.searchParams.get('before') ?? undefined;
  const rawLimit = url.searchParams.get('limit');
  if (before !== undefined && (!before.length || before.length > 512 || /[\x00-\x1f]/.test(before))
    || (rawLimit !== null && (!/^\d{1,2}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > CONVERSATION_PAGE_USERS))) {
    json(response, 400, { error: '无效的会话记录分页参数。' });
    return;
  }
  const limit = rawLimit === null ? CONVERSATION_USER_LIMIT : Number(rawLimit);
  const [detail, codex, queue] = await Promise.all([
    collectedDetail('conversation', id, { limit, before }),
    before ? undefined : codexControls(task), before ? undefined : codexQueue(task),
  ]);
  if (before && detail.status !== 200) { json(response, detail.status, detail.body); return; }
  const data = detail.status === 200 ? detail.body as MessageEvents & Pick<Activity, 'conversation' | 'conversationClipped' | 'asyncQuestions' | 'modelUsage'> & { previousCursor?: string; turnUsage?: { turnId: string; input: number; output: number } } : undefined;
  const result = before ? { messages: [] } : await messages.list(task, data, queue);
  const nativeModel = readModelSelection(codex?.model, codex?.effort);
  const modelDetails: SessionModelDetails | undefined = nativeModel ? { ...nativeModel, serviceTier: codex?.serviceTier, source: 'current' }
    : data?.modelUsage ? { ...data.modelUsage, source: 'recent' } : undefined;
  const controls = codex ?? (!before && task.tool === 'gemini' && task.surface === 'Antigravity CLI' && 'mode' in result && result.mode
    ? await antigravityLaunchModels().then(models => ({
      models, canChangeModel: models.length > 0, modelOnSend: true, waitingOnQuestion: false, prompts: [],
    })) : undefined);
  const asyncPrompts = !before && data && codexThreadId(task) ? (data.asyncQuestions ?? []).flatMap(prompt => {
    if (!prompt.turnId) return [];
    const receipt = messages.receipt(task, asyncAnswerId(task.id, prompt.id));
    const state = receipt?.state;
    if (state && answeredStates.has(state)) return [];
    return [{
      id: prompt.id,
      questions: prompt.questions.map(({ options, ...question }) => ({ ...question, options: options.map(({ label }) => ({ label })) })),
      submission: state === 'queued' ? 'queued' : state === 'sending' || state === 'unconfirmed' ? 'pending' : undefined,
    }];
  }) : undefined;
  const imagePath = '/api/v2/tasks/' + encodeURIComponent(id) + '/chat-image';
  const conversation = data?.conversation && await Promise.all(data.conversation.map(async entry => {
    const keys: (ChatImageKey | null)[] = [
      ...(entry.images ?? []).map((image, index) => image ? { message: entry.id, index, markdown: false } : null),
      ...markdownImagePaths(entry.text).map((_, index) => ({ message: entry.id, index, markdown: true })),
    ];
    if (!keys.length) return entry;
    const images = keys.map(key => key && imagePath + '?' + new URLSearchParams({
      message: key.message, index: String(key.index), ...(key.markdown ? { source: 'markdown' } : {}),
    }));
    const archived = await Promise.all(keys.map(key => key && savedImages.has(id, key)));
    return { ...entry, images, savedImages: archived.flatMap((saved, index) => saved ? [index] : []) };
  }));
  const canSteerQueued = queue && codex?.steerTurnId
    ? result.messages.filter(message => message.state === 'queued' && queue.some(item => item.id === message.queueId)).map(message => message.id)
    : undefined;
  await sendJsonGet(request, response, { ...result, conversation, conversationClipped: data?.conversationClipped, previousCursor: data?.previousCursor, turnUsage: data?.turnUsage, modelDetails, controls, asyncPrompts, canSteerQueued, canArchiveImages: true });
}

async function readChatImage(id: string, key: ChatImageKey) {
  const detail = await collectedDetail('chat-image', id, key);
  if (detail.status === 200 && typeof detail.body === 'string') return detail.body;
}

async function taskChatImage(response: ServerResponse, id: string, url: URL) {
  const index = url.searchParams.get('index');
  const key = chatImageKey(url.searchParams.get('message'), index && /^\d{1,4}$/.test(index) ? Number(index) : NaN,
    url.searchParams.get('source') ?? undefined);
  await initial;
  if (!key || !snapshot?.tasks.some(task => task.id === id)) { response.writeHead(404).end(); return; }
  let image = await savedImages.read(id, key);
  if (!image) {
    const detail = await collectedDetail('chat-image',id,key);
    if (detail.status !== 200) {
      const status = [403,404,413,415].includes(detail.status) ? detail.status : 504;
      json(response,status,{ error:'image-unavailable', status });
      return;
    }
    image = typeof detail.body === 'string' ? decodeImage(detail.body) : undefined;
  }
  if (!image) { response.writeHead(415).end(); return; }
  response.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.body.length });
  response.end(image.body);
}

async function staticPage(response: ServerResponse, path: string) {
  const root = await realpath(dist).catch(() => undefined);
  if (!root) {
    response.writeHead(200, { 'Content-Type': mime['.html'] });
    response.end('<!doctype html><meta charset="utf-8"><title>lovod-lookout</title><p>后端已启动；等待前端构建 work/agent-board-web/dist。</p>');
    return;
  }
  const candidate = resolve(root, '.' + path);
  if (candidate !== root && !candidate.startsWith(root + sep)) { response.writeHead(404).end(); return; }
  for (const file of [candidate, resolve(root, 'index.html')]) {
    const actual = await realpath(file).catch(() => undefined);
    if (!actual?.startsWith(root + sep)) continue;
    const body = await readFile(actual).catch(() => undefined);
    if (!body) continue;
    response.writeHead(200, { 'Content-Type': mime[extname(actual)] ?? 'application/octet-stream' });
    response.end(body);
    return;
  }
  response.writeHead(404).end();
}

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (refusalFor(request)) { json(response, 403, { error: 'forbidden' }); return; }
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const launch = sessionLaunchRoute(url.pathname + url.search);
    if (launch) {
      if (launch.device !== 'local') { json(response, 404, { error: '找不到这台电脑。' }); return; }
      if (request.method === 'GET') {
        const id = url.searchParams.get('requestId');
        json(response, 200, id === null ? await launches.options(launch.tool) : launches.receipt(launch.tool, id));
      } else if (request.method === 'POST') {
        const refused = actionRefusalFor(request, SESSION_LAUNCH_HEADER, SESSION_LAUNCH_BODY_LIMIT);
        if (refused || request.headers.origin !== 'http://' + request.headers.host) {
          response.setHeader('Connection', 'close');
          json(response, refused?.status ?? 403, { error: '请在看板内新建会话。' });
        } else {
          json(response, 202, launches.submit(launch.tool, await readJsonBody(request, SESSION_LAUNCH_BODY_LIMIT)));
        }
      } else { response.setHeader('Allow', 'GET, POST'); json(response, 405, { error: 'method-not-allowed' }); }
      return;
    }
    if ([settingsPath, settingsPath + '/test', settingsPath + '/models'].includes(url.pathname)) {
      const operation = url.pathname.endsWith('/models') ? 'models' : url.pathname.endsWith('/test') ? 'test' : 'save';
      await apiSettings(request, response, operation);
      return;
    }
    if (url.pathname.startsWith('/api/v2/delegations/teams')) {
      await initial;
      const result = await teams.handle(request, url, 'http://' + request.headers.host);
      if (request.method === 'GET') await sendJsonGet(request, response, result);
      else json(response, 200, result);
      return;
    }
    if (url.pathname.startsWith('/api/v2/delegations')) {
      await initial;
      const result = await delegations.handle(request, url, 'http://' + request.headers.host, {
        local: true, tasks: (snapshot?.tasks ?? []).map(task => ({ ...task, id: 'local|' + task.id })),
        transfer: (_, call) => requestTask('http://127.0.0.1:' + request.socket.localPort, call),
      });
      if (request.method === 'GET') await sendJsonGet(request, response, result);
      else json(response, 200, result);
      return;
    }
    const metaId = sessionMetaId(url);
    if (metaId !== undefined) {
      const patch = await readSessionPatch(request, 'http://' + request.headers.host);
      await initial;
      if (!snapshot?.tasks.some(task => task.id === metaId)) throw new SyncError(404, '当前看板已找不到这条会话。');
      const meta = sessionMeta.save('local|' + metaId, patch);
      publishSnapshot();
      json(response, 200, { meta });
      return;
    }
    const messageMatch = /^\/api\/v2\/tasks\/([^/]+)\/messages$/.exec(url.pathname);
    if (messageMatch) {
      let id: string;
      try { id = decodeURIComponent(messageMatch[1]); } catch { json(response, 404, { error: 'not-found' }); return; }
      await taskMessages(request, response, id, url);
      return;
    }
    if (request.method !== 'GET') { response.setHeader('Allow', 'GET'); json(response, 405, { error: 'method-not-allowed' }); return; }
    const attachment = /^\/api\/v2\/tasks\/([^/]+)\/chat-image$/.exec(url.pathname);
    if (attachment) {
      let id: string;
      try { id = decodeURIComponent(attachment[1]); } catch { response.writeHead(404).end(); return; }
      await taskChatImage(response, id, url);
      return;
    }
    if (url.pathname === '/api/v2/snapshot') {
      await initial;
      if (sessionMeta.changed()) publishSnapshot();
      if (!replySnapshot) { json(response, 500, { error: '会话采集尚未就绪' }); return; }
      await replySnapshot(request, response);
      return;
    }
    const match = /^\/api\/v2\/tasks\/([^/]+)\/timeline$/.exec(url.pathname);
    if (match) {
      let id: string;
      try { id = decodeURIComponent(match[1]); } catch { json(response, 404, { error: 'not-found' }); return; }
      const maxBytes = parseTimelineBytes(url.searchParams.get('maxBytes'));
      if (maxBytes === undefined) { json(response, 400, { error: '无效的执行记录长度上限。' }); return; }
      const result = await collectedDetail('timeline', id, { maxBytes });
      if (result.status === 200) await sendJsonGet(request, response, result.body);
      else json(response, result.status, result.body);
      return;
    }
    const path = decodeURIComponent(url.pathname);
    if (path === '/api' || path.startsWith('/api/')) { json(response, 404, { error: 'not-found' }); return; }
    await staticPage(response, path);
  } catch (error) {
    if (!response.headersSent && (error instanceof SettingsError || error instanceof SessionMessageError || error instanceof CodexControlError || error instanceof SessionLaunchError || error instanceof SyncError)) json(response, error.status, { error: error.message });
    else if (!response.headersSent) json(response, 500, { error: '读取请求失败' });
    else response.end();
  }
});
const teams = createTeamProjects(join(dirname(process.env.BOARD_INTERVENTION_DB || fileURLToPath(new URL('../../logs/messages.sqlite', import.meta.url))), 'teams-local.sqlite'), {
  projectRoot: defaultProjectRoot(),
  tasks: () => (snapshot?.tasks ?? []).map(t => ({ ...t, id: 'local|' + t.id })),
  exchange(id, query, body) {
    const address = server.address();
    if (!id.startsWith('local|') || !address || typeof address === 'string') throw new SyncError(404, '会话不可用。');
    return requestTask('http://127.0.0.1:' + address.port, {
      method: body ? 'POST' : 'GET', path: '/api/v2/tasks/' + encodeURIComponent(id.slice(6)) + '/messages' + query, body,
    });
  },
});
server.listen(Number(port), '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log(`lovod-lookout: http://127.0.0.1:${address.port}/`);
});
