import { execFile, spawn } from 'node:child_process';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { addAgyLogLine, emptyAgyLogState, readAgyLogLine } from '../agent-lookout/src/core/mapping/antigravityLog.ts';
import { nodeIo } from '../agent-lookout/src/collector/files/readOnlyIo.ts';
import type { Task } from './types.ts';

const run = promisify(execFile);
const conversationPattern = /^antigravity-cli:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const RESTORE_TIMEOUT_MS = 45_000;
const EXIT_GRACE_MS = 1_000;
const agyHome = () => join(homedir(), '.gemini', 'antigravity-cli');
type Target = Pick<Task, 'id' | 'tool' | 'surface' | 'cwd'>;
type Result = { state: 'processing' | 'completed' | 'interrupted' | 'rejected' | 'unconfirmed'; detail?: string; conversationId?: string };

export const antigravityConversation = (task: Target) => task.tool === 'gemini' && task.surface === 'Antigravity CLI'
  ? conversationPattern.exec(task.id)?.[1] : undefined;

export async function antigravityAvailable() {
  const override = process.env.AGENT_LOOKOUT_ANTIGRAVITY_HOME?.trim();
  if (override && resolve(override) !== agyHome()) return false;
  try {
    const { stdout, stderr } = await run('agy', ['--help'], { timeout: 1800, maxBuffer: 128 * 1024 });
    const help = stdout + stderr;
    return ['--conversation', '--input-format', '--output-format', 'stream-json'].every(flag => help.includes(flag));
  } catch { return false; }
}

async function directory(path?: string) {
  if (!path || !isAbsolute(path)) return;
  try { if ((await stat(path)).isDirectory()) return await realpath(path); } catch { return; }
}

const historical = new Map<string, { expires: number; result: Promise<string | undefined> }>();
async function historicalDirectory(id: string) {
  const base = agyHome();
  const logDir = join(base, 'log');
  const names = (await readdir(logDir).catch(() => [])).filter(name => /^cli-\d{8}_\d{6}\.log$/.test(name)).sort().reverse().slice(0, 28);
  for (const name of names) {
    try {
      const file = await nodeIo.openRegular(join(logDir, name));
      try {
        const body = Buffer.from(await file.read(0, Math.min(1024 * 1024, file.info.size))).toString('utf8');
        if (!body.includes(id)) continue;
        const info = emptyAgyLogState();
        for (const line of body.split('\n')) {
          const parsed = readAgyLogLine(line);
          if (parsed) addAgyLogLine(info, parsed);
        }
        if (info.opened.has(id) && info.folder) {
          const path = await directory(info.folder);
          if (path) return path;
        }
      } finally { await file.close(); }
    } catch { /* Use the next recorded workspace if a log rolls over. */ }
  }
  try {
    const cache = JSON.parse(await readFile(join(base, 'cache', 'last_conversations.json'), 'utf8'));
    const paths = Object.entries(cache).filter(([, conversation]) => conversation === id).map(([path]) => path);
    const matches = [...new Set((await Promise.all(paths.map(directory))).filter(Boolean))];
    return matches.length === 1 ? matches[0] : undefined;
  } catch { return; }
}

export async function antigravityWorkspace(task: Target, id: string) {
  const current = await directory(task.cwd);
  if (current) return current;
  const previous = historical.get(id);
  if (previous && previous.expires > Date.now()) return previous.result;
  const result = historicalDirectory(id);
  historical.delete(id);
  historical.set(id, { expires: Date.now() + 20_000, result });
  if (historical.size > 90) historical.delete(historical.keys().next().value!);
  return result;
}

function explain(text: string, fallback: string) {
  if (/TLS handshake timeout|i\/o timeout|dial tcp.*timeout|network is unreachable/i.test(text)) return 'Antigravity CLI 连接 Google 服务超时。';
  if (/quota|rate.limit|resource.exhausted|too many requests|credits exhausted/i.test(text)) return 'Antigravity CLI 报告额度或速率限制。';
  if (/authentication required|unauthenticated|please (?:sign|log) in/i.test(text)) return '请先在本机登录 Antigravity CLI。';
  if (/permission|approval|requires input/i.test(text)) return '这轮需要在原客户端处理权限或输入。';
  return fallback;
}

