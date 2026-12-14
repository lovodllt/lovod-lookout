import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { SyncError } from './syncProtocol.ts';
import type { TeamProject, WorkspaceInfo } from './teamTypes.ts';

export const defaultProjectRoot = () => resolve(process.env.BOARD_PROJECTS_ROOT ||
  join(homedir(),'Documents','lovod-lookout','projects'));
const idPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const limit = 4 * 1024 * 1024;
const nameOK = (s:string) => /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_. ()-]{0,110}\.(md|txt|json|csv|log|png|jpg|jpeg|webp|pdf)$/iu.test(s)
  && !/^(con|aux|prn|nul|com\d|lpt\d)\./i.test(s) && Buffer.byteLength(s) <= 235;
const protectedFile = (s:string) => /^(?:agents|claude|gemini|copilot-instructions)\.md$/i.test(s);
const fingerprint = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex');

function folder(parent:string, name:string) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new SyncError(400,'项目标识无效。');
  const path = join(parent,name);
  if (!existsSync(path)) mkdirSync(path,{mode:0o700});
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(path) !== path) throw new SyncError(403,'共享目录不可用。');
  return path;
}

// Only generated indexes are replaced. Files in shared/ are always create-only.
function replace(path:string, text:string) {
  const temp = path+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(temp,text,{ mode:0o600,flag:'wx' });
    renameSync(temp,path);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}
