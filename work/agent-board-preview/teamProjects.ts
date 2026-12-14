import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { limitedBytes, SyncError, type BoardReply } from './syncProtocol.ts';
import { projectWorkspace, workspaceId } from './teamWorkspace.ts';
import { type TeamTool, TeamInputError, assignmentsOf, budgetIssue, complete, notifyLeader, planning, work } from './teamFlow.ts';
import type { TeamChange, TeamDraft, TeamJob, TeamParticipant, TeamPolicy, TeamProject } from './teamTypes.ts';
import type { ConversationEntry, Task } from './types.ts';

type Target = Partial<Pick<Task,'updatedAt' | 'stage' | 'current' | 'lastMessage'>> & Pick<Task,'id'|'tool'|'surface'|'title'|'project'|'status'|'meta'> & {
  deviceName?: string; deviceOnline?: boolean; deviceReconnecting?: boolean; deviceDataStale?: boolean;
};
type Provider = {
  projectRoot?: string;
  tasks: () => Target[] | Promise<Target[]>;
  exchange: (id: string, query: string, body?: string) => Promise<BoardReply>;
};
type Receipt = { id: string; state: string; conversationMessageId?: string; detail?: string };
type Page = {
  mode?: string; reason?: string; messages?: Receipt[]; conversation?: ConversationEntry[];
  receipt?: Receipt; turnUsage?: { turnId: string; input: number; output: number };
};
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const active = (p: TeamProject) => !p.paused && ['planning', 'running', 'summary'].includes(p.stage);
function fail(message: string): never { throw new SyncError(400, message); }
function field(value: unknown, max: number, required = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0') || (required && !value.trim()))
    fail('请检查必填项和文本长度。');
  return value.trim();
}
function limits(rounds: number, budget: number, unlimited = false) {
  if (unlimited) rounds = 0; // Older clients still expect the legacy fields.
  if (![0, 1, 2].includes(rounds) || !Number.isSafeInteger(budget) || budget < 0 || budget > 10_000_000)
    fail('请选择 0 到 2 次咨询，Token 预算须为非负整数，最多一千万。');
  return { rounds, budget };
}
function validatePolicy(input?: TeamPolicy): TeamPolicy | undefined {
  if (input === undefined) return;
  if (input?.unlimited === true) input = {...input,maxRounds:1,interventions:0};
  if (!input || (input.unlimited !== undefined && typeof input.unlimited !== 'boolean') || !['execute','discuss'].includes(input.mode) || typeof input.progress !== 'boolean'
    || !Number.isSafeInteger(input.maxRounds) || input.maxRounds < 1 || input.maxRounds > 8
    || !Number.isSafeInteger(input.interventions) || input.interventions < 0 || input.interventions > 8
    || ![0,5,15,30,60].includes(input.quietMinutes)) fail('请核对讨论轮数、领导者介入次数和提醒间隔。');
  const { mode, maxRounds, interventions, quietMinutes, progress } = input;
  return { mode, unlimited:input.unlimited === true || undefined, maxRounds: mode === 'discuss' ? maxRounds : 1, interventions, quietMinutes, progress };
}

const online = (t?: Target) => t && !t.meta?.archived && t.deviceOnline !== false && !t.deviceReconnecting && !t.deviceDataStale;
const trusted = (t: Target) => (t.tool === 'codex' && ['CLI','桌面端','IDE 扩展','Codex 客户端'].includes(t.surface))
  || (t.tool === 'gemini' && t.surface === 'Antigravity CLI');

