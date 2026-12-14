import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, linkSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createTeamProjects } from './teamProjects.ts';
import type { TeamDraft, TeamJob, TeamProject } from './teamTypes.ts';

const proposal = JSON.stringify({ assignments: [{ member:'M1', task:'查 Windows' }, { member:'M2', task:'查 Linux' }] });
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'lookout-team-'));
  const file = join(dir, 'team.sqlite');
  const targets = ['local|codex:one','win|codex:two','linux|antigravity-cli:three','win|codex:four'].map((id,i) =>
    ({ id, tool: i === 2 ? 'gemini' as const : 'codex' as const, surface: i === 2 ? 'Antigravity CLI' : 'CLI',
      title: '同名任务', deviceName: '机' + i, status: 'idle' as const, deviceOnline: true }));
  const draft: TeamDraft = { id: randomUUID(), title:'联调', goal:'核对状态', notes:'共享记录', rounds:2, budget:0,
    leader:targets[0].id, members:targets.slice(1).map(m => ({ id:m.id, hint:'' })) };
  const sent: { id:string; text:string; requestId:string }[] = [];
  const replies = new Map<string,string>();
  const receipt = (j: TeamJob, text: string) => replies.set(j.id,text);
  const flags = { drop:false, rejected:false, noUsage:false, unrelated:false, pause:undefined as undefined | (() => void) };
  const reply = (obj: object) => ({ status:200, type:'application/json', body:Buffer.from(JSON.stringify(obj)).toString('base64') });
  const start = () => createTeamProjects(file, {
    tasks: () => targets,
    async exchange(id, query, body) {
      if (body) {
        const raw = JSON.parse(body);
        sent.push({ id, ...raw });
        if (flags.drop) throw new Error('lost');
        return reply({ id:raw.requestId, state:flags.rejected ? 'rejected' : 'queued' });
      }
      if (query === '?limit=1') flags.pause?.();
      const last = sent.findLast(s => s.id === id);
      const key = last?.requestId ?? '';
      const text = replies.get(key);
      return reply({ mode:'resume', messages: last ? [{ id:key, state:text ? 'completed' : 'processing', conversationMessageId:key }] : [],
        turnUsage: flags.noUsage ? undefined : { turnId:key, input:85, output:15 },
        conversation: [{ role:'user', id:key, turnId:key },
          { role:'assistant', turnId:flags.unrelated ? 'wrong' : key, text, phase:id === draft.members[1].id ? undefined : 'final' },
          { role:'assistant', turnId:'other', phase:'final', text:'不可使用的另一轮' }] });
    }
  },0);
  let host = start();
  t.after(() => { host.close(); rmSync(dir, {recursive:true,force:true}); });
  const load = () => host.load(draft.id);
  const step = async (n=1) => { while (n--) await host.tick(); return load(); };
  const plan = async (text=proposal) => {
    const p = await host.create(draft);
    receipt(p.jobs[0],text);
    return step(2);
  };
  const approve = (p: TeamProject) => host.update(p.id,p.revision,{action:'approve',assignments:p.assignments,rounds:draft.rounds,budget:draft.budget});
  return { host,draft,targets,flags,sent,receipt,load,step,plan,approve,start,reopen() { host.close(); host = start(); } };
}

