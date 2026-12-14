import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { imageReceiver, imageSender } from './imageRelay.ts';

test('large images stay in order, wait for each acknowledgement and retain exact bytes', () => {
  const frames: any[] = [];
  const send = imageSender(part => frames.push(part));
  const read = imageReceiver();
  const reply = {status:200,type:'image/png',body:randomBytes(2_600_001).toString('base64')};
  assert.equal(send.start('1',reply),true);
  assert.equal(frames.length,1);
  send.next('1',0);
  let result;
  while (frames.length) {
    assert.equal(frames.length,1);
    result = read(frames.shift());
    if (typeof result === 'number') send.next('1',result);
  }
  assert.deepEqual(result,reply);
  send.next('1',reply.body.length);
  assert.equal(frames.length,0);
  assert.equal(send.start('2',{...reply,type:'application/json'}),false);
  assert.equal(send.start('2',{...reply,body:'YQ=='}),false);
  send.close();
});
test('a reader rejects oversized or misordered data and never mixes requests',()=>{
  const frames:any[]=[];
  const send=imageSender(part=>frames.push(part));
  const reply={status:200,type:'image/png',body:'a'.repeat(200_000)};
  for (let i=0;i<4;i++) assert.equal(send.start(String(i),reply),true);
  assert.equal(send.start('5',reply),'busy');
  const read=imageReceiver();
  assert.equal(read({...frames[0],size:150_000_000}),undefined);
  assert.equal(read({...frames[0],offset:1}),undefined);
  assert.equal(read({...frames[0],mime:'text/html'}),undefined);
  assert.equal(typeof read(frames[0]),'number');
  assert.equal(read(frames[0]),undefined);
  send.close();send.next('0',128*1024);assert.equal(frames.length,4);
});

test('real hub and connector relay two large files and ordinary chat concurrently', {timeout:20_000}, async t=>{
  const {createServer}=await import('node:http');
  const {once}=await import('node:events');
  const {spawn}=await import('node:child_process');
  const {tmpdir}=await import('node:os');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {join}=await import('node:path');
  const {fileURLToPath}=await import('node:url');
  const dir=await mkdtemp(join(tmpdir(),'lookout-image-relay-'));
  const files=[randomBytes(2_070_800),randomBytes(2_595_304)];
  const board=createServer((req,res)=>{
    const url=new URL(req.url!,'http://localhost');
    if(url.pathname.endsWith('/chat-image')) {
      res.writeHead(200,{'Content-Type':'image/png'});res.end(files[Number(url.searchParams.get('index'))]);return;
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(url.pathname.endsWith('/messages') ? {conversation:[],messages:[]} :
      {tools:[],tasks:[{id:'codex:image',title:'test',tool:'codex',status:'idle',updatedAt:1}]}));
  });
  const reservation=createServer();
  async function listen(server:typeof board) {
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const addr=server.address();assert.ok(addr && typeof addr !== 'string');return addr.port;
  }
  const source='http://127.0.0.1:'+await listen(board);
  const port=await listen(reservation);
  reservation.close();await once(reservation,'close');
  const url='http://127.0.0.1:'+port;
  const env={ ...process.env,BOARD_SYNC_BOARD:source,BOARD_SYNC_PORT:String(port),BOARD_SYNC_VIEW_PORT:'',
    BOARD_SYNC_URL:'',BOARD_SYNC_OWNER:'',BOARD_SYNC_ALIASES:'',BOARD_SYNC_TAILSCALE:'',BOARD_SYNC_MIGRATE_URL:'',
    BOARD_SYNC_STATE:join(dir,'state.json'),BOARD_SYNC_AGENT_STATE:join(dir,'agent.json'),BOARD_SESSION_META_DB:'' };
  const launch=(name:string,...args:string[])=>spawn(process.execPath,['--experimental-transform-types',
    fileURLToPath(new URL(name,import.meta.url)),...args],{env,stdio:'ignore'});
  const hub=launch('./syncHub.ts');
  let agent:ReturnType<typeof launch>|undefined;
  t.after(async()=>{
    for(const child of [agent,hub]) if(child && child.exitCode===null && !child.signalCode){
      const done=once(child,'exit');child.kill();await done;
    }
    board.closeAllConnections();board.close();await rm(dir,{recursive:true,force:true});
  });
  const delay=()=>new Promise(r=>setTimeout(r,60));
  for(let i=0;i<100;i++){try{if((await fetch(url+'/api/v2/snapshot')).ok)break}catch{}await delay()}
  const response=await fetch(url+'/api/sync/pair',{method:'POST',headers:{Origin:url,'Content-Type':'application/json','X-Board-Sync':'1'},body:'{}'});
  assert.equal(response.status,200);
  agent=launch('./syncAgent.ts',url,(await response.json()).code,'image fixture');
  let remote;
  for(let i=0;i<100;i++){
    const snap=await (await fetch(url+'/api/v2/snapshot')).json();
    remote=snap.tasks.find((x:{deviceId:string})=>x.deviceId!=='local');
    if(remote)break;
    await delay();
  }
  assert.ok(remote);
  const base=url+'/api/v2/tasks/'+encodeURIComponent(remote.id);
  const images=files.map(async (bytes,index)=>{
    const r=await fetch(base+'/chat-image?message=test&index='+index);
    assert.equal(r.status,200);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(bytes));
  });
  await delay();
  assert.equal((await fetch(base+'/messages')).status,200);
  await Promise.all(images);
});
