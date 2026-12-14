import { newStats, type Snapshot, type Task, type TaskStatus, type ToolId, type ToolQuotas } from './types.ts';
import { compactQuotas } from './quotaSnapshot.ts';

export const DEFAULT_BOARD_ORIGIN = 'http://127.0.0.1:4780';
export const SYNC_SOCKET_PATH = '/api/sync/agent';
export const SYNC_MAX_BODY = 12 * 1024 * 1024;
export const SYNC_MAX_FRAME = 18 * 1024 * 1024;
// Separate compression contexts per message keep small control frames cheap and independent.
export const SYNC_DEFLATE = {
  serverNoContextTakeover: true, clientNoContextTakeover: true,
  threshold: 1024, concurrencyLimit: 4, zlibDeflateOptions: { level: 3 },
};
export const SYNC_POLL_MS = 2400;
export const SYNC_ONLINE_MS = 17_000;
export const SYNC_RECONNECTING_MS = 30_000;
export const SYNC_HEARTBEAT_MS = 12_000;
export const SYNC_PAIRING_REJECTED = 'Invalid pairing code or device';
export const SYNC_DEVICE_REMOVED = 'Device removed';
export const TASK_STATUSES: TaskStatus[] = ['needs-you', 'working', 'failed', 'idle', 'unknown', 'finished'];
const tools = new Set<ToolId>(['codex', 'claude', 'gemini', 'dsh']);
const label = (value: unknown, length = 240) => typeof value === 'string' ? value.slice(0, length) : undefined;

export type DeviceStatus = {
  id: string; name: string; local: boolean; online: boolean; reconnecting?: boolean; stale?: boolean; lastSeen?: number;
  collectorBuild?: string; connectorBuild?: string; awaitingSnapshot?: boolean; quotas?: ToolQuotas; launchers?: ToolId[];
};
export type BoardRequest = { path: string; method: 'GET' | 'POST'; body?: string };
export type BoardReply = { status: number; type: string; body: string };

export class SyncError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function syncHeartbeat() {
  let unanswered = 0;
  return {
    pong() { unanswered = 0; },
    canPing() { return unanswered++ < 2; },
  };
}

export function syncReconnectDelay(attempt: number, random = Math.random) {
  const ceiling = Math.min(30_000, 3500 * 2 ** Math.min(attempt, 4));
  return Math.round(ceiling * (0.8 + random() * 0.2));
}

export function boardOrigin(value = DEFAULT_BOARD_ORIGIN) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('BOARD_SYNC_BOARD 必须是本机看板的回环 HTTP 地址。');
  }
  return url.origin;
}

export function canMigrateSyncUrl(previous: URL, next: URL) {
  const tailnet = (url: URL) => /^[^.]+\.([^.]+\.ts\.net)$/.exec(url.hostname)?.[1];
  return previous.protocol === 'https:' && next.protocol === 'https:' && previous.port === next.port
    && Boolean(tailnet(previous)) && tailnet(previous) === tailnet(next);
}

export function taskRoute(path: string) {
  const url = new URL(path, 'http://127.0.0.1');
  if (!path.startsWith('/') || path.startsWith('//') || url.host !== '127.0.0.1') return;
  const match = /^\/api\/v2\/tasks\/([^/]+)\/(timeline|messages|chat-image)$/.exec(url.pathname);
  if (!match) return;
  try {
    const id = decodeURIComponent(match[1]);
    if (!id || id.length > 500 || /[\u0000-\u001f]/.test(id)) return;
    return { id, detail: match[2], search: url.search };
  } catch { return; }
}

export const SESSION_LAUNCH_HEADER = 'board-session-launch';
export const SESSION_LAUNCH_BODY_LIMIT = 64 * 1024;