test('only the leader is contacted before approval; independent tasks, directed Q&A and one summary', async t => {
  const f = fixture(t);
  const planned = await f.plan();
  assert.equal(planned.stage,'review');
  await f.step(2);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].id,f.draft.leader);
  const running = f.approve(planned);
  assert.throws(() => f.approve(planned), /刷新/);
  await f.step();
  assert.equal(f.sent.length,3);
  assert.doesNotMatch(f.sent[1].text, /查 Linux/);
  assert.ok(f.sent.every(r => r.id !== f.targets[3].id));
  f.receipt(running.jobs[1], JSON.stringify({ask:'M2',question:'记录时间？'}));
  f.receipt(running.jobs[2], 'Linux 正常');
  const asking = await f.step(2);
  const ask = asking.jobs.at(-1)!;
  assert.deepEqual([ask.kind, ask.from, ask.to],['ask','M1','M2']);
  f.receipt(ask,'上午');
  const follow = (await f.step(2)).jobs.at(-1)!;
  assert.equal(follow.to,'M1');
  assert.match(follow.text,/上午/);
  f.receipt(follow,'Windows 正常');
  const report = (await f.step(2)).jobs.at(-1)!;
  assert.equal(report.kind,'summary');
  assert.match(report.text,/Windows 正常/);
  assert.match(report.text,/Linux 正常/);
  assert.doesNotMatch(report.text,/不可使用|记录时间/);
  f.receipt(report,'两端均在线');
  const done = await f.step(3);
  assert.equal(done.stage,'delivered');
  assert.equal(f.sent.length,6);
  assert.equal(done.jobs.reduce((sum,j) => sum+j.tokens!,0),600);
  assert.equal(f.host.update(done.id,done.revision,{action:'verify'}).stage,'verified');
});

test('restart after a lost acknowledgement reconciles the original receipt without resending', async t => {
  const f = fixture(t);
  const p = await f.host.create(f.draft);
  assert.deepEqual(await f.host.create(f.draft),p);
  const second = f.start();
  f.flags.drop = true;
  try { await Promise.all([second.tick(),f.host.tick()]); } finally { second.close(); }
  f.reopen();
  await f.step(2);
  assert.equal(f.sent.length,1);
  f.receipt(p.jobs[0],proposal);
  assert.equal((await f.step()).stage,'review');
  assert.equal(f.sent.length,1);
});

test('an unreadable plan stays editable, missing/duplicate/unknown participants cannot run', async t => {
  const f = fixture(t);
  await assert.rejects(f.host.create({...f.draft,leader:f.targets[1].id}),/不同/);
  await assert.rejects(f.host.create({...f.draft,members:[]}),/候选/);
  const p = await f.plan('建议先检查日志');
  assert.equal(p.stage,'review');
  assert.ok(p.warning);
  assert.throws(() => f.approve(p), /至少/);
  assert.throws(() => f.approve({...p,assignments:{M1:'A',M2:' a '}}), /重复/);
  assert.throws(() => f.approve({...p,assignments:{M8:'A'}}), /成员/);
  f.approve({...p,assignments:{M1:'人工分工'}});
  await f.step();
  assert.match(f.sent.at(-1)!.text,/人工分工/);
});

test('a paused or cancelled project cannot send after an in-flight capability check', async t => {
  const f = fixture(t);
  const p = await f.host.create(f.draft);
  f.flags.pause = () => f.host.update(p.id,p.revision,{action:'pause'});
  const paused = await f.step();
  assert.equal(paused.paused,true);
  f.host.update(p.id,paused.revision,{action:'cancel'});
  await f.step();
  assert.equal(f.sent.length,0);
});

test('offline members wait, unrelated replies never fulfill a job, standby members cannot be contacted', async t => {
  const f = fixture(t);
  const p = f.approve(await f.plan());
  f.targets[1].deviceOnline = false;
  await f.step();
  assert.equal(f.sent.length,2);
  f.targets[1].deviceOnline = true;
  await f.step();
  f.receipt(p.jobs[1],'{"ask":"M3","question":"超出范围"}');
  f.receipt(p.jobs[2],'第二项');
  f.flags.unrelated = true;
  assert.equal((await f.step()).stage,'running');
  f.flags.unrelated = false;
  const done = await f.step(2);
  assert.equal(done.stage,'summary');
  assert.equal(done.jobs.filter(j => j.kind === 'ask').length,0);
  assert.equal(f.sent.length,4);
});

test('an opt-in token limit stops new sends on exhausted or unreported usage', async t => {
  for (const missing of [true,false]) {
    const f = fixture(t);
    f.flags.noUsage = missing;
    f.draft.budget = missing ? 500 : 100;
    const p = f.approve(await f.plan());
    await f.step();
    assert.equal(f.sent.length,1);
    f.host.update(p.id,p.revision,{action:'budget',budget:0});
    await f.step();
    assert.equal(f.sent.length,3);
  }
});