function createProject(d: TeamDraft, tasks: Target[], root:string, previous?: TeamProject): TeamProject {
  const seen = new Set<string>();
  function participant(id: string, key: string, hint = '', prompt = ''): TeamParticipant {
    const t = tasks.find(t => t.id === id);
    const saved = previous && [previous.leader,...previous.members].find(person=>person.key === key);
    if (previous && (!saved || saved.id !== id || (t && t.tool !== saved.tool))) fail('绑定成员已变化，请重新核对。');
    // An offline member remains in its assigned slot. Delivery still requires the original online target.
    if (saved && key !== 'L' && !online(t)) {
      seen.add(id);
      return { ...saved, hint:field(hint,160), prompt:field(prompt,800) || undefined };
    }
    if (!t || !id.includes('|') || !online(t) || !trusted(t)) fail('会话不可用，请选择在线且能收发消息的会话。');
    if (seen.has(id)) fail('领导者和各成员必须使用不同的会话。');
    seen.add(id);
    return { id, key, title: (t.meta?.alias || t.title).slice(0,100), device: (t.deviceName || '本机').slice(0,72),
      tool: t.tool, project: (t.project || '').slice(0,80), hint: field(hint, 160), prompt: field(prompt,800) || undefined };
  }
  if (!Array.isArray(d.members) || !d.members.length || d.members.length > 8) fail('请选择 1 到 8 位候选成员。');
  if (previous && previous.members.length !== d.members.length) fail('绑定成员已变化，请重新核对。');
  if (d.bind !== undefined && typeof d.bind !== 'boolean') fail('绑定选项无效。');
  const goal = field(d.goal, 1400, true);
  const now = Date.now();
  const p: TeamProject = { id: d.id, title: field(d.title, 80) || goal.split('\n')[0].slice(0, 50), goal, notes: field(d.notes, 1100),
    revision: 1, createdAt: now, updatedAt: now, stage: 'planning', paused: false, ...limits(d.rounds, d.budget,d.policy?.unlimited),
    leader: participant(d.leader, 'L'), members: d.members.map((m,i) => participant(m?.id, 'M' + (i+1), m?.hint, m?.prompt)),
    policy: validatePolicy(d.policy),
    assignments: {}, jobs: [] };
  if (d.bind || previous) p.seriesId = previous?.seriesId ?? randomUUID();
  p.workspaceKey = previous ? workspaceId(previous) : (p.seriesId ?? randomUUID());
  p.workspace = join(root,p.workspaceKey);
  if (d.assignments !== undefined) {
    p.assignments = assignmentsOf(p,d.assignments);
    p.manualPlan = true;
    p.stage = 'review';
  } else p.jobs.push(planning(p));
  return p;
}

function change(p: TeamProject, c: TeamChange) {
  if (p.stage === 'verified' || p.stage === 'cancelled') fail('项目已结束。');
  if (c.action === 'cancel') { p.stage = 'cancelled'; p.paused = false; return; }
  if (c.action === 'verify' && p.stage === 'delivered') { p.stage = 'verified'; return; }
  if (c.action === 'approve' && p.stage === 'review') {
    if (p.workspaceError) fail('无法创建共享目录，请先检查目录权限。');
    Object.assign(p, limits(c.rounds, c.budget,c.policy?.unlimited));
    if (p.policy && !c.policy) fail('请使用新版看板核对领导者介入规则。');
    p.policy = validatePolicy(c.policy);
    p.assignments = assignmentsOf(p, c.assignments);
    if (c.prompts !== undefined) {
      if (!c.prompts || typeof c.prompts !== 'object' || Array.isArray(c.prompts) ||
        !Object.keys(c.prompts).every(key => p.members.some(m => m.key === key))) fail('成员提示编号无效。');
      for (const m of p.members) m.prompt = field(c.prompts[m.key] ?? '',800) || undefined;
    }
    p.round = 1;
    p.warning = undefined;
    p.stage = 'running';
    for (const [key, text] of Object.entries(p.assignments)) p.jobs.push(work(p, key, text));
    return;
  }
  if (c.action === 'pause' && active(p)) { p.paused = true; return; }
  if (c.action === 'resume' && p.paused) { p.paused = false; return; }
  if (c.action === 'budget' && (active(p) || p.paused)) { Object.assign(p, limits(p.rounds, c.budget)); return; }
  if ((c.action === 'record' || c.action === 'retry') && active(p)) {
    const j = p.jobs.find(x => x.id === c.job && (x.state === 'blocked'
      || (c.action === 'record' && ((x.state === 'ready' && x.note && !x.sentAt)
        || (x.state !== 'done' && p.jobs.some(evt => evt.trigger === 'quiet' && evt.related === x.id))))));
    if (!j) fail('任务状态已变化。');
    if (c.action === 'record') {
      complete(p, j, field(c.result, 2400, true), true);
      return;
    }
    if (!j.canRetry) fail('无法确定上次投递结果，请核对原会话。');
    Object.assign(j, { id: randomUUID(), state: 'ready', sentAt: undefined, canRetry: undefined, note: undefined, activityAt: undefined });
    return;
  }
  fail('当前阶段不能执行此操作。');
}

