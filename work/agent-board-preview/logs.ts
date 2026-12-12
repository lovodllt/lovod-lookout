import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import * as zlib from 'node:zlib';
import { nodeIo, type ReadOnlyIo } from '../agent-lookout/src/collector/files/readOnlyIo.ts';
import { appHomeFor } from '../agent-lookout/src/collector/adapters/antigravity/app/index.ts';
import { CODEX_HOME_ENV, CODEX_OWN_HOME_ENV } from '../agent-lookout/src/collector/adapters/codex/index.ts';
import { createRolloutReader, parseCodexTime, readMetaLine, type RolloutMeta } from '../agent-lookout/src/collector/adapters/codex/rolloutFile.ts';
import { createRolloutFinder, threadIdOfRollout } from '../agent-lookout/src/collector/adapters/codex/rollouts.ts';
import { createSessionIndexReader } from '../agent-lookout/src/collector/adapters/codex/sessionIndex.ts';
import { lastActivity } from '../agent-lookout/src/collector/adapters/codex/toSession.ts';
import { isCodexSessionSource, mapCodexSurface } from '../agent-lookout/src/core/mapping/codexMapping.ts';
import { deepseekHarnessSessionsDirFor } from '../agent-lookout/src/collector/adapters/deepseek-harness/home.ts';
import { frameAt, FRAME_TEXT_MAX, zstdOf } from '../agent-lookout/src/collector/adapters/deepseek-harness/zstdFrames.ts';
import { sessionIdOf } from '../agent-lookout/src/collector/adapters/deepseek-harness/toSession.ts';
import { geminiCliSessionId } from '../agent-lookout/src/collector/adapters/gemini-cli/toSession.ts';
import { geminiCliFolder, geminiCliSeatbeltFolder } from '../agent-lookout/src/collector/adapters/gemini-cli/index.ts';
import type { Session, SourceId } from '../agent-lookout/src/core/sessions/session.ts';
import { plausibleTime } from '../agent-lookout/src/core/time.ts';
import { parseAntigravity, parseClaude, parseCodex, parseDsh, parseGeminiCli } from './activities.ts';
import { antigravityAppStates, applyAntigravityAppActivity, usableAntigravityTitle } from './antigravityAppState.ts';
import { createCodexAttachmentReader } from './codexAttachments.ts';
import { readConversationLog, scanLogLines } from './conversationHistory.ts';
import { HISTORY_AVAILABLE_MS } from './sessionVisibility.ts';
import { display, stripContext, time } from './traceFields.ts';
import { newStats, type Activity, type BoardSession } from './types.ts';

export const TAIL_BYTES = 2 * 1024 * 1024;
const CONVERSATION_TAIL_BYTES = 24 * 1024 * 1024;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const decoder = zstdOf(zlib);
const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const logName = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
const empty = (truncated = false): Activity => ({ depth: 'session-only', stats: newStats(), steps: [], truncated });

export async function decodeDshTail(bytes: Buffer, fromStart: boolean, budget = TAIL_BYTES) {
  if (!decoder) return { text: '', truncated: bytes.length > 0 };
  const frames: { start: number; end: number; size: number | null }[] = [];
  let start = bytes.indexOf(magic);
  let skipped = !fromStart || start !== 0;
  while (start >= 0) {
    const frame = frameAt(bytes, start);
    if (frame.kind !== 'frame') { skipped = true; start = bytes.indexOf(magic, start + 1); continue; }
    frames.push({ start, end: frame.end, size: frame.contentSize });
    if (frame.end === bytes.length) break;
    const next = bytes.indexOf(magic, frame.end);
    if (next !== frame.end) skipped = true;
    start = next;
  }
  const parts: Buffer[] = [];
  let length = 0;
  for (const frame of frames.reverse()) {
    if (length >= budget) { skipped = true; break; }
    if ((frame.size ?? 0) > FRAME_TEXT_MAX) { skipped = true; break; }
    try {
      const decoded = await decoder.frame(bytes.subarray(frame.start, frame.end), FRAME_TEXT_MAX);
      const keep = decoded.subarray(Math.max(0, decoded.length - (budget - length)));
      skipped ||= keep.length < decoded.length;
      parts.unshift(keep);
      length += keep.length;
    } catch { skipped = true; break; }
  }
  return { text: Buffer.concat(parts).toString('utf8'), truncated: skipped };
}