test('the project shares one question allowance, including simultaneous requests', async t => {
  const f = fixture(t);
  f.draft.rounds = 1;
  const p = f.approve(await f.plan());
  f.receipt(p.jobs[1],'{"ask":"M2","question":"时间？"}');
  f.receipt(p.jobs[2],'{"ask":"M1","question":"状态？"}');
  const asking = await f.step(3);
  assert.equal(asking.jobs.filter(j => j.kind === 'ask').length,1);
  f.receipt(asking.jobs.at(-1)!,'中午');
  const reply = await f.step(2);
  f.receipt(reply.jobs.at(-1)!,'{"ask":"M2","question":"重复咨询"}');
  assert.equal((await f.step()).stage,'summary');
  assert.equal(f.load().jobs.filter(j => j.kind === 'ask').length,1);
});

test('rejected commands require explicit retry and blocked results can be entered by the user', async t => {
  const f = fixture(t);
  const p = f.approve(await f.plan());
  f.flags.rejected = true;
  const blocked = await f.step(3);
  assert.equal(f.sent.length,3);
  assert.equal(blocked.jobs[1].state,'blocked');
  const a = f.host.update(p.id,blocked.revision,{action:'retry',job:p.jobs[1].id});
  assert.notEqual(a.jobs[1].id,p.jobs[1].id);
  f.flags.rejected = false;
  f.receipt(a.jobs[1],'完成');
  f.host.update(p.id,a.revision,{action:'record',job:p.jobs[2].id,result:'人工补录'});
  const next = await f.step(2);
  assert.equal(next.stage,'summary');
  assert.match(next.jobs.at(-1)!.text,/人工补录/);
});

test('manually filling an offline assignment prevents its subsequent dispatch', async t => {
  const f = fixture(t);
  f.approve(await f.plan());
  f.targets[1].deviceOnline = false;
  const p = await f.step();
  f.host.update(p.id,p.revision,{ action:'record',job:p.jobs[1].id,result:'线下完成' });
  f.targets[1].deviceOnline = true;
  await f.step();
  assert.ok(!f.sent.some(item => item.id === f.targets[1].id));
});

const policy = { mode:'execute' as const, maxRounds:1, interventions:2, quietMinutes:15, progress:false };
function approved(f: ReturnType<typeof fixture>, p: TeamProject) {
  return f.host.update(p.id, p.revision, { action:'approve', assignments:p.assignments, policy:p.policy, budget:p.budget, rounds:p.rounds });
}

test('manual projects never contact a planner and isolate editable member prompts', async t => {
  const f=fixture(t);
  f.draft.policy=policy;
  f.draft.assignments={M1:'第一项', M2:'第二项'};
  f.draft.members[0].prompt='仅给第一位';
  f.draft.members[1].prompt='仅给第二位';
  const draft=await f.host.create(f.draft);
  assert.equal(draft.stage,'review');
  await f.step(3);
  assert.equal(f.sent.length,0);
  assert.throws(()=>f.approve(draft),/新版/);
  const running=f.host.update(draft.id,draft.revision,{action:'approve',assignments:draft.assignments,
    prompts:{ M1:'修订后的专属要求',M2:'仅给第二位' },policy,rounds:0,budget:0});
  assert.equal(running.jobs[0].from,'user');
  await f.step();
  assert.equal(f.sent.length,2);
  assert.match(f.sent[0].text,/修订后的专属要求/);
  assert.doesNotMatch(f.sent[0].text,/仅给第二位/);
  assert.doesNotMatch(f.sent[1].text,/修订后的专属要求/);
  for (const j of running.jobs) f.receipt(j,'完成');
  await f.step(2);
  assert.equal(f.sent.at(-1)?.id,f.draft.leader);
  assert.doesNotMatch(f.sent.at(-1)!.text,/仅给第二位|修订后的专属要求/);
});