function block(j: TeamJob, note: string, canRetry = false) {
  j.state = 'blocked';
  j.note = note;
  j.canRetry = canRetry;
}
function acceptReceipt(p: TeamProject, j: TeamJob, receipt: Receipt | undefined, tool:TeamTool, page?: Page) {
  if (!receipt || receipt.id !== j.id) {
    if (Date.now() - j.sentAt! > 120_000) block(j, '没有找到本次回执，请核对原会话。系统不会重发。');
    else j.note = '等待核对回执，不会重复投递。';
    return;
  }
  if (['rejected','interrupted','deleted'].includes(receipt.state)) {
    block(j, receipt.detail || '会话拒绝、撤销或中断了这条消息。', true);
    return;
  }
  if (receipt.state === 'completed') {
    const entries = page?.conversation ?? [];
    const user = receipt.conversationMessageId && entries.find(m => m.id === receipt.conversationMessageId && m.role === 'user');
    const turn = user && user.turnId;
    const role = [p.leader,...p.members].find(m => m.key === j.to);
    const answer = turn && entries.findLast(m => m.turnId === turn && m.role === 'assistant' &&
      (m.phase === 'final' || (role?.tool === 'gemini' && !m.phase)) && !!m.text?.trim());
    if (!answer) {
      if (page && Date.now() - j.sentAt! > 60_000) block(j, '回合已完成，尚未匹配原消息的最终回复。请打开会话核对。');
      else j.note = '正在匹配本轮回复';
      return;
    }
    const usage = page?.turnUsage;
    if (usage && usage.turnId === turn && [usage.input, usage.output].every(n => Number.isSafeInteger(n) && n >= 0))
      j.tokens = usage.input + usage.output;
    complete(p, j, answer.text, false, tool);
    return;
  }
  if (receipt.state === 'queued' || receipt.state === 'processing') {
    if (j.state !== receipt.state) j.activityAt = Date.now();
    j.state = receipt.state;
    j.note = receipt.detail;
  } else if (Date.now() - j.sentAt! > 120_000) block(j, '回执仍未确认，请核对原会话。系统不会重发。');
}