type Cached = { key: string; result: Promise<Activity> };
type Extra = { source: SourceId; id: string; path: string; updatedAt: number };
const parsers = { codex: parseCodex, 'claude-code': parseClaude, 'gemini-cli': parseGeminiCli, 'antigravity-cli': parseAntigravity, 'antigravity-app': parseAntigravity, 'deepseek-harness': parseDsh } as const;

// Several Codex clients share the vscode source. Prefer a known launcher when available.
export function codexSurface(meta: RolloutMeta): Session['surface'] {
  if (meta.originator === 'codex_work_desktop') return 'desktop';
  if (meta.source === 'vscode' && meta.originator === 'codex_cli_rs') return 'terminal';
  return mapCodexSurface(meta.source, meta.originator);
}

export function createLogReader(env: NodeJS.ProcessEnv) {
  const files = new Map<string, string>();
  const rolloutWrites = new Map<string, number>();
  const geminiByPath = new Map<string, { ino: number; id: string }>();
  const cache = new Map<string, Cached>();
  const headers = new Map<string, Promise<BoardSession | undefined>>();
  const home = homedir();
  const appHome = appHomeFor(env, home);
  const appBrain = join(appHome, 'brain');
  let appStates: ReturnType<typeof antigravityAppStates> = new Map();
  const cliBrain = join(resolve(env.AGENT_LOOKOUT_ANTIGRAVITY_HOME?.trim() || join(home, '.gemini', 'antigravity-cli')), 'brain');
  const codexHome = resolve(env[CODEX_HOME_ENV]?.trim() || env[CODEX_OWN_HOME_ENV]?.trim() || join(home, '.codex'));
  const codexIndex = createSessionIndexReader(join(codexHome, 'session_index.jsonl'), nodeIo);
  const codexAttachments = createCodexAttachmentReader(codexHome, codexIndex.names);
  const codexHistory = createRolloutReader(nodeIo);
  const rollouts = createRolloutFinder({ sessionsDir: join(codexHome, 'sessions'), io: {
    ...nodeIo, async readdir(path) { return [...new Set((await nodeIo.readdir(path)).map(name => name.replace(/\.jsonl\.zst$/, '.jsonl')))]; },
  } });
  const geminiHome = geminiCliFolder(env, home).dir;
  const seatbeltGeminiHome = geminiCliSeatbeltFolder(env, home);
  const claudeRoot = resolve(env.AGENT_LOOKOUT_CLAUDE_HOME?.trim() || env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'), 'projects');
  const dshRoot = deepseekHarnessSessionsDirFor(env, home);
  let extras: Extra[] = [];
  let lastScan = -Infinity;

  const io: ReadOnlyIo = {
    ...nodeIo,
    async openRegular(path) {
      const file = await nodeIo.openRegular(path);
      const name = basename(path);
      const codexId = threadIdOfRollout(name);
      if (codexId) {
        const id = 'codex:' + codexId;
        await codexAttachments.remember(path, codexId, file);
        if (files.get(id) === path || file.info.mtimeMs >= (rolloutWrites.get(id) ?? -Infinity)) {
          rolloutWrites.set(id, file.info.mtimeMs);
          files.set(id, path);
        }
      }
      else if (logName.test(name)) files.set(sessionIdOf(basename(dirname(path))), path);
      else if (name.startsWith('session-') && name.endsWith('.jsonl') && basename(dirname(path)) === 'chats') {
        const known = geminiByPath.get(path);
        if (known?.ino !== file.info.ino) {
          try {
            const first = Buffer.from(await file.read(0, Math.min(8192, file.info.size))).toString('utf8').split('\n', 1)[0];
            const parsed = JSON.parse(first);
            if (typeof parsed.sessionId === 'string') {
              const slug = basename(dirname(dirname(path)));
              const id = geminiCliSessionId(slug, parsed.sessionId);
              geminiByPath.set(path, { ino: file.info.ino, id });
              files.set(id, path);
              files.set(geminiCliSessionId(slug, parsed.sessionId, true), path);
            }
          } catch {}
        }
      }
      return file;
    },
  };

  async function locate(session: Session): Promise<string | undefined> {
    if (session.source === 'antigravity-cli' || session.source === 'antigravity-app') {
      const id = session.id.slice(session.source.length + 1);
      if (!UUID.test(id)) return;
      const folder = join(session.source === 'antigravity-cli' ? cliBrain : appBrain, id, '.system_generated', 'logs');
      const [full, compact] = await Promise.all(['transcript_full.jsonl', 'transcript.jsonl'].map(async name => {
        const path = join(folder, name);
        const info = await nodeIo.lstat(path).catch(() => undefined);
        return info?.kind === 'file' && info.size ? { path, info } : undefined;
      }));
      return full && (!compact || full.info.mtimeMs + 500 >= compact.info.mtimeMs) ? full.path : compact?.path;
    }
    return files.get(session.id);
  }

  async function readTranscript(session: Session, conversationUsers?: number | null): Promise<Activity> {
    const parser = parsers[session.source as keyof typeof parsers];
    const path = parser ? await locate(session) : undefined;
    if (!path) return empty();
    const info = await nodeIo.lstat(path).catch(error => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    });
    if (info?.kind !== 'file') return empty();
    const key = `${path}:${info.ino}:${info.mtimeMs}:${info.size}`;
    const cacheId = conversationUsers === undefined ? session.id : session.id + ':conversation:' + (conversationUsers ?? 'all');
    const previous = cache.get(cacheId);
    if (previous?.key === key) return previous.result;
    const result = (async () => {
      const file = await nodeIo.openRegular(path);
      try {
        const readTail = async (limit: number) => {
          const offset = Math.max(0, file.info.size - limit);
          const startsAtLine = !offset || (await file.read(offset - 1, 1))[0] === 0x0a;
          const bytes = Buffer.from(await file.read(offset, file.info.size - offset));
          if (/\.zst(?:d)?$/.test(path)) {
            const tail = await decodeDshTail(bytes, offset === 0, limit);
            return { activity: parser!(tail.text, tail.truncated, conversationUsers), clipped: tail.truncated };
          }
          const boundary = startsAtLine ? -1 : bytes.indexOf(0x0a);
          const text = !startsAtLine && boundary < 0 ? '' : bytes.subarray(boundary + 1).toString('utf8');
          return { activity: parser!(text, offset > 0, conversationUsers), clipped: offset > 0 };
        };
        if (conversationUsers === null) {
          const result = await readConversationLog(file, session.source, /\.zst(?:d)?$/.test(path));
          return { ...parser!(result.text, result.clipped, null), conversationClipped: result.clipped };
        }
        let result = await readTail(TAIL_BYTES);
        if (conversationUsers === undefined) return result.activity;
        const hasEnough = () => (result.activity.conversation ?? []).filter(message => message.role === 'user').length >= conversationUsers;
        if (result.clipped && !hasEnough()) result = await readTail(CONVERSATION_TAIL_BYTES);
        if (result.clipped && !hasEnough()) {
          const full = await readConversationLog(file, session.source, /\.zst(?:d)?$/.test(path));
          result = { activity: parser!(full.text, full.clipped, conversationUsers), clipped: full.clipped };
        }
        return { ...result.activity, conversationClipped: result.clipped };
      } finally { await file.close(); }
    })();
    cache.delete(cacheId);
    cache.set(cacheId, { key, result });
    if (conversationUsers === null) {
      const full = [...cache.keys()].filter(id => id.endsWith(':conversation:all'));
      for (const id of full.slice(0, -2)) cache.delete(id);
    }
    while (cache.size > 65) cache.delete(cache.keys().next().value!);
    try { return await result; } catch (error) { if (cache.get(cacheId)?.result === result) cache.delete(cacheId); throw error; }
  }

  async function dirs(parent: string, limit: number) {
    return (await readdir(parent, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).slice(0, limit).map(entry => entry.name);
  }
  async function info(path: string, source: SourceId, id: string): Promise<Extra | undefined> {
    const stat = await nodeIo.lstat(path).catch(() => undefined);
    if (stat?.kind === 'file') return { path, source, id, updatedAt: Math.floor(stat.mtimeMs) };
  }
  async function scan() {
    const entries: Extra[] = [];
    const now = Date.now();
    const cutoff = now - HISTORY_AVAILABLE_MS;
    const recentRollouts = await rollouts.all(now);
    for (let start = 0; start < recentRollouts.length; start += 40) {
      const batch = await Promise.all(recentRollouts.slice(start, start + 40).map(({ path, threadId }) =>
        info(path, 'codex', `codex:${threadId}`).then(entry => entry ?? info(path + '.zst', 'codex', `codex:${threadId}`))));
      const recent = batch.filter((entry): entry is Extra => !!entry && entry.updatedAt >= cutoff);
      await Promise.all(recent.filter(entry => entry.path.endsWith('.jsonl')).map(entry =>
        codexAttachments.inspect(entry.path, entry.id.slice('codex:'.length))));
      entries.push(...recent);
    }
    for (const [source, brain] of [['antigravity-app', appBrain], ['antigravity-cli', cliBrain]] as const) {
      for (const id of (await dirs(brain, 600)).filter(name => UUID.test(name))) {
        const dir = join(brain, id, '.system_generated', 'logs');
        const files = await Promise.all(['transcript_full.jsonl', 'transcript.jsonl'].map(file => info(join(dir, file), source, `${source}:${id}`)));
        for (const entry of files) if (entry && entry.updatedAt >= cutoff) entries.push(entry);
      }
    }
    for (const [root, seatbelt] of [[geminiHome, false], [seatbeltGeminiHome, true]] as const) {
      if (!root) continue;
      for (const slug of await dirs(join(root, 'tmp'), 300)) {
        const chatDir = join(root, 'tmp', slug, 'chats');
        for (const name of (await readdir(chatDir).catch(() => [])).filter(name => /^session-[\w-]+\.jsonl$/.test(name)).slice(0, 800)) {
          const path = join(chatDir, name);
          const entry = await info(path, 'gemini-cli', '');
          if (!entry || entry.updatedAt < cutoff) continue;
          try {
            const file = await nodeIo.openRegular(path);
            try {
              let cached = geminiByPath.get(path);
              if (cached?.ino !== file.info.ino) {
                const head = Buffer.from(await file.read(0, Math.min(8192, file.info.size))).toString('utf8').split('\n', 1)[0];
                const header = JSON.parse(head);
                if (typeof header.sessionId !== 'string') continue;
                cached = { ino: file.info.ino, id: geminiCliSessionId(slug, header.sessionId) };
                geminiByPath.set(path, cached);
              }
              const sessionId = cached?.id;
              if (sessionId) entries.push({ ...entry, id: sessionId + (seatbelt ? '.seatbelt' : '') });
            } finally { await file.close(); }
          } catch {}
        }
      }
    }
    for (const project of await dirs(claudeRoot, 300)) {
      const parent = join(claudeRoot, project);
      const names = await readdir(parent).catch(() => []);
      for (const name of names.slice(0, 800)) {
        if (!name.endsWith('.jsonl') || !UUID.test(name.slice(0, -6))) continue;
        const found = await info(join(parent, name), 'claude-code', `claude-code:${name.slice(0, -6)}`);
        if (found) entries.push(found);
      }
    }
    for (const project of await dirs(dshRoot, 240)) {
      const parent = join(dshRoot, project);
      for (const name of (await dirs(parent, 500)).filter(folder => folder.includes('session-'))) {
        const dir = join(parent, name);
        const logs = (await readdir(dir).catch(() => [])).filter(log => logName.test(log));
        const choices = (await Promise.all(logs.map(log => info(join(dir, log), 'deepseek-harness', sessionIdOf(name))))).filter((entry): entry is Extra => !!entry);
        choices.sort((left, right) => (Number(logName.exec(basename(right.path))?.[1]) || 0) - (Number(logName.exec(basename(left.path))?.[1]) || 0) || right.updatedAt - left.updatedAt);
        if (choices[0] && Number(logName.exec(basename(choices[0].path))?.[1] ?? '4') <= 4) entries.push(choices[0]);
      }
    }
    const ordered = entries.sort((left, right) => right.updatedAt - left.updatedAt);
    return [...new Map([...ordered].reverse().map(entry => [entry.id, entry])).values()].sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async function readArchivedCodex(path: string) {
    const now = Date.now();
    if (!path.endsWith('.zst')) {
      const info = await nodeIo.lstat(path);
      if (info.kind !== 'file') return;
      const state = await codexHistory.read(path, info);
      return { meta: state.meta, at: lastActivity(state, now) };
    }

    const file = await nodeIo.openRegular(path);
    try {
      let meta: RolloutMeta | null = null;
      let at: number | null = null;
      // Codex writes the timestamp first. Avoid parsing large tool payloads.
      await scanLogLines(file, true, line => {
        if (!line.trimEnd().endsWith('}')) return;
        meta ??= readMetaLine(line);
        at = plausibleTime(parseCodexTime(/^\s*\{\s*"timestamp"\s*:\s*"([^"]{1,64})"/.exec(line)?.[1]), now) ?? at;
      });
      return { meta, at };
    } finally { await file.close(); }
  }

  async function archived(entry: Extra): Promise<BoardSession | undefined> {
    const key = `${entry.path}:${entry.updatedAt}`;
    const known = headers.get(key);
    if (known) return known;
    const result = (async () => {
      let cwd: string | null = null;
      let startedAt: number | null = null;
      let title: string | undefined;
      let surface: Session['surface'] = 'unknown';
      let codexIde: boolean | undefined;
      let activityAt = entry.updatedAt;
      if (entry.source === 'codex') {
        const record = await readArchivedCodex(entry.path).catch(() => undefined);
        if (!record?.meta || record.at === null || !isCodexSessionSource(record.meta.source, record.meta)) return;
        const { meta, at } = record;
        // File mtime is only for discovery. Touching or restoring a rollout is not a new chat event.
        activityAt = at;
        cwd = display(meta.cwd, 900) ?? null;
        startedAt = parseCodexTime(meta.timestamp);
        surface = codexSurface(meta);
        codexIde = meta.originator === 'codex_vscode';
        title = (await codexIndex.names()).get(entry.id.slice('codex:'.length));
      } else try {
        const file = await nodeIo.openRegular(entry.path);
        try {
          const bytes = Buffer.from(await file.read(0, Math.min(file.info.size, 32768)));
          let head = bytes.toString('utf8');
          if (/\.zst(?:d)?$/.test(entry.path)) {
            const frame = frameAt(bytes, 0);
            head = frame.kind === 'frame' && decoder ? (await decoder.frame(bytes.subarray(0, frame.end), 256 * 1024)).toString('utf8') : '';
          }
          for (const line of head.split('\n').slice(0, 24)) {
            let row;
            try { row = JSON.parse(line); } catch { continue; }
            cwd ??= display(row.cwd, 900) ?? null;
            startedAt ??= time(row.createdAt ?? row.timestamp ?? row.created_at ?? row.startTime) ?? null;
            if (row.type === 'USER_INPUT' && typeof row.content === 'string') title ??= display(stripContext(row.content), 110);
            if (row.type === 'user' && typeof row.message?.content === 'string') title ??= display(row.message.content, 110);
            if (entry.source === 'gemini-cli') title ??= display(row.title ?? row.$set?.title, 110);
          }
        } finally { await file.close(); }
      } catch {}
      const project = cwd ? basename(cwd) : null;
      const fallback: Partial<Record<SourceId, string>> = { codex: 'GPT 历史会话', 'gemini-cli': 'Gemini CLI 历史会话', 'claude-code': 'Claude Code 历史会话', 'deepseek-harness': 'DSH 历史会话' };
      return { source: entry.source, id: entry.id, name: title ?? project ?? fallback[entry.source] ?? 'Antigravity 历史会话', status: 'unknown', surface, codexIde, startedAt, lastWriteAt: activityAt, statusSince: null, cwd, project, links: {}, stale: true } satisfies BoardSession;
    })();
    headers.set(key, result);
    while (headers.size > 130) headers.delete(headers.keys().next().value!);
    return result;
  }

  async function supplement(discovered: Session[]) {
    if (Date.now() - lastScan > 60_000) { extras = await scan(); lastScan = Date.now(); }
    const known = new Set(discovered.map(session => session.id));
    const attached = (await codexAttachments.current()).filter(({ session }) => !known.has(session.id));
    for (const { session, path } of attached) {
      files.set(session.id, path);
      known.add(session.id);
    }
    const recent = Date.now() - HISTORY_AVAILABLE_MS;
    const selected = extras.filter(entry => entry.updatedAt >= recent && !known.has(entry.id)).slice(0, 100);
    for (const entry of selected) files.set(entry.id, entry.path);
    const codexPaths = new Set(selected.filter(entry => entry.source === 'codex').map(entry => entry.path));
    appStates = antigravityAppStates(appHome, discovered);
    const normalized = await Promise.all([...discovered, ...attached.map(({ session }) => session)].map(async session => {
      if (session.source === 'antigravity-app') {
        const state = appStates.get(session.id);
        let name = usableAntigravityTitle(session.name) ?? state?.title;
        if (!name) {
          const path = await locate(session);
          if (path) name = usableAntigravityTitle((await archived({ source: session.source, id: session.id, path,
            updatedAt: session.lastWriteAt ?? 0 }))?.name);
        }
        return { ...session, name: name ?? 'Antigravity 会话', status: state?.status ?? session.status,
          statusSince: state?.status && state.status !== session.status ? state.at ?? session.statusSince : session.statusSince };
      }
      const path = session.source === 'codex' ? files.get(session.id) : undefined;
      if (!path) return session;
      codexPaths.add(path);
      // Windows can keep an open rollout's modification time stale while appending new events.
      const record = await readArchivedCodex(path).catch(() => undefined);
      const lastWriteAt = record?.at != null && record.at > (session.lastWriteAt ?? 0) ? record.at : session.lastWriteAt;
      const surface = session.surface === 'vscode' && record?.meta ? codexSurface(record.meta) : session.surface;
      return { ...session, lastWriteAt, surface: surface === 'unknown' ? session.surface : surface,
        codexIde: record?.meta?.originator === 'codex_vscode' };
    }));
    const history = await Promise.all(selected.map(archived));
    codexHistory.keepOnly(codexPaths);
    return [...normalized, ...history.filter((entry): entry is BoardSession => !!entry && (entry.lastWriteAt ?? 0) >= recent)];
  }

  function sessionId(session: Session) {
    const id = session.id.slice(session.id.indexOf(':') + 1);
    if (session.source === 'gemini-cli') return id.split('.', 1)[0];
    const file = session.source === 'deepseek-harness' ? files.get(session.id) : undefined;
    return file ? basename(dirname(file)) : id;
  }

  return {
    io, supplement, sessionId,
    async read(session: Session, conversationUsers?: number | null) {
      return applyAntigravityAppActivity(await readTranscript(session, conversationUsers), appStates.get(session.id));
    },
  };
}