test('members raise issues to the leader and receive guidance, without polling the leader for routine status', async t => {
  for (const event of ['question','dispute','blocked','progress']) {
    const f=fixture(t);
    f.draft.policy={...policy,progress:true,interventions:1};
    f.draft.members[0].prompt='指定回归要求';
    f.draft.rounds=0;
    const p=approved(f,await f.plan());
    assert.doesNotMatch(f.sent[0].text,/指定回归要求/);
    await f.step(4);
    assert.equal(f.sent.length,3);
    f.receipt(p.jobs[1],JSON.stringify({ask:'L',event,question:'是否复测？'}));
    f.receipt(p.jobs[2],'第二位完成');
    const ask=(await f.step(2)).jobs.at(-1)!;
    assert.deepEqual([ask.kind,ask.trigger,ask.from,ask.to],['consult',event,'M1','L']);
    f.receipt(ask,'按原方案复测');
    const reply=(await f.step(2)).jobs.at(-1)!;
    assert.equal(reply.to,'M1');
    assert.match(reply.text,/按原方案复测/);
    assert.match(reply.text,/指定回归要求/);
    f.receipt(reply,'{"ask":"L","question":"超过额度"}');
    const end=await f.step();
    assert.equal(end.stage,'summary');
    assert.equal(end.jobs.filter(j=>j.kind==='consult').length,1);
  }
});

test('leader can redirect a review to an assigned member only', async t=>{
  for (const member of ['M2','M3','L']) {
    const f=fixture(t);
    f.draft.policy=policy;
    const p=approved(f,await f.plan());
    f.receipt(p.jobs[1],'{"ask":"L","event":"dispute","question":"结论冲突"}');
    f.receipt(p.jobs[2],'已完成');
    const consultation=(await f.step(3)).jobs.at(-1)!;
    f.receipt(consultation,JSON.stringify({member,guidance:'再验证一次'}));
    const next=(await f.step()).jobs.at(-1)!;
    if(member==='M2') { assert.equal(next.to,'M2');assert.match(next.text,/再验证/); }
    else assert.equal(next.kind,'summary');
  }
});