export function sessionLaunchRoute(path: string) {
  const url = new URL(path, 'http://127.0.0.1');
  if (!path.startsWith('/') || path.startsWith('//') || url.host !== '127.0.0.1') return;
  const match = /^\/api\/v2\/session-launch\/(local|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/(codex|gemini|claude|dsh)$/.exec(url.pathname);
  if (match) return { device: match[1], tool: match[2] as ToolId, search: url.search };
}

export async function limitedBytes(source: AsyncIterable<Uint8Array>, limit = SYNC_MAX_BODY) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > limit) throw new SyncError(413, '请求或响应太大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function requestTask(origin: string, request: BoardRequest, signal?: AbortSignal): Promise<BoardReply> {
  const route = taskRoute(request.path);
  const launch = sessionLaunchRoute(request.path);
  const localLaunch = launch?.device === 'local';
  if ((!route && !localLaunch) || (request.method !== 'GET' && (request.method !== 'POST' || (!localLaunch && route?.detail !== 'messages')))) {
    throw new SyncError(404, '未识别的会话操作。');
  }
  const headers: Record<string, string> = { 'Accept-Encoding': 'identity' };
  if (request.method === 'POST') {
    if (typeof request.body !== 'string' || Buffer.byteLength(request.body) > (localLaunch ? SESSION_LAUNCH_BODY_LIMIT : SYNC_MAX_BODY)) throw new SyncError(413, '消息太大。');
    Object.assign(headers, {
      Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json',
      'X-Agent-Lookout-Action': localLaunch ? SESSION_LAUNCH_HEADER : 'board-session-message',
    });
  }
  const timeout = AbortSignal.timeout(route?.detail === 'chat-image' ? 22_000 : 13_000);
  const path = localLaunch ? '/api/v2/session-launch/local/' + launch.tool + launch.search
    : '/api/v2/tasks/' + encodeURIComponent(route!.id) + '/' + route!.detail + route!.search;
  const url = new URL(path, origin);
  const response = await fetch(url, {
    method: request.method, headers, body: request.method === 'POST' ? request.body : undefined,
    redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = response.body ? await limitedBytes(response.body as unknown as AsyncIterable<Uint8Array>) : Buffer.alloc(0);
  return { status: response.status, type: response.headers.get('content-type') || 'application/octet-stream', body: body.toString('base64') };
}

function compactTokens(tokens: Task['tokens']): Task['tokens'] {
  if (!tokens) return;
  const input = typeof tokens.input === 'number' && Number.isSafeInteger(tokens.input) && tokens.input >= 0 ? tokens.input : undefined;
  const output = typeof tokens.output === 'number' && Number.isSafeInteger(tokens.output) && tokens.output >= 0 ? tokens.output : undefined;
  const contextPct = typeof tokens.contextPct === 'number' && tokens.contextPct >= 0 && tokens.contextPct <= 100
    ? tokens.contextPct : undefined;
  if (input !== undefined || output !== undefined || contextPct !== undefined) return { input, output, contextPct };
}

export function compactSnapshot(raw: unknown): Snapshot {
  const source = raw as Partial<Snapshot> | null;
  if (!Array.isArray(source?.tasks) || !Array.isArray(source.tools)) throw new SyncError(400, '设备快照不完整。');
  const tasks: Task[] = source.tasks.slice(0, 100).filter(task =>
    task && typeof task.id === 'string' && task.id.length <= 435 && typeof task.title === 'string' &&
    tools.has(task.tool) && TASK_STATUSES.includes(task.status) && Number.isFinite(task.updatedAt),
  ).map(task => ({
    id: task.id, sessionId: label(task.sessionId, 435), attachedTo: label(task.attachedTo, 435), tool: task.tool, title: task.title.slice(0, 240), surface: label(task.surface, 60) ?? '',
    project: label(task.project, 120), status: task.status, statusSince: task.statusSince, updatedAt: task.updatedAt,
    headline: label(task.headline) ?? '', headlineSource: task.headlineSource === 'llm' ? 'llm' : 'rules', depth: task.depth, turn: task.turn,
    turnOutcome: task.turnOutcome === 'done' || task.turnOutcome === 'failed' || task.turnOutcome === 'aborted' ? task.turnOutcome : undefined,
    stage: task.stage && {
      source: task.stage.source === 'llm' ? 'llm' : 'rules', task: label(task.stage.task), progress: label(task.stage.progress, 420), at: task.stage.at,
    },
    stats: Object.assign(newStats(), task.stats), tokens: compactTokens(task.tokens),
    waiting: task.waiting && { reason: task.waiting.reason },
    questionKey: label(task.questionKey, 180),
  }));
  return {
    generatedAt: Date.now(), collectorBuild: label(source.collectorBuild, 64), connectorBuild: label(source.connectorBuild, 64),
    summarizer: source.summarizer?.mode === 'llm' ? { mode: 'llm' } : { mode: 'rules' },
    tools: source.tools.filter(tool => tool && tools.has(tool.id)).map(tool => ({
      id: tool.id, name: label(tool.name, 60) ?? tool.id,
      surfaces: Array.isArray(tool.surfaces) ? tool.surfaces.filter(item => typeof item === 'string').slice(0, 12) : [],
      counts: tool.counts,
    })),
    tasks,
    quotas: compactQuotas(source.quotas),
    launchers: Array.isArray(source.launchers) ? [...tools].filter(tool => source.launchers!.includes(tool)) : undefined,
  };
}