export function startAntigravityMessage(id: string | undefined, cwd: string, text: string, executable: string | [string, ...string[]] = 'agy', model?: string) {
  const [command, ...args] = typeof executable === 'string' ? [executable] : executable;
  const child = spawn(command, [...args, ...(id ? ['--conversation', id] : []), ...(model ? ['--model', model] : []),
    '--input-format', 'stream-json', '--output-format', 'stream-json'], {
    cwd, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let accept!: (result: Result) => void;
  let finish!: (result: Result) => void;
  const started = new Promise<Result>(resolve => { accept = resolve; });
  const done = new Promise<Result>(resolve => { finish = resolve; });
  const lines = createInterface({ input: child.stdout });
  let sent = false;
  let conversationId = id;
  let diagnostic = '';
  let terminal: Result | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(() => complete({ state: 'rejected',
    detail: explain(diagnostic, 'Antigravity CLI 未能在限时内打开会话。') }, 0), RESTORE_TIMEOUT_MS);

  function complete(result: Result, grace = EXIT_GRACE_MS) {
    if (terminal) return;
    terminal = result;
    clearTimeout(deadline);
    accept(result);
    // Wait for the owned process to exit before allowing another process to resume this conversation.
    stopTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, EXIT_GRACE_MS);
    }, grace);
  }

  child.stderr.on('data', raw => { if (diagnostic.length < 2500) diagnostic += String(raw).slice(0, 2500); });
  child.stdin.on('error', () => {
    complete({ state: sent ? 'unconfirmed' : 'rejected', detail: 'Antigravity CLI 未收到完整消息。' }, 0);
  });
  child.on('error', error => {
    complete({ state: sent ? 'unconfirmed' : 'rejected', detail: (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? '本机找不到 Antigravity CLI。' : '暂时无法启动 Antigravity CLI。' }, 0);
  });
  lines.on('line', line => {
    if (terminal) return;
    let event: any;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.event === 'init' && !sent && !terminal) {
      clearTimeout(deadline);
      if (typeof event.conversation_id !== 'string' || !conversationPattern.test('antigravity-cli:' + event.conversation_id)
        || (id !== undefined && event.conversation_id !== id)) {
        complete({ state: 'rejected', detail: 'Antigravity 未确认目标会话，消息未发送。' }, 0);
        return;
      }
      conversationId = event.conversation_id;
      sent = true;
      child.stdin.end(JSON.stringify({ event: 'user', message: { content: text } }) + '\n', () => {
        if (!terminal) accept({ state: 'processing', ...(id ? {} : { conversationId }) });
      });
      return;
    }
    if (event?.event !== 'result') return;
    const result = event.result;
    if (sent && result?.conversation_id === conversationId && result.status === 'SUCCESS') {
      complete({ state: 'completed', ...(id ? {} : { conversationId }) });
    } else if (result?.conversation_id && result.conversation_id !== conversationId) {
      complete({ state: sent ? 'unconfirmed' : 'rejected', detail: 'Antigravity 返回了不同的会话 ID。' });
    } else {
      complete({ state: sent ? 'interrupted' : 'rejected', detail: explain(
        typeof result?.error === 'string' ? result.error + ' ' + diagnostic : diagnostic,
        result?.status === 'WAITING' ? '这轮正在等待输入，请回到原客户端查看。' : 'Antigravity CLI 未完成本轮回复。',
      ) });
    }
  });
  child.on('close', () => {
    clearTimeout(deadline);
    clearTimeout(stopTimer);
    clearTimeout(forceTimer);
    lines.close();
    const result = terminal ?? { state: sent ? 'unconfirmed' : 'rejected', detail: explain(diagnostic,
      sent ? 'Antigravity CLI 未返回本轮回执。' : 'Antigravity CLI 未能恢复原会话。') };
    accept(result);
    finish(result);
  });
  return { started, done, finishFromHistory(outcome: 'completed' | 'interrupted') {
    if (sent && id) complete({ state: outcome }, 0);
  } };
}