test('discussion supports verification, a second round with selected members and forced wrap-up at the approved limit', async t=>{
  const f=fixture(t);
  f.draft.policy={...policy,mode:'discuss',maxRounds:2};
  const p=approved(f,await f.plan());
  assert.match(p.jobs[1].text,/原权限做验证/);
  f.receipt(p.jobs[1],'观点 A');
  f.receipt(p.jobs[2],'观点 B');
  const chair=(await f.step(3)).jobs.at(-1)!;
  assert.equal(chair.kind,'moderate');assert.match(chair.text,/观点 A/);
  f.receipt(chair,'{"next":[{"member":"M1","task":"验证一下"}]}');
  const next=await f.step(2);
  assert.equal(next.round,2);
  assert.equal(next.jobs.at(-1)?.to,'M1');
  f.receipt(next.jobs.at(-1)!,'实测结果');
  const summary=await f.step(2);
  assert.equal(summary.stage,'summary');
  assert.match(summary.jobs.at(-1)!.text,/实测结果/);
  assert.match(summary.jobs.at(-1)!.text,/观点 B/);
  f.receipt(summary.jobs.at(-1)!,'最终总结');
  assert.equal((await f.step()).stage,'delivered');
});
test('discussion can finish early and rejects standby participants in a new round', async t=>{
  for (const answer of ['共识已达成','{"next":[{"member":"M3","task":"额外工作"}]}']) {
    const f=fixture(t);
    f.draft.policy={...policy,mode:'discuss',maxRounds:5};
    const p=approved(f,await f.plan());
    for(const j of p.jobs.slice(1)) f.receipt(j,'结论');
    const chair=(await f.step(3)).jobs.at(-1)!;
    f.receipt(chair,answer);
    const next=await f.step();
    assert.equal(next.stage,answer.startsWith('{')?'summary':'delivered');
    assert.equal(next.round,1);
    assert.ok(!next.jobs.some(j=>j.to==='M3'));
  }
});
test('stalled jobs trigger a single durable alert, no resends or spurious offline alerts', async t=>{
  const f=fixture(t);
  f.draft.policy=policy;
  const p=approved(f,await f.plan());
  f.targets[2].deviceOnline=false;
  await f.step(2);
  const time=Date.now();
  t.mock.method(Date,'now',()=>time+16*60_000);
  const alerted=await f.step(3);
  assert.equal(alerted.jobs.filter(j=>j.trigger==='quiet').length,1);
  const wake=alerted.jobs.at(-1)!;
  assert.equal(wake.from,'M1');
  f.reopen();
  f.receipt(wake,'建议检查日志');
  const next=await f.step(4);
  assert.equal(next.jobs.filter(j=>j.trigger==='quiet').length,1);
  assert.equal(f.sent.filter(j=>j.id===p.members[0].id).length,1);
  assert.equal(next.stage,'running');
});
test('failed jobs escalate without retry and optional progress events respect approval', async t=>{
  const f=fixture(t); f.draft.policy=policy;
  const p=approved(f,await f.plan());
  f.flags.rejected=true;
  const failed=await f.step();
  assert.equal(failed.jobs.filter(j=>j.trigger==='failure').length,2);
  assert.equal(failed.jobs[1].state,'blocked');
  await f.step(4);
  assert.equal(f.load().jobs.filter(j=>j.trigger==='failure').length,2);
  assert.equal(f.sent.filter(s=>s.id===p.members[0].id).length,1);
  const g=fixture(t);g.draft.policy=policy;
  const q=approved(g,await g.plan());
  g.receipt(q.jobs[1],'{"ask":"L","event":"progress","question":"阶段更新"}');
  await g.step(3);
  assert.ok(!g.load().jobs.some(j=>j.kind==='consult'));
});
test('discussion peer questions allow verification within current permissions; the specific prompt follows its recipient', async t => {
  const f=fixture(t);
  f.draft.policy={...policy,mode:'discuss',maxRounds:2};
  f.draft.members[0].prompt='仅给第一位';
  f.draft.members[1].prompt='仅给第二位';
  const p=approved(f,await f.plan());
  f.receipt(p.jobs[1],'{"ask":"M2","question":"能复核证据吗？"}');
  f.receipt(p.jobs[2],'已检查');
  const ask=(await f.step(3)).jobs.at(-1)!;
  assert.equal(ask.kind,'ask');
  assert.match(ask.text,/已授权范围内验证/);
  assert.match(ask.text,/仅给第二位/);
  assert.doesNotMatch(ask.text,/仅给第一位/);
});
test('budget and pause gate escalations; disabled or out-of-range policies cannot start a new round', async t=>{
  const f=fixture(t); f.draft.policy=policy;
  await assert.rejects(f.host.create({...f.draft,policy:{...policy,maxRounds:9}}), /轮数/);
  const review=await f.plan();
  const running=approved(f,review);
  f.receipt(running.jobs[1],'{"ask":"L","question":"需要验证吗？"}');
  f.receipt(running.jobs[2],'完成');
  const waiting=await f.step(2);
  const cap=f.host.update(waiting.id,waiting.revision,{action:'budget',budget:150});
  await f.step(2);
  assert.equal(f.sent.length,3);
  const paused=f.host.update(cap.id,cap.revision,{action:'pause'});
  await f.step(2);
  assert.equal(f.sent.length,3);
  f.host.update(paused.id,paused.revision,{action:'cancel'});
  assert.equal((await f.step()).stage,'cancelled');
});

