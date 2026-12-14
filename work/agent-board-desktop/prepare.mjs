import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookoutBuild } from '../agent-board-preview/buildInfo.mjs';

const desktop = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(desktop, '../..');
const web = join(root, 'work/agent-board-web');
const backend = join(root, 'work/agent-board-preview');
const requireWeb = createRequire(join(web, 'package.json'));
const { build } = requireWeb('esbuild');
if (!process.argv[2]) throw new Error('用法: node prepare.mjs <app 暂存目录>');
const destination = resolve(process.argv[2]);
const workers = join(destination, 'work/agent-board-preview');
await mkdir(workers, { recursive: true });

await build({
  absWorkingDir: backend,
  entryPoints: ['server.ts', 'collector.ts', 'syncAgent.ts'],
  outdir: workers,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  bundle: true,
  define: { 'process.env.LOOKOUT_BUILD': JSON.stringify(lookoutBuild() ?? '') },
  packages: 'external',
  legalComments: 'inline',
  logLevel: 'warning',
});
await build({
  entryPoints: [join(desktop, 'desktopBoard.mjs')], outfile: join(destination, 'desktopBoard.mjs'),
  platform: 'node', format: 'esm', target: 'node24', bundle: true, packages: 'external',
});
await Promise.all([
  ...['package.json', 'main.mjs', 'snapshotFetch.mjs', 'dictation.mjs', 'dictation-preload.cjs', 'windows-dictation.cs', 'windows-dictation.ps1',
    'linuxDictation.mjs', 'failureAcknowledgements.mjs', 'sessionDrafts.mjs', 'desktopNotices.mjs', 'sessionNotices.mjs',
    'sync-preload.cjs', 'sync.html', 'sync.css', 'sync.js'].map(name => cp(join(desktop, name), join(destination, name))),
  cp(join(web, 'public/board-192.png'), join(destination, 'board-192.png')),
  cp(join(web, 'dist'), join(destination, 'work/agent-board-web/dist'), { recursive: true }),
  cp(join(backend, 'node_modules/ws'), join(workers, 'node_modules/ws'), { recursive: true }),
  cp(join(backend, 'team.mjs'), join(workers, 'team.mjs')),
  cp(join(backend, 'statuslineQuotaBridge.mjs'), join(workers, 'statuslineQuotaBridge.mjs')),
  cp(join(root, 'work/agent-lookout/LICENSE'), join(destination, 'AGENT-LOOKOUT-LICENSE')),
]);

if (process.platform === 'win32') {
  const output = join(destination, 'windows-dictation.exe');
  const compiler = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', `/out:${output}`,
    join(desktop, 'windows-dictation.cs')], { stdio: 'inherit', windowsHide: true });
}