export function workspaceId(p: TeamProject) { return p.workspaceKey || p.seriesId || p.id; }
function roster(p: TeamProject) {
  return [p.leader,...p.members].map(m => ({
    key:m.key, sessionId:m.id, device:m.device, tool:m.tool, title:m.title,
    role:m.key === 'L' ? '领导者，分工、指导、汇总' : p.currentTasks?.[m.key] || p.assignments[m.key] || '待命',
  }));
}
const stageNames = { planning:'拟定分工',review:'等待批准',running:'协作中',summary:'汇总中',delivered:'待验收',verified:'已验收',cancelled:'已停止' };
export function projectWorkspace(base: string) {
  const written = new Map<string,number>();
  function dirs(p:TeamProject) {
    if (!idPattern.test(p.id) || !idPattern.test(workspaceId(p)) || !isAbsolute(base))
      throw new SyncError(400,'项目目录配置错误。');
    mkdirSync(base,{recursive:true,mode:0o700});
    const root = folder(realpathSync(base),workspaceId(p));
    const shared = folder(root,'shared');
    const run = folder(folder(root,'runs'),p.id);
    return { root, shared, run };
  }
  function indexes(p:TeamProject) {
    const team = roster(p);
    const state = p.paused ? '已暂停' : stageNames[p.stage];
    const status = { id:p.id, title:p.title, goal:p.goal, sharedNotes:p.notes, stage:state, mode:p.policy?.mode,
      round:p.round, updatedAt:p.updatedAt, revision:p.revision, tasks:p.jobs.map(j=>({
        id:j.id, from:j.from, to:j.to, type:j.kind, round:j.round, state:j.state, trigger:j.trigger,
        createdAt:j.createdAt, finishedAt:j.finishedAt, note:j.note,
      })) };
    const results = p.jobs.filter(j=>j.state==='done' && j.result).map(j=>({
      id:j.id, author:j.to, replyTo:j.from, kind:j.kind, at:j.finishedAt, result:j.result,
    }));
    const plan = ['# '+p.title, '', state+' · '+(p.policy?.mode==='discuss'?'讨论':'执行'), '', p.goal,
      '', '## 成员和职责','',...team.map(m=>`- ${m.key} · ${m.title}（${m.device}）　${m.role}`),
      '', '## 共享资料','',p.notes || '暂无', '', '## 本轮交付','',
      ...results.filter(j=>['work','summary','followup'].includes(j.kind)).map(j=>`### ${j.author}\n\n${j.result}\n`)];
    return {
      'PROJECT.md':plan.join('\n')+'\n',
      'members.json':JSON.stringify(team,null,2)+'\n',
      'results.jsonl':results.map(r=>JSON.stringify(r)+'\n').join(''),
      'status.json':JSON.stringify(status,null,2)+'\n',
    };
  }
  // Derive these views from the same revision as the disk copy. Never follow a user-supplied path.
  function index(p:TeamProject,name:string) {
    const views=indexes(p);
    if (!Object.hasOwn(views,name)) throw new SyncError(400,'无效的记录名。');
    return views[name as keyof typeof views];
  }
  function publish(p:TeamProject) {
    const { root,run } = dirs(p);
    if (written.get(p.id) === p.revision && ['status.json','members.json','PROJECT.md','results.jsonl'].every(n=>existsSync(join(run,n))) && existsSync(join(root,'README.md'))) return root;
    for (const [name,text] of Object.entries(indexes(p))) replace(join(run,name),text);
    const readme=join(root,'README.md');
    if (!existsSync(readme)) writeFileSync(readme,[
      '# Lookout 共享项目', '', '初始项目 · '+p.title, '',
      '将代码、文档和交付物放在这个项目目录。跨设备分享的文件请放在 [shared/](./shared/) 的第一层。','',
      '在 [runs/](./runs/) 查看各轮记录。可在看板的“共享目录”中复制本轮路径。','',
      'runs/ 下每个目录对应一轮任务。PROJECT.md、members.json、status.json 和 results.jsonl 由看板自动更新。请勿手动编辑这些索引。','',
      '## 在其他设备访问', '',
      '打开看板的“协作 → 共享目录”。也可在已连接看板的电脑上，从 work/agent-board-preview 运行下列命令。', '',
      '- `node team.mjs list` 查看项目 ID。', '- `node team.mjs <项目ID> project` 阅读项目，换用 members、status、results 可分别读取通讯录、进度和回执。',
      '- `node team.mjs <项目ID> files` 列出文件，使用 read 文件名 查看文本，pull 文件名 本机路径 下载，push 本机路径 上传。',
      '- 默认连接本机桌面端口，没有端口记录时使用 4781。可设置 BOARD_TEAM_PORT 指定本机端口，BOARD_TEAM_SCOPE=desktop 访问桌面托管的项目。','',
      '共享资料供团队核对，不会自动执行。不要放入账号密钥或个人隐私。','',
    ].join('\n'),{mode:0o600,flag:'wx'});
    written.set(p.id,p.revision);
    return root;
  }
  function describe(p:TeamProject):WorkspaceInfo {
    const root = publish(p);
    const {shared,run}=dirs(p);
    const files = readdirSync(shared,{withFileTypes:true}).flatMap(entry=>{
      if (!entry.isFile() || !nameOK(entry.name) || protectedFile(entry.name)) return [];
      const file = lstatSync(join(shared,entry.name),{throwIfNoEntry:false});
      if (!file?.isFile() || file.nlink !== 1) return [];
      return [{name:entry.name,bytes:file.size,updatedAt:Math.round(file.mtimeMs)}];
    }).sort((a,b)=>b.updatedAt-a.updatedAt);
    return {root,run,files,members:roster(p),maxBytes:limit};
  }
  function read(p:TeamProject,name:string) {
    if (!nameOK(name) || protectedFile(name)) throw new SyncError(400,'无效共享文件名。');
    const path = join(dirs(p).shared,name);
    const info = lstatSync(path,{throwIfNoEntry:false});
    if (!info?.isFile() || info.nlink !== 1 || realpathSync(path) !== path) throw new SyncError(404,'共享文件不可用。');
    const fd = openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (stat.ino !== info.ino || stat.dev !== info.dev || !stat.isFile() || stat.nlink !== 1)
        throw new SyncError(409,'共享文件发生变化。');
      if (stat.size > limit) throw new SyncError(413,'文件超过 4 MiB，请在托管端查看。');
      return readFileSync(fd);
    } finally { closeSync(fd); }
  }
  function put(p:TeamProject,name:string,data:Buffer) {
    if (!nameOK(name) || protectedFile(name)) throw new SyncError(400,'请使用普通文件名和支持的文件类型。');
    if (data.length > limit) throw new SyncError(413,'共享文件最大 4 MiB。');
    const path = join(dirs(p).shared,name);
    try { writeFileSync(path,data,{mode:0o600,flag:'wx'}); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (!read(p,name).equals(data)) throw new SyncError(409,'同名文件已存在，请更换文件名。');
    }
    return {name,bytes:data.length,sha256:fingerprint(data)};
  }
  function download(p:TeamProject,name:string) {
    const data=read(p,name);
    return {name,bytes:data.length,sha256:fingerprint(data),base64:data.toString('base64')};
  }
  return {publish,describe,index,read,put,download};
}
