import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function lookoutBuild() {
  if (process.env.LOOKOUT_BUILD) return process.env.LOOKOUT_BUILD;
  try {
    const stamp = readFileSync(new URL('./lookout-build.txt', import.meta.url), 'utf8').trim();
    if (stamp) return stamp;
  } catch { /* The stamp is included in the standalone connector. */ }
  let version, revision;
  try {
    version = JSON.parse(readFileSync(new URL('../agent-board-desktop/package.json', import.meta.url), 'utf8')).version;
  } catch { /* A standalone connector may omit the desktop package. */ }
  try {
    revision = execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], {
      cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { /* Packaged files may be outside a Git checkout. */ }
  return [version, revision].filter(Boolean).join(' · ') || undefined;
}