test('a bound roster survives completion and restart, switches mode and unbinds without clearing history', async t=>{
  const f=fixture(t);
  f.draft.policy=policy;
  f.draft.bind=true;
  f.draft.assignments={M1:'核对结果'};
  f.draft.members[0].prompt='仅看基线';
  const saved=await f.host.create(f.draft);
  assert.equal(f.host.list()[0].bindingId,saved.seriesId);
  const p=approved(f,saved);
  f.receipt(p.jobs[0],'完成');
  const report=await f.step(3);
  f.receipt(report.jobs.at(-1)!,'无异常');
  const delivered=await f.step();
  const verified=f.host.update(p.id,delivered.revision,{action:'verify'});
  const previous={id:p.id,bindingId:p.seriesId!,revision:verified.revision};
  const next={...f.draft,id:randomUUID(),previous,goal:'讨论不同解释',policy:{...policy,mode:'discuss' as const,maxRounds:2}};
  const reopened=f.start();t.after(()=>reopened.close());
  assert.equal(reopened.list()[0].bindingId,previous.bindingId);
  f.targets[2].deviceOnline=false;
  await assert.rejects(reopened.create({...next,members:next.members.slice(1)}),/成员/);
  const again=await reopened.create(next);
  assert.equal(again.seriesId,p.seriesId);
  assert.equal(again.members[0].prompt,'仅看基线');
  assert.equal(again.policy?.mode,'discuss');
  assert.equal(again.jobs.length,0);
  assert.equal((await reopened.create(next)).id,next.id);
  await assert.rejects(reopened.create({...next,id:randomUUID()}),/解绑或已有/);
  assert.equal(reopened.list().filter(p=>p.bindingId).length,1);
  assert.equal(reopened.list().find(p=>p.bindingId)?.id,again.id);
  const cancelled=reopened.update(again.id,again.revision,{action:'cancel'});
  assert.equal(reopened.list().filter(p=>p.bindingId).length,1);
  reopened.update(again.id,cancelled.revision,{action:'unbind',bindingId:again.seriesId!});
  assert.equal(reopened.list().filter(p=>p.bindingId).length,0);
  assert.equal(reopened.list().length,2);
  assert.equal(reopened.load(verified.id).jobs.at(-1)?.result,'无异常');
});
test('bind is explicit for old projects, identical rosters cannot race or change members',async t=>{
  const f=fixture(t);
  const p=await f.plan();
  assert.equal(f.host.list()[0].bindingId,undefined);
  const bound=f.host.update(p.id,p.revision,{action:'bind'});
  assert.ok(bound.seriesId);
  await assert.rejects(f.host.create({...f.draft,id:randomUUID(),bind:true}),/已经绑定/);
  assert.equal(f.host.list().length,1);
  const ref={id:p.id,bindingId:bound.seriesId!,revision:bound.revision};
  await assert.rejects(f.host.create({...f.draft,id:randomUUID(),previous:ref}),/仍在进行/);
  const cancelled=f.host.update(p.id,bound.revision,{action:'cancel'});
  await assert.rejects(f.host.create({...f.draft,id:randomUUID(),members:[...f.draft.members].reverse(),
    previous:{...ref,revision:cancelled.revision}}),/绑定成员已变化/);
  assert.equal(f.host.list().length,1);
});

const flexible = { mode:'execute' as const, unlimited:true, maxRounds:1, interventions:0, quietMinutes:0, progress:false };
async function startShared(f:ReturnType<typeof fixture>, discuss=false) {
  const p=await f.host.create({...f.draft,bind:true,assignments:{M1:'Windows 验证',M2:'复核结果'},
    members:f.draft.members.map((m,i)=>({...m,prompt:i===0?'只给第一位的附言':''}))});
  assert.equal(p.stage,'review');
  assert.equal(f.sent.length,0);
  return f.host.update(p.id,p.revision,{action:'approve',assignments:p.assignments,
    rounds:0,budget:0,policy:{...flexible,mode:discuss?'discuss':'execute'}});
}

