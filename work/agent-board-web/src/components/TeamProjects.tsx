import { useRef, useState } from "react";
import { ArrowUpRight, Link2, Unlink, MessageSquareText, Check, ChevronDown, CirclePause, Clock3, ListChecks, MessagesSquare, FolderOpen, Play, Plus, RotateCcw, Users, Workflow } from "lucide-react";
import { DEMO, changeTeam, createTeam } from "../api";
import { ago, clock, dayLabel, TOOL_META } from "../format";
import { qualifiedId, sessionCode, sessionSearch } from "../logic/delegation";
import type { TeamChange, TeamJob, TeamParticipant, TeamProject, TeamScope } from "../../../agent-board-preview/teamTypes";
import type { Task } from "../types";
import type { Collaboration } from "../store";
import { Modal } from "./Modal";
import { defaultPolicy, TeamMode, TeamLimits, hosting } from "./TeamLimits";
import { workText } from "../../../agent-board-preview/teamFlow";
import { ToolMark } from "./ui";
import { TeamSpace } from "./TeamSpace";
import "./teams.css";

type Project = TeamProject & { scope: TeamScope };
const stages = { planning:"拟定分工", review:"等你批准", running:"协作中", summary:"领导者汇总中", delivered:"待验收", verified:"已验收", cancelled:"已停止" };
const jobStates = { ready:"待发送", sending:"核对回执", queued:"已排队", processing:"执行中", done:"已交付", blocked:"需处理" };
const kinds = { plan:"规划", work:"任务", ask:"咨询", followup:"继续执行", summary:"汇总", consult:"领导者介入", moderate:"主持讨论", notice:"项目通报" };
const triggerText = {question:"成员请示",blocked:"成员遇阻",dispute:"意见分歧",progress:"阶段成果",failure:"执行异常",quiet:"无新进展"};
const kindOf = (job: TeamJob) => job.trigger ? triggerText[job.trigger] : kinds[job.kind];
const amount = (n: number) => n.toLocaleString("zh-CN");
function usage(jobs: TeamJob[]) {
  const completed = jobs.filter(j => j.state === "done" && j.sentAt);
  return { used:completed.reduce((n,j) => n + (j.tokens ?? 0),0), unknown:completed.some(j => j.tokens == null) };
}

