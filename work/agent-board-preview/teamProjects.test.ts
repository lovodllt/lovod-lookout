import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