test('a bound team shares files across restarts and rounds without copying private instructions',async t=>{
  const f=fixture(t);
  const p=await startShared(f);
  const dir=p.workspace!;
  assert.match(p.jobs[0].text,/复核结果/);
  assert.match(p.jobs[0].text,/linux\|antigravity-cli:three/);
  assert.ok(!p.jobs[1].text.includes('只给第一位的附言'));
  const run=join(dir,'runs',p.id);
  const info=f.host.workspace.describe(p);
  assert.equal(info.root,dir);
  assert.equal(info.run,run);
  assert.equal(info.members[1].sessionId,f.draft.members[0].id);
  assert.ok(!JSON.stringify(info).includes('只给第一位的附言'));
  f.receipt(p.jobs[0],JSON.stringify({team:'publish',name:'验证.md',text:'可复用',result:'已上传'}));
  f.receipt(p.jobs[1],JSON.stringify({team:'list'}));
  let current=await f.step(2);
  assert.equal(current.jobs.at(-1)?.kind,'followup');
  f.receipt(current.jobs.at(-1)!,JSON.stringify({team:'read',name:'验证.md'}));
  current=await f.step(2);
  assert.match(current.jobs.at(-1)!.text,/可复用/);
  f.receipt(current.jobs.at(-1)!,'已复核');
  current=await f.step(2);
  assert.equal(current.stage,'summary');
  f.receipt(current.jobs.at(-1)!,'两端通过');
  current=await f.step(2);
  assert.equal(current.stage,'delivered');
  for (const file of ['PROJECT.md','members.json','results.jsonl','status.json']) {
    const text=readFileSync(join(run,file),'utf8');
    assert.equal(text,f.host.workspace.index(current,file));
    assert.ok(!text.includes('只给第一位的附言'));
  }
  assert.match(readFileSync(join(run,'PROJECT.md'),'utf8'),/两端通过/);
  const next=await f.host.create({...f.draft,id:randomUUID(),previous:{id:p.id,bindingId:p.seriesId!,revision:current.revision},assignments:{M1:'新任务'}});
  assert.equal(next.workspace,dir);
  assert.equal(f.host.workspace.read(next,'验证.md').toString(),'可复用');
  assert.notEqual(next.id,p.id);
  assert.doesNotMatch(f.host.workspace.index(next,'PROJECT.md'),/两端通过/);
  const sent=f.sent.length;
  f.reopen();
  assert.equal(f.load().stage,'delivered');
  await f.step(2);
  assert.equal(f.sent.length,sent);
  assert.equal(readFileSync(join(dir,'shared','验证.md'),'utf8'),'可复用');
});

test('workspace refuses traversal, hard links, symlinks, conflicting writes and oversized assets',async t=>{
  const f=fixture(t);
  const p=await startShared(f);
  const w=f.host.workspace;
  const content=Buffer.from('v1');
  for (const bad of ['../x.txt','../shared/x.md','c:\\xx.txt','AGENTS.md','run.exe','a/b.txt','.env','AUX.txt']) {
    assert.throws(()=>w.put(p,bad,content));
    assert.throws(()=>w.read(p,bad));
  }
  assert.throws(()=>w.index(p,'__proto__'));
  assert.throws(()=>w.put(p,'large.txt',Buffer.alloc(4194305)));
  const one=w.put(p,'交付说明.md',content);
  assert.deepEqual(w.put(p,'交付说明.md',content),one);
  assert.throws(()=>w.put(p,'交付说明.md',Buffer.from('v2')),/同名/);
  const path=join(p.workspace!,'shared','link.txt');
  const hidden=join(p.workspace!,'secret.txt');
  writeFileSync(hidden,'outside');
  for (const link of [linkSync,symlinkSync]) {
    link(hidden,path);
    assert.throws(()=>w.read(p,'link.txt'));
    assert.throws(()=>w.put(p,'link.txt',content));
    assert.deepEqual(w.describe(p).files.map(item=>item.name),['交付说明.md']);
    unlinkSync(path);
  }
  assert.equal(readFileSync(hidden,'utf8'),'outside');
  f.receipt(p.jobs[0],JSON.stringify({team:'publish',name:'交付说明.md',text:'v2'}));
  const blocked=await f.step(2);
  assert.equal(blocked.jobs[0].state,'blocked');
  assert.equal(blocked.stage,'running');
  assert.equal(w.read(p,'交付说明.md').toString(),'v1');
});

test('flexible consultation has no count ceiling, ignores standby and stops immediate repeats',async t=>{
  const f=fixture(t);
  let p=await startShared(f);
  f.receipt(p.jobs[1],'已交付');
  let current=p.jobs[0];
  for (const ask of ['M2','L']) {
    for (let i=0;i<4;i++) {
      f.receipt(current,JSON.stringify({ask,question:'问题 '+i}));
      p=await f.step(2);
      const question=p.jobs.at(-1)!;
      assert.equal(question.kind,ask==='L'?'consult':'ask');
      f.receipt(question,'答复 '+i);
      p=await f.step(2);
      current=p.jobs.at(-1)!;
      assert.equal(current.kind,'followup');
    }
  }
  f.receipt(current,JSON.stringify({ask:'L',question:'问题 3'}));
  p=await f.step(2);
  assert.match(p.jobs.at(-2)!.note!,/重复/);
  assert.equal(p.stage,'summary');
  assert.equal(f.sent.some(s=>s.id===f.draft.members[2].id),false);
});

