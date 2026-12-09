import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { threadIdOfLock } from '../agent-lookout/src/collector/adapters/codex/writerLocks.ts';
import type { Session } from '../agent-lookout/src/core/sessions/session.ts';
import { WRITE_TIME_STEP_MS } from '../agent-lookout/src/core/time.ts';

type LockDirectories = { codex: string; antigravity: string };
const conversationId = /^antigravity-cli:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

export function activeLinuxLocks(text: string): Set<string> {
  const locks = new Set<string>();
  for (const line of text.split('\n')) {
    const match = /^\s*\d+:\s+\S+\s+\S+\s+\S+\s+-?\d+\s+([\da-f]+):([\da-f]+):(\d+)\s/i.exec(line);
    if (!match) continue;
    const major = BigInt('0x' + match[1]);
    const minor = BigInt('0x' + match[2]);
    // Linux dev_t puts the higher major and minor bits outside the low 20 bits.
    const device = (minor & 0xffn) | ((major & 0xfffn) << 8n) | ((minor >> 8n) << 20n) | ((major >> 12n) << 44n);
    locks.add(`${device}:${match[3]}`);
  }
  return locks;
}

function sessionLockPath(session: Session, directories: LockDirectories, now: number): string | undefined {
  if (session.source === 'codex' && session.surface === 'terminal' && session.status === 'working' && session.alive !== true) {
    const name = session.id.slice('codex:'.length) + '.lock';
    if (threadIdOfLock(name)) return join(directories.codex, name);
  }
  if (session.source === 'antigravity-cli' && (session.status === 'working' || session.status === 'needs-you')) {
    const id = conversationId.exec(session.id)?.[1];
    // Let a newly opened session finish acquiring its presence lock.
    if (id && session.lastWriteAt !== null && now - session.lastWriteAt > WRITE_TIME_STEP_MS) {
      return join(directories.antigravity, id + '.lock');
    }
  }
}

export async function settleLinuxSessionLocks(sessions: Session[], directories: LockDirectories, now = Date.now()): Promise<Session[]> {
  if (process.platform !== 'linux') return sessions;
  const files = await Promise.all(sessions.map(async session => {
    const path = sessionLockPath(session, directories, now);
    if (!path) return;
    const info = await lstat(path, { bigint: true }).catch(() => undefined);
    if (info?.isFile()) return `${info.dev}:${info.ino}`;
  }));
  if (!files.some(Boolean)) return sessions;
  // These lock files can remain after exit. Read the kernel table without opening them.
  const table = await readFile('/proc/locks', 'utf8').catch(() => undefined);
  if (table === undefined) return sessions;
  const held = activeLinuxLocks(table);
  if (table.trim() && !held.size) return sessions;
  return sessions.map<Session>((session, index) => {
    const file = files[index];
    if (!file || held.has(file)) return session;
    return { ...session, status: 'finished', alive: false, statusSince: session.lastWriteAt ?? session.statusSince };
  });
}
