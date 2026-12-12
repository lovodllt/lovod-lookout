import { useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, CirclePause, Clock3, ListChecks, MessagesSquare, NotebookText, Play, Plus, RotateCcw, Users, Workflow } from "lucide-react";
import { changeTeam, createTeam } from "../api";
import { ago, clock, dayLabel, TOOL_META } from "../format";
import { qualifiedId, sessionCode, sessionSearch } from "../logic/delegation";
import type { TeamChange, TeamJob, TeamParticipant, TeamProject, TeamScope } from "../../../agent-board-preview/teamTypes";
import type { Task } from "../types";
import type { Collaboration } from "../store";
import { Modal } from "./Modal";
import { TeamLimits, hosting } from "./TeamLimits";
import { ToolMark } from "./ui";
import "./teams.css";

type Project = TeamProject & { scope: TeamScope };
const stages = { planning:"拟定分工", review:"等你批准", running:"协作中", summary:"领导者汇总中", delivered:"待验收", verified:"已验收", cancelled:"已停止" };
const jobStates = { ready:"待发送", sending:"核对回执", queued:"已排队", processing:"执行中", done:"已交付", blocked:"需处理" };
const kinds = { plan:"规划", work:"任务", ask:"咨询", followup:"答复", summary:"汇总" };
const amount = (n: number) => n.toLocaleString("zh-CN");
function usage(jobs: TeamJob[]) {
  const completed = jobs.filter(j => j.state === "done" && j.sentAt);
  return { used:completed.reduce((n,j) => n + (j.tokens ?? 0),0), unknown:completed.some(j => j.tokens == null) };
}