test('discussion may continue past the old maximum and notices do not cause reply loops',async t=>{
  const f=fixture(t);
  let p=await startShared(f,true);
  f.receipt(p.jobs[0],JSON.stringify({team:'broadcast',text:'新证据',result:'见资料'}));
  f.receipt(p.jobs[1],'已完成');
  p=await f.step(2);
  const notice=p.jobs.at(-1)!;
  assert.equal(notice.kind,'notice');
  assert.equal(notice.to,'M2');
  f.receipt(notice,JSON.stringify({team:'broadcast',text:'禁止递归'}));
  p=await f.step(2);
  for (let round=2;round<6;round++) {
    assert.equal(p.jobs.at(-1)!.kind,'moderate');
    f.receipt(p.jobs.at(-1)!,JSON.stringify({next:[{member:'M1',task:'验证观点 '+round}]}));
    p=await f.step(2);
    assert.equal(p.round,round);
    f.receipt(p.jobs.at(-1)!,'结果 '+round);
    p=await f.step(2);
  }
  f.receipt(p.jobs.at(-1)!,'完成讨论');
  p=await f.step(2);
  assert.equal(p.stage,'delivered');
  assert.equal(p.jobs.filter(j=>j.kind==='notice').length,1);
});

test('HTTP and the local CLI share one project, require write headers and never overwrite a destination',async t=>{
  const f=fixture(t);
  const p=await f.host.create({...f.draft,assignments:{M1:'测试'}});
  const server=createServer(async(req,res)=>{
    try {
      const origin='http://'+req.headers.host;
      const data=await f.host.handle(req,new URL(req.url!,origin),origin);
      res.end(JSON.stringify(data));
    } catch(e) {
      res.statusCode=(e as {status:number}).status || 500;
      res.end(JSON.stringify({error:(e as Error).message}));
    }
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const port=String((server.address() as {port:number}).port);
  const url='http://127.0.0.1:'+port+'/api/v2/delegations/teams/'+p.id+'/workspace';
  const cli=async(...args:string[])=>(await promisify(execFile)(process.execPath,[fileURLToPath(new URL('team.mjs',import.meta.url)),...args],
    {env:{...process.env,BOARD_TEAM_PORT:port,BOARD_TEAM_SCOPE:'board'}})).stdout;
  assert.equal((await fetch(url,{method:'POST',body:'{}'})).status,403);
  assert.equal((await fetch(url,{method:'POST',headers:{Origin:'http://127.0.0.1:'+port,'X-Agent-Lookout-Action':'board-delegation','Content-Type':'application/json'},
    body:JSON.stringify({name:'bad.txt',base64:'x'})})).status,400);
  assert.equal(JSON.parse(await cli('list'))[0].id,p.id);
  assert.equal(JSON.parse(await cli(p.id,'status')).stage,'等待批准');
  assert.match(await cli(p.id,'members'),/codex:two/);
  assert.match(await cli(p.id,'project'),/核对状态/);
  const file=join(p.workspace!,'example.txt');
  const dest=join(p.workspace!,'example-copy.txt');
  writeFileSync(file,'跨端验证');
  const result=JSON.parse(await cli(p.id,'push',file,'验证.txt'));
  const get=await (await fetch(url+'?file='+encodeURIComponent('验证.txt'))).json();
  assert.equal(result.sha256,get.sha256);
  assert.equal(JSON.parse(await cli(p.id,'files'))[0].name,'验证.txt');
  assert.equal(await cli(p.id,'read','验证.txt'),'跨端验证');
  await cli(p.id,'pull','验证.txt',dest);
  assert.equal(readFileSync(dest,'utf8'),'跨端验证');
  await assert.rejects(cli(p.id,'pull','验证.txt',dest),/EEXIST/);
  assert.equal(f.sent.length,0);
});