export function createTeamProjects(file: string, provider: Provider, interval = 4000) {
  const root = provider.projectRoot ?? join(dirname(file),'projects');
  const workspace = projectWorkspace(root);
  const tool:TeamTool = (p,command,value) => {
    if (command === 'list') {
      const info = workspace.describe(p);
      return JSON.stringify({ files:info.files.map(f=>f.name), stage:p.stage,
        members:info.members.map(m=>[m.key,m.role.slice(0,90),p.jobs.findLast(j=>j.to===m.key)?.state]) });
    }
    const name = field(value.name,120,true);
    if (!/\.(md|txt|json|csv|log)$/i.test(name)) fail('仅支持共享文本。');
    if (command === 'read') {
      const page=Number(value.page ?? 1);
      if (!Number.isSafeInteger(page) || page<1) fail('请检查页码。');
      const text=workspace.read(p,name).toString('utf8');
      const pages=Math.max(1,Math.ceil(text.length/1400));
      return '第 '+page+' / '+pages+' 页\n'+text.slice((page-1)*1400,page*1400);
    }
    workspace.put(p,name,Buffer.from(field(value.text,5500,true)));
    return '已发布 ' + name;
  };
  function publish(p:TeamProject) {
    try { p.workspace = workspace.publish(p); delete p.workspaceError; }
    catch { p.workspaceError=true; delete p.workspace; }
    return p;
  }
  let db: DatabaseSync | undefined;
  let busy = false;
  let closed = false;
  const checked = new Map<string, number>();
  function store() {
    if (db) return db;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, 'a', 0o600));
    db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS teams(id TEXT PRIMARY KEY, revision INTEGER, updated INTEGER, active INTEGER, signature TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS team_bindings(id TEXT PRIMARY KEY, roster TEXT UNIQUE NOT NULL, project TEXT UNIQUE NOT NULL);`);
    return db;
  }
  function load(id: string) {
    const record = store().prepare('SELECT data FROM teams WHERE id=?').get(id);
    if (!record) throw new SyncError(404, '没有找到协作项目。');
    const p = JSON.parse(String(record.data)) as TeamProject;
    p.workspaceKey ??= workspaceId(p);
    return publish(p);
  }
  function save(p: TeamProject) {
    const old = p.revision++;
    p.updatedAt = Date.now();
    const out = store().prepare('UPDATE teams SET revision=?, updated=?, active=?, data=? WHERE id=? AND revision=?')
      .run(p.revision, p.updatedAt, Number(active(p)), JSON.stringify(p), p.id, old);
    if (!out.changes) throw new SyncError(409, '项目已更新，请刷新后核对。');
    return p;
  }
  function transaction<T>(run: () => T) {
    const s = store();
    s.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      s.exec('COMMIT');
      return result;
    } catch (error) { s.exec('ROLLBACK'); throw error; }
  }
  function bind(p: TeamProject) {
    const roster = JSON.stringify([p.leader.id, ...p.members.map(m=>m.id).sort()]);
    if (!store().prepare('INSERT OR IGNORE INTO team_bindings VALUES (?,?,?)').run(p.seriesId!,roster,p.id).changes)
      throw new SyncError(409,'这组成员已经绑定，请在原团队开始下一轮。');
  }
  function bound(id:string, binding:string) {
    return typeof binding === 'string' && !!store().prepare('SELECT 1 FROM team_bindings WHERE id=? AND project=?').get(binding,id);
  }
  async function create(d: TeamDraft) {
    if (!uuid.test(d?.id)) fail('无效的项目编号。');
    const signature = createHash('sha256').update(JSON.stringify(d)).digest('hex');
    const tasks = await provider.tasks();
    const project = transaction(() => {
      const s = store();
      const existing = s.prepare('SELECT signature FROM teams WHERE id=?').get(d.id);
      if (existing) {
        if (existing.signature !== signature) throw new SyncError(409, '此项目编号已使用。');
        return load(d.id);
      }
      let prior: TeamProject | undefined;
      if (d.previous !== undefined) {
        const ref = d.previous;
        if (!ref || !uuid.test(ref.id) || !bound(ref.id,ref.bindingId)) throw new SyncError(409,'该团队已解绑或已有新一轮，请刷新。');
        prior = load(ref.id);
        if (prior.revision !== ref.revision || prior.seriesId !== ref.bindingId) throw new SyncError(409,'团队状态已变化，请刷新。');
        if (!['verified','cancelled','delivered'].includes(prior.stage)) fail('本轮仍在进行，请先完成或停止。');
      }
      const p = createProject(d,tasks,root,prior);
      s.prepare('INSERT INTO teams VALUES (?,?,?,?,?,?)').run(p.id,1,p.updatedAt,Number(active(p)),signature,JSON.stringify(p));
      if (prior) s.prepare('UPDATE team_bindings SET project=? WHERE id=?').run(p.id,p.seriesId!);
      else if (p.seriesId) bind(p);
      return p;
    });
    return load(project.id);
  }
  function update(id: string, revision: number, c: TeamChange) {
    const project = transaction(() => {
      const p = load(id);
      if (revision !== p.revision) throw new SyncError(409, '项目已更新，请刷新后核对。');
      if (c.action === 'bind') {
        p.seriesId = randomUUID();
        bind(p);
      } else if (c.action === 'unbind') {
        if (!bound(id,c.bindingId)) throw new SyncError(409,'绑定已变化，请刷新。');
        store().prepare('DELETE FROM team_bindings WHERE id=? AND project=?').run(c.bindingId,id);
      } else change(p,c);
      return save(p);
    });
    return publish(project);
  }
  function list() {
    if (!db && !existsSync(file)) return [];
    // Long-lived teams remain accessible even after more than 100 later one-off projects.
    const rows = store().prepare(`SELECT t.data,b.id AS binding FROM teams t LEFT JOIN team_bindings b ON t.id=b.project
      WHERE b.id IS NOT NULL OR t.active=1 OR t.id IN (SELECT id FROM teams ORDER BY updated DESC LIMIT 100)
      ORDER BY t.updated DESC`).all();
    return rows.map(row=>publish({ ...JSON.parse(String(row.data)) as TeamProject, bindingId: row.binding as string ?? undefined }));
  }
  // Re-read after every network wait. A pause, cancellation, or another dispatcher may have won.
  function modify(id: string, jobId: string, apply: (p: TeamProject, j: TeamJob) => void) {
    if (closed) return;
    const p = load(id);
    const j = p.jobs.find(x => x.id === jobId);
    if (!j || !active(p) || j.state === 'done' || j.state === 'blocked') return;
    const before = JSON.stringify(j);
    const count = p.jobs.length;
    apply(p, j);
    const changed = JSON.stringify(j) !== before;
    if (j.state === 'blocked') notifyLeader(p,j,'failure',j.note ?? '成员任务受阻');
    if (!changed && p.jobs.length === count) return;
    publish(save(p));
    return true;
  }
  async function run(p: TeamProject, job: TeamJob, person: TeamParticipant, target?: Target) {
    const apply = (fn: (p: TeamProject, j: TeamJob) => void) => modify(p.id, job.id, fn);
    if (!target || !online(target)) {
      apply((_,j) => { j.note = '等待设备或会话恢复在线'; });
      return;
    }
    if (target.tool !== person.tool || !trusted(target)) {
      apply((_,j) => block(j, '会话来源发生变化，无法安全投递。', !j.sentAt));
      return;
    }
    if (p.workspaceError && job.state === 'ready') return;
    const sending = job.state === 'ready';
    if (sending && budgetIssue(p)) return;
    if (!sending && target.status === 'working' && Date.now() - (checked.get(job.id) ?? 0) < 15000) return;
    if (target.status === 'needs-you' && sending) {
      apply((_,j) => { j.note = '请先处理原会话的提问或审批'; });
      return;
    }
    const exchange = async (query: string, body?: object) => {
      const reply = await provider.exchange(person.id, query, body ? JSON.stringify(body) : undefined);
      if (reply.status !== 200) throw new Error('No valid reply');
      return JSON.parse(Buffer.from(reply.body, 'base64').toString('utf8'));
    };
    try {
      const page: Page = await exchange(sending ? '?limit=1' : '?limit=6');
      if (sending) {
        if (page.mode !== 'queue' && page.mode !== 'resume') {
          apply((_,j) => block(j, page.reason || '会话暂不支持投递。', true));
          return;
        }
        // Persist the claim before POST. Even a crash at this point can only lead to receipt reconciliation.
        if (!apply((current,j) => {
          if (j.state !== 'ready' || budgetIssue(current)) return;
          j.state = 'sending'; j.sentAt = Date.now(); j.note = undefined;
        })) return;
        const receipt = await exchange('', { requestId: job.id, mode: page.mode, text: job.text });
        apply((current,j) => acceptReceipt(current, j, receipt, tool));
      } else {
        checked.set(job.id, Date.now());
        let receipt = page.messages?.find(m => m.id === job.id);
        if (!receipt) receipt = (await exchange('?receipt=' + job.id)).receipt;
        apply((current,j) => {
          acceptReceipt(current, j, receipt, tool, page);
          const minutes = current.policy?.quietMinutes;
          if (!minutes || !j.sentAt || !['processing','queued'].includes(j.state)
            || !receipt || receipt.id !== j.id || !['processing','queued'].includes(receipt.state)
            || target.status === 'needs-you') return;
          const activity = Math.max(j.sentAt, j.activityAt ?? 0, target.updatedAt ?? 0, target.stage?.at ?? 0,
            target.current?.at ?? 0, target.lastMessage?.at ?? 0);
          if (Date.now() - activity >= minutes * 60_000)
            notifyLeader(current,j,'quiet', (j.state === 'queued' ? '仍在排队，' : '仍在执行，') +
              Math.floor((Date.now() - activity) / 60_000) + ' 分钟没有新记录。请判断是否需要人工检查。');
        });
      }
    } catch {
      apply((_, j) => { j.note = j.sentAt ? '连接中断，恢复后仅核对回执。' : '暂时无法连接，等待重试。'; });
    }
  }
  async function tick() {
    if (busy || closed || (!db && !existsSync(file))) return;
    busy = true;
    try {
      const rows = store().prepare('SELECT data FROM teams WHERE active=1 ORDER BY updated').all();
      if (!rows.length) { checked.clear(); return; }
      const tasks = await provider.tasks();
      const jobs = new Set<string>();
      const work: (() => Promise<void>)[] = [];
      for (const row of rows) {
        const p = publish(JSON.parse(String(row.data)) as TeamProject);
        const occupied = new Set<string>();
        for (const j of p.jobs) {
          if (j.state === 'done' || occupied.has(j.to)) continue;
          occupied.add(j.to);
          if (j.state === 'blocked') continue;
          jobs.add(j.id);
          const m = [p.leader, ...p.members].find(m => m.key === j.to)!;
          work.push(() => run(p,j,m,tasks.find(t => t.id === m.id)));
        }
      }
      for (const id of checked.keys()) if (!jobs.has(id)) checked.delete(id);
      const next = async () => { while (!closed && work.length) await work.shift()!(); };
      await Promise.all([next(), next(), next()]);
    } finally { busy = false; }
  }
  // Materialize existing projects on upgrade, without advancing them or contacting a session.
  if (existsSync(file)) {
    try { list(); } catch { console.warn('共享目录等待下次刷新。'); }
  }
  const timer = interval ? setInterval(() => void tick().catch(() => console.warn('协作项目暂时无法刷新')), interval).unref() : undefined;
  async function handle(request: IncomingMessage, url: URL, origin: string) {
    const path = /^\/api\/v2\/(?:delegations\/)?teams(?:\/([a-f\d-]+)(\/workspace)?)?$/.exec(url.pathname);
    if (!path || (url.search && (!path[2] || request.method !== 'GET'))) throw new SyncError(404,'未识别的协作操作。');
    if (request.method === 'GET' && !path[1]) {
      return { coordination:1, bindings:true, sharedWorkspace:true, projects:list() };
    }
    if (request.method === 'GET' && path[2]) {
      const p=load(path[1]);
      const index=url.searchParams.get('index');
      if (index!==null) return {text:workspace.index(p,index)};
      const name=url.searchParams.get('file');
      return name === null ? workspace.describe(p) : workspace.download(p,name);
    }
    if (request.method !== 'POST' || request.headers.origin !== origin || request.headers['x-agent-lookout-action'] !== 'board-delegation'
      || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')
      || !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new SyncError(403, '请在看板内操作。');
    const raw = await limitedBytes(request.iterator({ destroyOnReturn: false }), path[2] ? 6*1024*1024 : 98304);
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { fail('无效的项目内容。'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail('无效的项目内容。');
    if (path[2]) {
      if (typeof body.name !== 'string' || typeof body.base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.base64))
        fail('请提供文件名和文件内容。');
      const bytes=Buffer.from(body.base64,'base64');
      if (bytes.toString('base64')!==body.base64) fail('文件编码无效。');
      return workspace.put(load(path[1]),body.name,bytes);
    }
    try { return path[1] ? update(path[1], body.revision, body) : await create(body); }
    catch (error) {
      if (error instanceof TeamInputError) fail(error.message);
      throw error;
    }
  }
  return { handle, create, update, tick, load, list, workspace, close() { closed = true; clearInterval(timer); db?.close(); } };
}