function ProjectCard({ p, tasks, now, open, expanded, toggle, refresh, shared, enhanced, bindings, workspace, inChat, draft }: {
  p: Project; tasks: Map<string, Task>; now: number; open: (t:Task,chat?:boolean) => void; expanded:boolean; toggle:()=>void;
  refresh:()=>void; shared:boolean; enhanced:boolean; bindings:boolean; workspace:boolean; inChat?:boolean; draft?:string;
}) {
  const [tab,setTab] = useState<"work"|"log"|"notes">("work");
  const [dialog,setDialog] = useState<"bind"|"unbind"|"review"|"cancel"|"budget"|"record"|"repeat"|"retry">();
  const [selected,setSelected] = useState<TeamJob>();
  const [text,setText] = useState("");
  const [fields,setFields] = useState<Record<string,string>>({});
  const [notes,setNotes] = useState("");
  const [budget,setBudget] = useState("");
  const [policy,setPolicy] = useState(p.policy ?? defaultPolicy);
  const [prompts,setPrompts] = useState<Record<string,string>>({});
  const [manual,setManual] = useState(false);
  const [rounds,setRounds] = useState(2);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const revision = useRef(0);
  const request = useRef({ key:"", id:"" });
  const roster = [p.leader,...p.members];
  const plan = p.jobs.find(j => j.kind === "plan");
  const quiet = (j:TeamJob) => p.jobs.some(evt => evt.related === j.id && evt.trigger === "quiet");
  const events = p.jobs.filter(j => j.kind === "consult" && !(j.state === "done" && !j.sentAt));
  const preview = (key:string) => workText({...p,round:1,policy,rounds,jobs:[],
    assignments:Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.trim()])),
    members:p.members.map(m=>({...m,prompt:prompts[m.key]?.trim()}))},key,fields[key].trim());
  const unlimited = p.policy?.unlimited || (workspace && p.stage === "review");
  const active = ["running","summary","planning"].includes(p.stage);
  const blocked = p.jobs.some(j => j.state === "blocked" || (j.state !== "done" && quiet(j)));
  const assigned = Object.keys(p.assignments);
  const { used, unknown } = usage(p.jobs);
  const capped = p.budget > 0 && (unknown || used >= p.budget) && p.jobs.some(j => j.state === "ready");
  const lastWork = (key:string) => p.jobs.filter(j => j.to === key && (j.kind === "work" || j.kind === "followup")).at(-1);
  const waiting = (key:string) => p.jobs.find(j => (j.kind === "ask" || j.kind === "consult") && j.from === key && j.state !== "done");
  const done = assigned.filter(k => lastWork(k)?.state === "done" && !waiting(k)).length;
  const report = p.jobs.find(j => j.kind === "summary");
  const count = Object.values(fields).filter(t => t.trim()).length;
  const state = p.paused ? "已暂停" : blocked && active ? "需处理" : capped && active ? "预算暂停" : stages[p.stage];
  const address = (key:string) => key === "L" ? "领导者" : key === "user" ? "你" : key === "team" ? "全体成员" : key;
  function show(mode: NonNullable<typeof dialog>, j?: TeamJob) {
    setDialog(mode); setSelected(j); setError(""); setText(""); setNotes(p.notes); setFields(p.assignments);
    setPolicy({...(p.policy ?? defaultPolicy), unlimited:workspace || undefined}); setManual(!!p.manualPlan);
    if (mode === "repeat") { setNotes(""); setText(""); }
    setPrompts(Object.fromEntries(p.members.map(m => [m.key,m.prompt ?? ""])));
    setBudget(String(p.budget || "")); setRounds(p.rounds); revision.current = p.revision;
  }
  async function act(change: TeamChange | "repeat") {
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (change === "repeat") {
        const fields = { title:"", leader:p.leader.id, goal:text, notes, rounds, budget:Number(budget),
          policy: enhanced ? policy : undefined, assignments:manual ? p.assignments : undefined,
          previous:p.bindingId ? {id:p.id,bindingId:p.bindingId,revision:revision.current} : undefined,
          members:p.members.map(m => ({id:m.id, hint:m.hint, prompt:prompts[m.key]})) };
        const key = JSON.stringify(fields);
        if (request.current.key !== key) request.current = { key, id:crypto.randomUUID() };
        await createTeam(p.scope, { ...fields,id:request.current.id });
        request.current.key = "";
      } else {
        await changeTeam(p.scope, { ...p, revision:dialog ? revision.current : p.revision }, change);
      }
      setDialog(undefined);
    } catch (e) { setError(e instanceof Error ? e.message : "操作失败，请刷新核对。"); }
    finally { setBusy(false); refresh(); }
  }
  function endpoint(m: TeamParticipant) {
    const t = tasks.get(m.id);
    return <button className="team-person" type="button" disabled={!t} onClick={() => t && open(t)} title={m.title}>
      {t && <ToolMark tool={t.tool} size={25} />}
      <span><strong>{address(m.key)} · {t?.meta?.alias || m.title}</strong>
        <small>{m.device} · {t ? TOOL_META[t.tool].name : m.tool} · {t ? sessionCode(t) : "#" + m.id.slice(-7)}
          {(!t || t.deviceOnline === false) && " · 当前不可用"}</small></span>
      {t && <ArrowUpRight size={14}/>}
    </button>;
  }
  function actions(j:TeamJob) {
    if (!active || p.paused || j.state === "done" || (j.state !== "blocked" && !quiet(j) && !(j.state === "ready" && j.note && !j.sentAt))) return;
    return <div className="team-tools">
      {j.canRetry && <button onClick={() => show("retry",j)}>重新发送</button>}
      <button onClick={() => show("record",j)}>补录结果</button>
    </div>;
  }
  const disabled = busy || (!!dialog && dialog !== "repeat" && revision.current !== p.revision);
  return <article className="team-card" data-stage={p.stage}>
    <button className="team-title" onClick={toggle} aria-expanded={expanded}>
      <span className="team-symbol"><Workflow size={20}/></span>
      <span className="team-heading"><strong>{p.bindingId && <Link2 className="team-pin" size={15} aria-label="长期绑定" />}{p.title}</strong><small>{p.policy?.mode === "discuss" ? "讨论" : "执行"} · {p.manualPlan ? "手动分工" : "领导者分工"} · {DEMO ? "演示" : hosting(p.scope,shared)} · {p.leader.title} · {p.members.length} 位成员</small></span>
      <span className="team-badge" data-attention={blocked || capped || p.stage==="review" || p.stage==="delivered"}>{state}</span>
      <ChevronDown size={16} />
    </button>
    {expanded && <div className="team-content">
      {bindings && <div className="team-binding-bar">
        <span><Link2 size={15}/>{p.bindingId ? "长期团队" : p.seriesId ? "历史轮次" : "单次项目"}</span>
        {!inChat && tasks.has(p.leader.id) && <button type="button" title="打开领导者会话" aria-label="打开领导者会话"
          onClick={()=>open(tasks.get(p.leader.id)!,true)}><MessageSquareText size={16}/>领导者</button>}
        {p.bindingId && !active && p.stage!=="review" && <button type="button" className="team-primary" onClick={()=>show("repeat")}><Plus size={15}/>新一轮</button>}
        <button type="button" className="desk-icon" title={p.bindingId ? "解除团队绑定" : "绑定为长期团队"}
          aria-label={p.bindingId ? "解除团队绑定" : "绑定为长期团队"} onClick={()=>show(p.bindingId ? "unbind" : "bind")}>
          {p.bindingId ? <Unlink size={16}/> : <Link2 size={16}/>}</button>
      </div>}
      {p.title !== p.goal && <p className="team-goal">{p.goal}</p>}
      <div className="team-stats">
        <span><ListChecks size={14}/> {p.stage === "review" || p.stage === "planning" ? "尚未派单" : "交付 " + done + " / " + assigned.length}</span>
        {p.policy?.mode==="discuss" && <span>讨论 {p.round ?? 0}{!unlimited && " / "+p.policy.maxRounds} 轮</span>}
        {p.policy && <span>领导者介入 {events.length}{!unlimited && " / "+p.policy.interventions}</span>}
        <span><MessagesSquare size={14}/> 咨询 {p.jobs.filter(j => j.kind === "ask").length}{!unlimited && " / "+p.rounds}</span>
        <span>{unknown && !used ? "用量未上报" : amount(used) + (unknown ? "+" : "") + " Token"}{p.budget > 0 && " / " + amount(p.budget)}</span>
        <span><Clock3 size={13}/> {ago(p.updatedAt,now)}</span>
      </div>
      {p.workspaceError && <div className="team-callout" role="alert">共享目录不可用，已暂停新投递。请检查托管端目录权限。</div>}
      {p.stage === "review" && <div className="team-callout"><span>{p.warning || (p.manualPlan ? "手动分工已保存，尚未投递。请核对每位成员的指令。" : "领导者已提出分工。可以调整任务或让部分成员待命。")}</span>
        <button className="team-primary" disabled={p.workspaceError} onClick={() => show("review")}>审核分工</button></div>}
      {active && capped && <div className="team-callout">{unknown ? "有回合未上报用量，无法核对预算。" : "已达到预算。"}已暂停新投递。<button onClick={() => show("budget")}>调整预算</button></div>}
      {active && events.filter(evt=>evt.trigger==="quiet" || evt.trigger==="failure").map(evt => {
        const origin = p.jobs.find(j => j.id === evt.related);
        if (!origin || origin.state === "done") return null;
        return <div key={evt.id} className="team-callout team-attention">
          <span>{evt.from} · {kindOf(evt)}　{evt.result || "等待领导者处理建议。"}</span>
        </div>;
      })}
      {report?.result && <div className="team-report"><strong>领导者汇总</strong><p>{report.result}</p></div>}
      <div className="team-tabs">
        <button aria-pressed={tab==="work"} onClick={() => setTab("work")}><Users size={15}/>任务</button>
        <button aria-pressed={tab==="log"} onClick={() => setTab("log")}><MessagesSquare size={15}/>交流 {p.jobs.length}</button>
        <button aria-pressed={tab==="notes"} onClick={() => setTab("notes")}><FolderOpen size={15}/>{p.workspace ? "共享目录" : "资料"}</button>
      </div>
      {tab==="work" && <div className="team-roster">{roster.map(m => {
        const relevant = p.jobs.filter(j => j.to === m.key);
        const pending = relevant.find(j => j.state !== "done");
        const last = pending || relevant.at(-1);
        const task = m.key === "L" ? (p.manualPlan ? "按事件提供指导、汇总成员结果" : "拟定分工、按事件指导、汇总结果") : p.currentTasks?.[m.key] ?? p.assignments[m.key];
        const memberUsage = usage(relevant);
        const status = p.stage === "cancelled" ? "已停止跟踪" : pending ? kindOf(pending) + " · " + jobStates[pending.state]
          : waiting(m.key) ? "等待答复" : p.stage === "review" && task && m.key !== "L" ? "待批准" : !last ? "待命" : m.key === "L" && !report ? "等待成员" : "已交付";
        return <div className="team-row" key={m.key}>
          {endpoint(m)}
          <span className="team-job-state">{status}{(memberUsage.used > 0 || memberUsage.unknown) &&
            <small>{memberUsage.unknown && !memberUsage.used ? "用量未上报" : amount(memberUsage.used)+(memberUsage.unknown ? "+" : "")+" Token"}</small>}</span>
          {task && <p>{task}</p>}
          {m.prompt && <p className="team-extra">补充提示 · {m.prompt}</p>}
          {last?.note && <p className="team-hint">{last.note}</p>}
          {last && actions(last)}
          {m.key !== "L" && lastWork(m.key)?.result && <details><summary>查看成员回复</summary><p>{lastWork(m.key)?.result}</p></details>}
        </div>;
      })}</div>}
      {tab==="notes" && p.workspace && <TeamSpace key={p.id} project={p}/>}
      {tab==="notes" && <div className="team-notes"><strong>共享资料与验收标准</strong><p>{p.notes || "未附共享资料"}</p>
        {p.members.filter(m => m.hint).map(m => <p key={m.key}>{m.key} · {m.hint}</p>)}
        <small>分工参考只在拟稿时给领导者。补充提示只附给对应成员，同一看板可查看项目记录。</small></div>}
      {tab==="log" && <div className="team-log">{p.jobs.map(j =>
        <details key={j.id}><summary>{j.round && p.policy?.mode === "discuss" && <b>第 {j.round} 轮　</b>}{address(j.from)} → {address(j.to)} · {kindOf(j)} · {j.state === "done" && !j.sentAt && !j.manual ? "已跳过" : jobStates[j.state]}
          <small>{dayLabel(j.sentAt ?? j.createdAt,now)} {clock(j.sentAt ?? j.createdAt)}</small></summary>
          <p>{j.text}</p>{j.result && <p className="team-answer">{j.result}</p>}{j.note && <p>{j.note}</p>}{actions(j)}</details>)}</div>}
      <div className="team-tools">
        {active && <><button disabled={busy} onClick={() => void act({action:p.paused?"resume":"pause"})}>
          {p.paused ? <Play size={14}/> : <CirclePause size={14}/>}{p.paused ? "继续项目" : "暂停项目"}</button>
          {!capped && <button onClick={() => show("budget")}>调整预算</button>}</>}
        {p.stage === "delivered" && <button className="team-primary" disabled={busy} onClick={() => void act({action:"verify"})}><Check size={14}/>验收通过</button>}
        {p.stage!=="verified" && p.stage!=="cancelled" && <button disabled={busy} onClick={() => show("cancel")}>停止项目</button>}
        {!p.bindingId && !active && p.stage!=="review" && <button onClick={() => show("repeat")}><RotateCcw size={14}/>原班成员再开一轮</button>}
      </div>
      {!dialog && error && <p className="c-failed" role="alert">{error}</p>}
    </div>}
    {dialog && <Modal title={{bind:"绑定为长期团队",unbind:"解除团队绑定",review:"审核分工",repeat:p.bindingId ? "团队新一轮" : "原班成员再开一轮",cancel:"停止项目",retry:"重新发送",record:"补录结果",budget:"调整预算"}[dialog]}
      className="delegate-modal team-dialog" onClose={() => { if (!busy) {setDialog(undefined);setError("");} }}>
      <form className="api-form" onSubmit={e => {
        e.preventDefault();
        if (disabled) return;
        if (dialog === "bind") void act({action:"bind"});
        else if (dialog === "unbind" && p.bindingId) void act({action:"unbind",bindingId:p.bindingId});
        else if (dialog === "review") void act({action:"approve",assignments:fields,rounds,budget:Number(budget),policy:enhanced ? policy : undefined,prompts:enhanced ? prompts : undefined});
        else if (dialog === "repeat") void act("repeat");
        else if (dialog === "record" && selected) void act({action:"record",job:selected.id,result:text});
        else if (dialog === "retry" && selected) void act({action:"retry",job:selected.id});
        else if (dialog === "budget") void act({action:"budget",budget:Number(budget)});
        else if (dialog === "cancel") void act({action:"cancel"});
      }}>
        {(dialog==="bind" || dialog==="unbind") && <>
          <strong>{p.leader.title} · {p.members.length} 位成员</strong>
          <p>{dialog==="bind" ? "保留团队和补充提示，今后可从领导者会话发起执行或讨论。不会发送消息。" :
            "停止复用这组成员。保留历史和正在进行的任务，解绑不会停止当前项目。"}</p>
        </>}
        {dialog==="review" && <>
          <strong>{p.goal}</strong>
          {p.notes && <p className="api-note">{p.notes}</p>}
          {plan && <details open={!!p.warning}><summary>领导者原回复</summary><pre className="del-preview">{plan.result}</pre></details>}
          {enhanced && <TeamMode policy={policy} setPolicy={setPolicy} />}
          <span className="api-note">{policy.unlimited ? "参与成员互见会话 ID 和职责。补充提示只发给对应成员。" : "每位成员收到共同目标、共享资料、自己的分工和补充提示。"}分工留空则待命。</span>
          {p.members.map(m => <div className="team-review" key={m.key}>
            <strong>{m.key} · {m.title}</strong><small>{m.device} · {m.tool} · #{m.id.slice(-7)}</small>
            {m.hint && <span className="api-note">分工参考 · {m.hint}</span>}
            <textarea aria-label={m.key+" 的分工"} rows={3} maxLength={1200} placeholder="留空待命" value={fields[m.key] ?? ""}
              onChange={e => setFields({...fields,[m.key]:e.target.value})}/>
            {enhanced && <label className="api-field">{m.key} · 补充提示
              <textarea rows={2} maxLength={800} placeholder="仅附给该成员" value={prompts[m.key] ?? ""}
                onChange={e=>setPrompts({...prompts,[m.key]:e.target.value})}/></label>}
            {enhanced && fields[m.key]?.trim() && <details><summary>预览实际指令</summary><pre className="del-preview">{preview(m.key)}</pre></details>}
          </div>)}
        </>}
        {dialog==="repeat" && <>
          <strong>领导者 · {p.leader.title}</strong>
          {p.bindingId && <div className="team-switch" role="group" aria-label="下一轮分工方式">
            <button type="button" aria-pressed={!manual} onClick={()=>setManual(false)}>领导者重新分工</button>
            <button type="button" aria-pressed={manual} disabled={!assigned.length} onClick={()=>setManual(true)}>沿用分工并审核</button>
          </div>}
          {enhanced && <TeamMode policy={policy} setPolicy={setPolicy} />}
          {p.members.map(m => <span key={m.key}>{m.key} · {m.title} · {m.device} · #{m.id.slice(-7)}</span>)}
          <label className="api-field">新目标<textarea required maxLength={1400} value={text} onChange={e => setText(e.target.value)}/></label>
          {draft?.trim() && <button className="pick-link" type="button" disabled={draft.trim().length>1400}
            onClick={()=>setText(draft.trim())}>使用当前聊天草稿{draft.trim().length>1400 && "（请先缩短至 1400 字）"}</button>}
          <label className="api-field">共享资料<textarea maxLength={1100} value={notes} onChange={e => setNotes(e.target.value)}/></label>
          <span className="api-note">保留成员和补充提示。{p.bindingId && workspace ? "沿用共享目录，本轮记录单独保存。" : "新建独立项目。"}{manual ? "先审核，批准后才投递。" : "只向领导者发送规划请求，成员任务仍需你批准。"}</span>
        </>}
        {(dialog==="review" || dialog==="repeat") && <TeamLimits policy={enhanced ? policy : undefined} setPolicy={setPolicy} rounds={rounds} setRounds={setRounds} budget={budget} setBudget={setBudget}/>}
        {dialog==="review" && <span className="api-note">{DEMO ? "仅演示，使用模拟回执。" : "批准后自动投递。"}参与成员 {count} 位。{!policy.unlimited && <>成员咨询最多 {rounds} 次。</>}
          {enhanced && !policy.unlimited && <>领导者事件介入最多 {policy.interventions} 次。{policy.mode === "discuss" && <>讨论最多 {policy.maxRounds} 轮，主持与最终汇总另计。</>}</>}
          原客户端的权限请求仍需你处理。</span>}
        {dialog==="budget" && <label className="api-field">新的 Token 预算（留空关闭）<input type="number" min={0} max={10000000}
          value={budget} onChange={e => setBudget(e.target.value)}/></label>}
        {dialog==="cancel" && <p>停止后不再投递和跟踪。已发出的消息、排队任务和正在运行的回合由原会话继续处理。</p>}
        {(dialog==="record" || dialog==="retry") && <><span>{selected?.to} · 请先核对原会话，避免重复执行。</span>
          <pre className="del-preview">{selected?.text}</pre>
          {dialog==="record" && <label className="api-field">补录后将继续协作，原会话不会被停止<textarea required rows={4} maxLength={2400} value={text} onChange={e => setText(e.target.value)}/></label>}</>}
        {disabled && !busy && <p className="c-failed">项目状态已更新，请关闭后重新核对。</p>}
        {error && <p className="c-failed" role="alert">{error}</p>}
        <div className="api-actions"><button type="submit" className="api-primary" disabled={disabled || (dialog==="review" && !count)}>
          {busy ? "处理中…" : {bind:"确认绑定",unbind:"确认解绑",review:DEMO ? "模拟批准" : policy.mode === "discuss" ? "批准并讨论" : "批准并执行",repeat:manual ? "保存并审核分工" : "请领导者拟定分工",cancel:"确认停止",budget:"保存预算",record:"确认补录",retry:"确认重发"}[dialog]}
        </button></div>
      </form>
    </Modal>}
  </article>;
}

export function TeamProjects({ collab, tasks, now, open, search, create }: {
  collab:Collaboration; tasks:Task[]; now:number; open:(t:Task)=>void; search:string; create:()=>void;
}) {
  const { projects, scopes, refresh, loading, error } = collab.teams;
  const [chosen,setChosen] = useState<string>();
  const words = sessionSearch(search);
  const visible = projects.filter(p => {
    const fields = [p.title,p.goal,p.notes,...Object.values(p.assignments),...[p.leader,...p.members].flatMap(m=>[m.title,m.device,m.tool,m.project])].join(" ").toLowerCase();
    return words.every(w=>fields.includes(w));
  });
  const byId = new Map(tasks.map(t => [qualifiedId(t),t]));
  const current = chosen === "" ? "" : visible.some(p=>p.id===chosen) ? chosen : visible[0]?.id;
  return <div className="team-list">
    {error && <p className="c-failed" role="alert">协作项目读取失败，请刷新核对。</p>}
    {visible.slice().sort((a,b)=>Number(!!b.bindingId)-Number(!!a.bindingId)).map(p => <ProjectCard key={p.scope+p.id} p={p} tasks={byId} now={now}
      expanded={p.id===current} toggle={() => setChosen(p.id===current?"":p.id)} open={open}
      workspace={collab.teams.shared(p.scope)} bindings={collab.teams.bindings(p.scope)} enhanced={collab.teams.supports(p.scope)} refresh={refresh} shared={scopes.includes("desktop") || tasks.some(t => !!t.deviceId)}/>)}
    {!visible.length && !error && <div className="collab-empty team-empty">
      <Workflow size={30}/>
      <h2>{loading ? "正在同步…" : search ? "没有匹配的项目" : "创建协作项目"}</h2>
      {!loading && !search && <><p>选好会话后，可手动分工或让领导者拟稿。批准后开始执行或讨论。</p>
        <button className="team-primary" onClick={create}><Plus size={16}/>新建协作项目</button></>}
    </div>}
  </div>;
}

/** The leader's ordinary chat remains private unless the user explicitly creates a team round. */
export function LeaderTeams({ leader, collab, tasks, draft, open }: {
  leader:Task; collab:Collaboration; tasks:Task[]; draft?:string; open:(task:Task) => void;
}) {
  const [visible,setVisible] = useState(false);
  const [selected,setSelected] = useState<string>();
  const { projects, refresh, supports, bindings, scopes } = collab.teams;
  const linked = projects.filter(p => p.bindingId && p.leader.id === qualifiedId(leader));
  const current = linked.find(p=>p.bindingId === selected) || linked[0];
  if (!current) return null;
  const members = Object.keys(current.assignments);
  const done = members.filter(key => {
    const personal = current.jobs.filter(j => j.to === key && (j.kind === "work" || j.kind === "followup"));
    return personal.at(-1)?.state === "done" && !current.jobs.some(j=>j.from===key && j.state!=="done");
  });
  const blocked = current.jobs.some(j=>j.state==="blocked");
  const status = current.paused ? "暂停" : blocked ? "需处理" : stages[current.stage];
  const byId = new Map(tasks.map(t=>[qualifiedId(t),t]));
  return <>
    <button type="button" className="leader-strip" onClick={() => {setVisible(true);refresh();}} aria-label="查看团队进度" aria-haspopup="dialog">
      <Users size={16}/><strong>{linked.length>1 ? linked.length+" 个团队" : "团队"}</strong>
      <span>{current.title}</span><b>{status}{current.stage==="running" && " "+done.length+"/"+members.length}</b>
      <ChevronDown size={15}/>
    </button>
    {visible && <Modal title="团队进度" className="leader-dialog" icon={<Users size={16}/>} onClose={()=>setVisible(false)}>
      <div className="team-list">
        <small>普通聊天只发给领导者。点“新一轮”可沿用团队，执行和讨论都需重新审核分工。</small>
        {linked.map(p=><ProjectCard key={p.scope+p.id} p={p} tasks={byId} now={Date.now()} open={t=>{setVisible(false);open(t);}}
          expanded={current.id===p.id && selected!==""} toggle={()=>setSelected(current.id===p.id && selected!=="" ? "" : p.bindingId)} refresh={refresh}
          shared={scopes.includes("desktop") || !!leader.deviceId} enhanced={supports(p.scope)} workspace={collab.teams.shared(p.scope)} bindings={bindings(p.scope)}
          draft={draft} inChat />)}
      </div>
    </Modal>}
  </>;
}
