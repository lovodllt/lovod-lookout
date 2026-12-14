#!/usr/bin/env node
// Uses only an already connected loopback board. Never reads or transmits pairing credentials.
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';

const usage = 'node team.mjs list  或  node team.mjs <项目 ID> status|members|results|project|files|read <文件名>|pull <文件名> <保存路径>|push <路径> [文件名]';
const hash = data => createHash('sha256').update(data).digest('hex');
const print = obj => console.log(JSON.stringify(obj,null,2));

function address() {
  let port=Number(process.env.BOARD_TEAM_PORT);
  if (!process.env.BOARD_TEAM_PORT) {
    const config=process.env.APPDATA || process.env.XDG_CONFIG_HOME || join(homedir(),'.config');
    try { port=JSON.parse(readFileSync(join(config,'lovod-lookout','desktop-port.json'),'utf8')).port; }
    catch { port=4781; }
  }
  if (!Number.isInteger(port) || port<1024 || port>65535) throw new Error('请检查 BOARD_TEAM_PORT。');
  return 'http://127.0.0.1:'+port;
}
async function request(path,body) {
  const origin=address();
  const prefix=process.env.BOARD_TEAM_SCOPE==='desktop'?'/api/v2/teams':'/api/v2/delegations/teams';
  const res=await fetch(origin+prefix+path,{redirect:'error',signal:AbortSignal.timeout(30000),
    ...(body && {method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Agent-Lookout-Action':'board-delegation'},
      body:JSON.stringify(body)})});
  const data=await res.json();
  if (!res.ok) throw new Error(data.error || '看板请求失败 '+res.status);
  return data;
}
async function run([id,cmd,file,destination]) {
  if (id==='list') {
    const data=await request('');
    if (!data.sharedWorkspace) throw new Error('当前托管端尚不支持共享项目。');
    return print(data.projects.map(({id,title,stage,workspace})=>({id,title,stage,workspace})));
  }
  if (!id || id==='--help') return console.log(usage);
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error(usage);
  const path='/'+id+'/workspace';
  const views={status:'status.json',project:'PROJECT.md',members:'members.json',results:'results.jsonl'};
  if (Object.hasOwn(views,cmd)) return process.stdout.write((await request(path+'?index='+views[cmd])).text);
  if (cmd==='files') return print((await request(path)).files);
  if (!file) throw new Error(usage);
  if (cmd==='push') {
    const stat=lstatSync(file);
    if (!stat.isFile() || stat.size>4194304) throw new Error('仅支持不超过 4 MiB 的普通文件。');
    const fd=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let bytes;
    try {
      const actual=fstatSync(fd);
      if (actual.dev!==stat.dev || actual.ino!==stat.ino || !actual.isFile()) throw new Error('源文件已变化。');
      bytes=readFileSync(fd);
    } finally { closeSync(fd); }
    const result=await request(path,{name:destination || basename(file),base64:bytes.toString('base64')});
    if (result.sha256!==hash(bytes)) throw new Error('上传校验失败。');
    return print(result);
  }
  if (cmd==='read' || (cmd==='pull' && destination)) {
    if (cmd==='read' && !/\.(md|json|log|txt|csv)$/i.test(file)) throw new Error('二进制文件请使用 pull。');
    const data=await request(path+'?file='+encodeURIComponent(file));
    const bytes=Buffer.from(data.base64,'base64');
    if (data.sha256!==hash(bytes)) throw new Error('下载校验失败。');
    if (cmd==='read') return process.stdout.write(bytes);
    writeFileSync(destination,bytes,{flag:'wx',mode:0o600});
    return print({file:destination,sha256:data.sha256});
  }
  throw new Error(usage);
}
run(process.argv.slice(2)).catch(e=>{ console.error(e.message); process.exitCode=1; });
