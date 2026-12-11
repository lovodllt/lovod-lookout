import { closeSync, mkdirSync, openSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { limitedBytes, SyncError } from './syncProtocol.ts';
import type { SessionMeta } from './types.ts';

export function sessionMetaId(url: URL) {
  const match = /^\/api\/v2\/tasks\/([^/]+)\/meta$/.exec(url.pathname);
  if (!match) return;
  let id: string;
  try { id = decodeURIComponent(match[1]); }
  catch { throw new SyncError(400, '会话标识不正确。'); }
  if (url.search || id.length > 500 || /[\x00-\x1f]/.test(id)) throw new SyncError(400, '会话标识不正确。');
  return id;
}

function normalizePatch(value: unknown) {
  const invalid = new SyncError(400, '会话整理参数不正确。');
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw invalid;
  const patch: Record<string, true | string | string[] | null> = {};
  for (const [key, field] of Object.entries(value)) {
    if (key === 'pinned' || key === 'archived') {
      if (typeof field !== 'boolean') throw invalid;
      patch[key] = field || null;
    } else if (key === 'alias') {
      if (typeof field !== 'string' || field.trim().length > 80 || /[\x00-\x1f]/.test(field)) throw invalid;
      patch.alias = field.trim() || null;
    } else if (key === 'tags') {
      if (!Array.isArray(field) || field.length > 8) throw invalid;
      const tags = new Map<string, string>();
      for (const raw of field) {
        if (typeof raw !== 'string' || /[\x00-\x1f]/.test(raw)) throw invalid;
        const tag = raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim();
        if (!tag || tag.length > 16) throw invalid;
        if (!tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
      }
      patch.tags = tags.size ? [...tags.values()] : null;
    } else throw invalid;
  }
  return JSON.stringify(patch);
}

export async function readSessionPatch(request: IncomingMessage, origin: string) {
  if (request.method !== 'PATCH') throw new SyncError(405, '只支持 PATCH 请求。');
  const site = request.headers['sec-fetch-site'];
  if (request.headers.origin !== origin || (site !== undefined && site !== 'same-origin')
    || request.headers['x-agent-lookout-action'] !== 'board-session-meta') {
    throw new SyncError(403, '请在看板内整理会话。');
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new SyncError(415, '请使用 JSON 提交。');
  }
  const bytes = await limitedBytes(request.iterator({ destroyOnReturn: false }), 4096);
  let body: unknown;
  try { body = JSON.parse(bytes.toString('utf8')); }
  catch { throw new SyncError(400, '请求格式不正确。'); }
  return normalizePatch(body);
}

type Row = { id: string; data: string; updated_at: number };
function parse(row: Row): SessionMeta {
  return { ...JSON.parse(row.data), updatedAt: row.updated_at };
}

// The hub and collector share local|<id> when they use the same state directory.
// Remote tasks always use the device-qualified ID assigned by this hub.
export function createSessionMeta(statePath?: string) {
  const path = process.env.BOARD_SESSION_META_DB || join(statePath
    ? dirname(statePath) : fileURLToPath(new URL('../../logs/', import.meta.url)), 'session-meta.sqlite');
  let store: DatabaseSync | undefined;
  let version: number | undefined;
  function database() {
    if (store) return store;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    const db = new DatabaseSync(path);
    try {
      db.exec(`PRAGMA busy_timeout = 500;
        CREATE TABLE IF NOT EXISTS session_meta (
          id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL
        )`);
    } catch (error) { db.close(); throw error; }
    return store = db;
  }

  const revision = () => store?.prepare('PRAGMA data_version').get()?.data_version as number | undefined;
  return {
    // SQLite's data_version catches writes from the other process, even when the collector has a cached snapshot.
    changed() {
      try { return version !== revision(); }
      catch { return true; }
    },
    snapshot<T extends { id: string }>(tasks: T[], prefix = '') {
      try {
        const db = database();
        version = revision();
        const ids = tasks.map(task => prefix + task.id);
        const rows = db.prepare('SELECT * FROM session_meta WHERE id IN (SELECT value FROM json_each(?))')
          .all(JSON.stringify(ids)) as Row[];
        const byId = new Map(rows.map(row => [row.id, parse(row)]));
        return { capabilities: { sessionMeta: true }, tasks: tasks.map((task, index) => {
          const meta = byId.get(ids[index]);
          return meta ? { ...task, meta } : task;
        }) };
      } catch {
        // An unavailable metadata store must not stop collection or expose a broken write action.
        return { tasks, capabilities: { sessionMeta: false } };
      }
    },
    save(id: string, patch: string) {
      try {
        // Merge individual fields atomically. Keep the timestamp even on a full reset so old aliases stay cleared.
        const row = database().prepare(`INSERT INTO session_meta VALUES (?,json_patch('{}',?),?)
          ON CONFLICT(id) DO UPDATE SET data=json_patch(data,?), updated_at=max(updated_at+1,excluded.updated_at)
          RETURNING *`).get(id, patch, Date.now(), patch) as Row;
        return parse(row);
      } catch { throw new SyncError(503, '会话整理暂时无法保存，请稍后重试。'); }
    },
  };
}