function ProjectCard({ p, tasks, now, open, expanded, toggle, refresh, shared }: {
  p: Project; tasks: Map<string, Task>; now: number; open: (t:Task) => void; expanded:boolean; toggle:()=>void;
  refresh:()=>void; shared:boolean;
}) {
  const [tab,setTab] = useState<"work"|"log"|"notes">("work");
  const [dialog,setDialog] = useState<"review"|"cancel"|"budget"|"record"|"repeat"|"retry">();
  const [selected,setSelected] = useState<TeamJob>();
  const [text,setText] = useState("");
  const [fields,setFields] = useState<Record<string,string>>({});
  const [notes,setNotes] = useState("");
  const [budget,setBudget] = useState("");
  const [rounds,setRounds] = useState(2);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const revision = useRef(0);
  const request = useRef({ key:"", id:"" });
  const roster = [p.leader,...p.members];
  const plan = p.jobs[0];
  const active = ["running","summary","planning"].includes(p.stage);
  const blocked = p.jobs.some(j => j.state === "blocked");
  const assigned = Object.keys(p.assignments);
  const { used, unknown } = usage(p.jobs);
  const capped = p.budget > 0 && (unknown || used >= p.budget) && p.jobs.some(j => j.state === "ready");
  const lastWork = (key:string) => p.jobs.filter(j => j.to === key && (j.kind === "work" || j.kind === "followup")).at(-1);
  const done = assigned.filter(k => lastWork(k)?.state === "done" && !p.jobs.some(j => j.kind === "ask" && j.from === k && j.state !== "done")).length;
  const report = p.jobs.find(j => j.kind === "summary");
  const count = Object.values(fields).filter(t => t.trim()).length;
  const state = p.paused ? "已暂停" : blocked && active ? "需处理" : capped && active ? "预算暂停" : stages[p.stage];
  const address = (key:string) => key === "L" ? "领导者" : key === "user" ? "你" : key === "team" ? "全体成员" : key;
  function show(mode: NonNullable<typeof dialog>, j?: TeamJob) {
    setDialog(mode); setSelected(j); setError(""); setText(""); setNotes(p.notes); setFields(p.assignments);
    setBudget(String(p.budget || "")); setRounds(p.rounds); revision.current = p.revision;
  }
  async function act(change: TeamChange | "repeat") {
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (change === "repeat") {
        const fields = { title:"", leader:p.leader.id, goal:text, notes, rounds, budget:Number(budget),
          members:p.members.map(m => ({id:m.id, hint:m.hint})) };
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
    if (!active || p.paused || (j.state !== "blocked" && !(j.state === "ready" && j.note && !j.sentAt))) return;
    return <div className="team-tools">
      {j.canRetry && <button onClick={() => show("retry",j)}>重新发送</button>}
      <button onClick={() => show("record",j)}>补录结果</button>
    </div>;
  }
  const disabled = busy || (!!dialog && dialog !== "repeat" && revision.current !== p.revision);
  return <article className="team-card" data-stage={p.stage}>
    <button className="team-title" onClick={toggle} aria-expanded={expanded}>
      <span className="team-symbol"><Workflow size={20}/></span>
      <span className="team-heading"><strong>{p.title}</strong><small>{hosting(p.scope,shared)} · {p.leader.title} · {p.members.length} 位成员</small></span>
      <span className="team-badge" data-attention={blocked || capped || p.stage==="review" || p.stage==="delivered"}>{state}</span>
      <ChevronDown size={16} />
    </button>
    {expanded && <div className="team-content">
      {p.title !== p.goal && <p className="team-goal">{p.goal}</p>}
      <div className="team-stats">
        <span><ListChecks size={14}/> {p.stage === "review" || p.stage === "planning" ? "尚未派单" : "交付 " + done + " / " + assigned.length}</span>
        <span><MessagesSquare size={14}/> 咨询 {p.jobs.filter(j => j.kind === "ask").length} / {p.rounds}</span>
        <span>{unknown && !used ? "用量未上报" : amount(used) + (unknown ? "+" : "") + " Token"}{p.budget > 0 && " / " + amount(p.budget)}</span>
        <span><Clock3 size={13}/> {ago(p.updatedAt,now)}</span>
      </div>
      {p.stage === "review" && <div className="team-callout"><span>{p.warning || "领导者已提出分工。可以调整任务或让部分成员待命。"}</span>
        <button className="team-primary" onClick={() => show("review")}>审核分工</button></div>}
      {active && capped && <div className="team-callout">{unknown ? "有回合未上报用量，无法核对预算。" : "已达到预算。"}已暂停新投递。<button onClick={() => show("budget")}>调整预算</button></div>}
      {report?.result && <div className="team-report"><strong>领导者汇总</strong><p>{report.result}</p></div>}
      <div className="team-tabs">
        <button aria-pressed={tab==="work"} onClick={() => setTab("work")}><Users size={15}/>任务</button>
        <button aria-pressed={tab==="log"} onClick={() => setTab("log")}><MessagesSquare size={15}/>交流 {p.jobs.length}</button>
        <button aria-pressed={tab==="notes"} onClick={() => setTab("notes")}><NotebookText size={15}/>资料</button>
      </div>
      {tab==="work" && <div className="team-roster">{roster.map(m => {
        const relevant = p.jobs.filter(j => j.to === m.key);
        const pending = relevant.find(j => j.state !== "done");
        const last = pending || relevant.at(-1);
        const task = m.key === "L" ? "拟定分工、汇总成员结果" : p.assignments[m.key];
        const memberUsage = usage(relevant);
        const status = p.stage === "cancelled" ? "已停止跟踪" : pending ? kinds[pending.kind] + " · " + jobStates[pending.state]
          : p.stage === "review" && task && m.key !== "L" ? "待批准" : !last ? "待命" : m.key === "L" && !report ? "等待成员" : "已交付";
        return <div className="team-row" key={m.key}>
          {endpoint(m)}
          <span className="team-job-state">{status}{(memberUsage.used > 0 || memberUsage.unknown) &&
            <small>{memberUsage.unknown && !memberUsage.used ? "用量未上报" : amount(memberUsage.used)+(memberUsage.unknown ? "+" : "")+" Token"}</small>}</span>
          {task && <p>{task}</p>}
          {last?.note && <p className="team-hint">{last.note}</p>}
          {last && actions(last)}
          {m.key !== "L" && lastWork(m.key)?.result && <details><summary>查看交付</summary><p>{lastWork(m.key)?.result}</p></details>}
        </div>;
      })}</div>}
      {tab==="notes" && <div className="team-notes"><strong>共享资料与验收标准</strong><p>{p.notes || "未附共享资料"}</p>
        {p.members.filter(m => m.hint).map(m => <p key={m.key}>{m.key} · {m.hint}</p>)}
        <small>成员备注只随规划请求发给领导者。交流页可核对各轮实际内容。</small></div>}
      {tab==="log" && <div className="team-log">{p.jobs.map(j =>
        <details key={j.id}><summary>{address(j.from)} → {address(j.to)} · {kinds[j.kind]} · {jobStates[j.state]}
          <small>{dayLabel(j.sentAt ?? j.createdAt,now)} {clock(j.sentAt ?? j.createdAt)}</small></summary>
          <p>{j.text}</p>{j.result && <p className="team-answer">{j.result}</p>}{j.note && <p>{j.note}</p>}{actions(j)}</details>)}</div>}
      <div className="team-tools">
        {active && <><button disabled={busy} onClick={() => void act({action:p.paused?"resume":"pause"})}>
          {p.paused ? <Play size={14}/> : <CirclePause size={14}/>}{p.paused ? "继续项目" : "暂停项目"}</button>
          {!capped && <button onClick={() => show("budget")}>调整预算</button>}</>}
        {p.stage === "delivered" && <button className="team-primary" disabled={busy} onClick={() => void act({action:"verify"})}><Check size={14}/>验收通过</button>}
        {p.stage!=="verified" && p.stage!=="cancelled" && <button disabled={busy} onClick={() => show("cancel")}>停止项目</button>}
        {!active && p.stage!=="review" && <button onClick={() => show("repeat")}><RotateCcw size={14}/>原班成员再开一轮</button>}
      </div>
      {!dialog && error && <p className="c-failed" role="alert">{error}</p>}
    </div>}
    {dialog && <Modal title={{review:"审核分工",repeat:"原班成员再开一轮",cancel:"停止项目",retry:"重新发送",record:"补录结果",budget:"调整预算"}[dialog]}
      className="delegate-modal team-dialog" onClose={() => { if (!busy) {setDialog(undefined);setError("");} }}>
      <form className="api-form" onSubmit={e => {
        e.preventDefault();
        if (disabled) return;
        if (dialog === "review") void act({action:"approve",assignments:fields,rounds,budget:Number(budget)});
        else if (dialog === "repeat") void act("repeat");
        else if (dialog === "record" && selected) void act({action:"record",job:selected.id,result:text});
        else if (dialog === "retry" && selected) void act({action:"retry",job:selected.id});
        else if (dialog === "budget") void act({action:"budget",budget:Number(budget)});
        else if (dialog === "cancel") void act({action:"cancel"});
      }}>
        {dialog==="review" && <>
          <strong>{p.goal}</strong>
          {p.notes && <p className="api-note">{p.notes}</p>}
          <details open={!!p.warning}><summary>领导者原回复</summary><pre className="del-preview">{plan.result}</pre></details>
          <span className="api-note">每人只收到目标、共享资料和自己的分工。留空的成员不会收到消息。</span>
          {p.members.map(m => <div className="team-review" key={m.key}>
            <strong>{m.key} · {m.title}</strong><small>{m.device} · {m.tool} · #{m.id.slice(-7)}</small>
            {m.hint && <span className="api-note">{m.hint}</span>}
            <textarea aria-label={m.key+" 的分工"} rows={3} maxLength={1200} placeholder="留空待命" value={fields[m.key] ?? ""}
              onChange={e => setFields({...fields,[m.key]:e.target.value})}/>
          </div>)}
        </>}
        {dialog==="repeat" && <>
          <strong>领导者 · {p.leader.title}</strong>
          {p.members.map(m => <span key={m.key}>{m.key} · {m.title} · {m.device} · #{m.id.slice(-7)}</span>)}
          <label className="api-field">新目标<textarea required maxLength={1400} value={text} onChange={e => setText(e.target.value)}/></label>
          <label className="api-field">共享资料<textarea maxLength={1100} value={notes} onChange={e => setNotes(e.target.value)}/></label>
          <span className="api-note">保留成员备注，另建项目并重新审批分工。不会自动附上旧的交流记录。</span>
        </>}
        {(dialog==="review" || dialog==="repeat") && <TeamLimits rounds={rounds} setRounds={setRounds} budget={budget} setBudget={setBudget}/>}
        {dialog==="review" && <span className="api-note">批准后自动发送给 {count} 位成员，允许参与者之间最多 {rounds} 次定向问答，最后自动发给领导者汇总一次。不会自动批准原会话的权限请求。</span>}
        {dialog==="budget" && <label className="api-field">新的 Token 预算（留空关闭）<input type="number" min={0} max={10000000}
          value={budget} onChange={e => setBudget(e.target.value)}/></label>}
        {dialog==="cancel" && <p>停止后不再投递和跟踪。已发出的消息、排队任务和正在运行的回合由原会话继续处理。</p>}
        {(dialog==="record" || dialog==="retry") && <><span>{selected?.to} · 请先核对原会话，避免重复执行。</span>
          <pre className="del-preview">{selected?.text}</pre>
          {dialog==="record" && <label className="api-field">补录后将继续协作<textarea required rows={4} maxLength={2400} value={text} onChange={e => setText(e.target.value)}/></label>}</>}
        {disabled && !busy && <p className="c-failed">项目状态已更新，请关闭后重新核对。</p>}
        {error && <p className="c-failed" role="alert">{error}</p>}
        <div className="api-actions"><button type="submit" className="api-primary" disabled={disabled || (dialog==="review" && !count)}>
          {busy ? "处理中…" : {review:"批准并执行",repeat:"请领导者拟定分工",cancel:"确认停止",budget:"保存预算",record:"确认补录",retry:"确认重发"}[dialog]}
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
    {visible.map(p => <ProjectCard key={p.scope+p.id} p={p} tasks={byId} now={now}
      expanded={p.id===current} toggle={() => setChosen(p.id===current?"":p.id)} open={open}
      refresh={refresh} shared={scopes.includes("desktop") || tasks.some(t => !!t.deviceId)}/>)}
    {!visible.length && !error && <div className="collab-empty team-empty">
      <Workflow size={30}/>
      <h2>{loading ? "正在同步…" : search ? "没有匹配的项目" : "让领导者先拟定分工"}</h2>
      {!loading && !search && <><p>选定会话和目标。你批准方案后，看板会自动投递、收集结果并交给领导者汇总。</p>
        <button className="team-primary" onClick={create}><Plus size={16}/>新建协作项目</button></>}
    </div>}
  </div>;
}
