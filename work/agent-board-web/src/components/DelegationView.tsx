import { useEffect, useId, useState } from "react";
import {
  ArrowDown, ArrowUpRight, Check, CheckCircle2, ChevronDown, CircleDashed, CircleSlash, ClipboardCheck,
  Copy, FileCheck2, History, LoaderCircle, Monitor, Plus, RefreshCw, RotateCcw, Send, ShieldAlert, UserRound, Workflow,
} from "lucide-react";
import { DEMO, type DelegationAction } from "../api";
import { ago, clock, dayLabel, TOOL_META } from "../format";
import { approvalOf, canMessage, DELEGATION_FILTERS, DELEGATION_LABEL, messageOf, qualifiedId, sessionCode, sessionSearch, type DelegationFilter } from "../logic/delegation";
import { fresh, projectOf, titleOf } from "../logic/workspace";
import type { Collaboration } from "../store";
import type { Delegation, Task } from "../types";
import { ApprovalRequest } from "./ApprovalCard";
import { TeamProjects } from "./TeamProjects";
import { Modal } from "./Modal";
import { ToolMark } from "./ui";
import "../collaboration.css";

const descriptions = {
  dispatch: "确认发送", deliver: "登记交付", verify: "验收通过", reject: "退回修改", cancel: "停止跟踪", check: "核对回执",
};
const stateIcons = {
  pending: Send, accepted: CircleDashed, working: LoaderCircle, delivered: ClipboardCheck,
  verified: CheckCircle2, rejected: RotateCcw, cancelled: CircleSlash,
};

function Endpoint({ tool, title, task, onOpen }: {
  tool?: Delegation["toTool"]; title?: string; task?: Task; onOpen: (id: string) => void;
}) {
  const name = title || "我";
  const content = <>
    {tool ? <ToolMark tool={tool} size={25} /> : <span className="del-person"><UserRound size={14} /></span>}
    <span>{name}</span>
  </>;
  const description = tool ? TOOL_META[tool].name + " · " + name : name;
  return task ? <button type="button" onClick={() => onOpen(task.id)} title={description} aria-label={`打开会话 ${description}`}>{content}</button>
    : <span title={description}>{content}</span>;
}

function TaskField({ label, text, result }: { label: string; text: string; result?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const lines = text.split("\n");
  const preview = Array.from(lines.slice(0, 3).join("\n"));
  const long = preview.length > 140 || lines.length > 3;
  return <div className={result ? "del-field is-result" : "del-field"}>
    <dt>{label}</dt>
    <dd>{long && !expanded ? preview.slice(0, 140).join("") + "…" : text}
      {long && <button type="button" className="del-expand" aria-expanded={expanded} aria-label={`${expanded ? "收起" : "展开"}${label}`}
        onClick={() => setExpanded(value => !value)}><ChevronDown size={15} /></button>}</dd>
  </div>;
}

export function DelegationCard({ item, tasks, titleOf, now, onOpen, act, compact, enabled = false }: {
  item: Delegation; tasks: Map<string, Task>; titleOf: (task: Task) => string; now: number;
  onOpen: (id: string) => void; act: (...args: Parameters<Collaboration["act"]>) => Promise<Delegation | void>; compact?: boolean; enabled?: boolean;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const historyId = useId();
  const StateIcon = stateIcons[item.status];
  const [dialog, setDialog] = useState<{ action: DelegationAction; revision: number }>();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(""), 2200);
    return () => window.clearTimeout(timer);
  }, [result]);
  const from = item.fromTaskId ? tasks.get(item.fromTaskId) : undefined;
  const to = item.toTaskId ? tasks.get(item.toTaskId) : undefined;
  const draft = item.status === "pending" || item.status === "rejected";
  const review = item.status === "delivered";
  const closed = item.status === "verified" || item.status === "cancelled";
  const canSend = !!to && !to.meta?.archived && (DEMO || (fresh(to) && canMessage(to) && to.status !== "unknown"));
  const outgoing = messageOf(item);
  const destination = [TOOL_META[item.toTool].name, to?.deviceName ?? item.toDevice, to ? titleOf(to) : item.toTitle, to && sessionCode(to)].filter(Boolean).join(" · ");
  const action = dialog?.action;
  const stale = !!dialog && dialog.revision !== item.revision;
  const noteNeeded = action === "reject" || action === "deliver";

  async function run(kind: DelegationAction) {
    if (busy || !enabled || stale) return;
    setBusy(true);
    setError("");
    try {
      await act(item, kind, note.trim());
      setDialog(undefined);
      setResult(kind === "check" ? "已核对回执" : "");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败，请刷新后重试。");
    } finally { setBusy(false); }
  }
  function control(kind: DelegationAction, icon: React.ReactNode, accent = false) {
    const title = descriptions[kind];
    return <button type="button" className={accent ? "desk-icon accent" : "desk-icon"} title={title} aria-label={title}
      disabled={!enabled || busy || (kind === "dispatch" && !canSend)} onClick={() => {
        setNote(""); setError(""); setResult("");
        if (kind === "check") void run(kind);
        else setDialog({ action: kind, revision: item.revision });
      }}>{icon}</button>;
  }
  const device = to?.deviceName ?? item.toDevice;
  const updated = <time title={new Date(item.updatedAt).toLocaleString()}>{ago(item.updatedAt, now)}</time>;
  return <article className="del-card" aria-label={item.title}>
    <header className="del-heading">
      <span className={`del-state ds-${item.status}`}><StateIcon size={13} aria-hidden />
        {item.delivery === "queued" && item.status === "accepted" ? "已排队" : DELEGATION_LABEL[item.status]}
      </span>
      <h2>{item.title}</h2>
      {updated}
    </header>
    <div className="del-endpoints">
      <div className="del-route">
        <Endpoint tool={item.fromTool} title={item.fromTaskId ? "领导者 · " + (from ? titleOf(from) : item.fromTitle ?? "会话不可用") : item.fromTitle} task={from} onOpen={onOpen} />
        <ArrowDown className="route-arrow" size={13} aria-hidden />
        <Endpoint tool={item.toTool} title={"成员 · " + (to ? titleOf(to) : item.toTitle ?? TOOL_META[item.toTool].name)} task={to} onOpen={onOpen} />
      </div>
      <div className="del-meta">
        {device && <span className="del-device" title={device}><Monitor size={12} /><span>{device}</span></span>}
        {updated}
      </div>
    </div>
    <div className="del-brief">
      <dl>
        <TaskField label="任务指令" text={item.instruction} />
        {item.acceptanceCriteria && <TaskField label="验收标准" text={item.acceptanceCriteria} />}
        {item.deliverable && <TaskField result label={item.status === "rejected" ? "上次交付" : "交付结果"} text={item.deliverable} />}
        {item.reviewNote && <TaskField label={item.status === "verified" ? "验收意见" : "修改意见"} text={item.reviewNote} />}
      </dl>
      {!closed && draft && !canSend && <p className="desk-note">目标会话暂时不能接收指令，可复制后手动转交。</p>}
      {!closed && item.delivery === "unconfirmed" && <p className="desk-note">送达待确认，请核对回执。不会自动重发。</p>}
      {!closed && ["interrupted", "rejected", "deleted"].includes(item.delivery ?? "") && <p className="desk-note">投递被拒绝、撤销或中止，请核对后再发送。</p>}
    </div>
    <div className="del-controls">
      <button className="desk-icon del-history-toggle" type="button" title="进度记录" aria-label="进度记录" aria-expanded={showHistory}
        aria-controls={historyId} onClick={() => setShowHistory(value => !value)}><History size={16} /></button>
      {!compact && <div className="collab-actions">
        <button type="button" className="desk-icon" title="复制指令" aria-label="复制指令" onClick={async () => {
          try { await navigator.clipboard.writeText(outgoing); setResult("已复制指令"); }
          catch { setResult("复制失败，请检查剪贴板权限。"); }
        }}><Copy size={15} /></button>
        {!closed && enabled && <>
          {control("cancel", <CircleSlash size={16} />)}
          {review ? <>{control("reject", <RotateCcw size={16} />)}{control("verify", <Check size={17} />, true)}</> :
            <>{control("deliver", <FileCheck2 size={16} />)}{draft ? control("dispatch", <Send size={16} />, true)
              : control("check", <RefreshCw size={16} className={busy ? "spinning" : ""} />, true)}</>}
        </>}
      </div>}
    </div>
    <div className="del-history" hidden={!showHistory} id={historyId}>
      <strong>进度记录</strong>
      {item.events?.length ? <ol>{item.events.map((evt, i) => <li key={i}>
        <time>{dayLabel(evt.at, now)} {clock(evt.at)}</time><span>{evt.note ?? DELEGATION_LABEL[evt.status]}</span>
      </li>)}</ol> : <span>暂无记录</span>}
    </div>
    {result && <span className="del-toast" role="status">{result}</span>}
    {error && !dialog && <p className="c-failed del-feedback" role="alert">{error}</p>}
    {action && <Modal title={descriptions[action]} icon={<Workflow size={16} />} onClose={() => { if (!busy) setDialog(undefined); }}>
      <div className="api-form">
        <strong>{item.title}</strong><p className="desk-note">{destination}</p>
        {action === "dispatch" && <><small className="muted">{item.toTaskId}</small><pre className="del-preview">{outgoing}</pre>
          <p className="desk-note">{DEMO ? "仅演示，不会发送。" : "将以你的身份向此会话发送以上指令。运行中的会话将使用原客户端队列。"}</p></>}
        {action === "cancel" && <p>只停止看板跟踪，已发送的消息和运行中的任务不受影响。</p>}
        {action === "verify" && <p className="del-copy">{item.deliverable}</p>}
        {noteNeeded && <label className="api-field">{action === "deliver" ? "实际交付结果" : "修改意见"}
          <textarea rows={4} value={note} autoFocus maxLength={action === "deliver" ? 2400 : 900} onChange={e => setNote(e.target.value)} /></label>}
        {action === "reject" && <p className="desk-note">退回后需单独确认重发。</p>}
        {error && <p className="c-failed" role="alert">{error}</p>}
        {stale && <p role="alert">任务有更新，请关闭并重新核对。</p>}
        <div className="api-actions"><button type="button" className="api-primary" disabled={!enabled || busy || stale || (noteNeeded && !note.trim()) || (action === "dispatch" && !canSend)}
          onClick={() => void run(action)}>{busy ? "处理中…" : descriptions[action]}</button></div>
      </div>
    </Modal>}
  </article>;
}

export function DelegationView({ collab, tasks, now, open, onCreate, showApprovals, onApprovals, readOnly, initialFilter, search }: {
  initialFilter: DelegationFilter; collab: Collaboration; tasks: Task[]; now: number; open: (task: Task, chat?: boolean) => void; onCreate: () => void;
  showApprovals: boolean; onApprovals: (show: boolean) => void; readOnly: boolean; search: string;
}) {
  const [filter, setFilter] = useState<DelegationFilter>(initialFilter);
  const teams = collab.teams;
  const canHost = teams.scopes.length > 0;
  const showProjects = canHost && !teams.manual && !showApprovals;
  const approvals = tasks.filter(t => !t.meta?.archived && approvalOf(t));
  const byKey = new Map(tasks.map(t => [qualifiedId(t), t]));
  if (DEMO) for (const task of tasks) byKey.set(task.id, task);
  const term = search.trim().toLowerCase();
  const words = sessionSearch(term);
  const matches = (...fields: (string | undefined)[]) => {
    if (!words.length) return true;
    const text = fields.join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  };
  const sessionFields = (task?: Task) => task ? [titleOf(task), task.deviceName, projectOf(task), task.tool,
    TOOL_META[task.tool].name, task.surface, sessionCode(task), task.meta?.tags?.join(" ")] : [];
  const visibleApprovals = approvals.filter(task => matches(titleOf(task), task.deviceName, task.waiting?.text, task.headline, task.approval?.command));
  const matching = collab.items.filter(item => {
    if (!term) return true;
    const from = item.fromTaskId ? byKey.get(item.fromTaskId) : undefined;
    const to = item.toTaskId ? byKey.get(item.toTaskId) : undefined;
    return matches(item.title, item.instruction, item.fromTitle, item.toTitle, item.toDevice, item.acceptanceCriteria,
      item.deliverable, item.reviewNote, ...sessionFields(to), ...sessionFields(from));
  });
  const visible = matching.filter(item => DELEGATION_FILTERS.find(f => f.id === filter)!.match(item.status));
  const addLabel = showProjects ? "新建协作项目" : "新建协作单";
  const add = (collab.enabled || canHost) && <button className="desk-icon collab-new" title={addLabel} aria-label={addLabel} onClick={onCreate}><Plus size={20} /></button>;
  return <div className="collaboration">
    <header className="desk-head">
      <div><h1>协作</h1>
        <p>{DEMO ? "本机演示 · 使用模拟回执，不会发送真实消息" : showProjects ? (teams.scopes.includes("desktop") && !teams.scopes.includes("board") ? "本机托管 · 退出桌面端后暂停" : "手动或领导者分工 · 批准后执行") : readOnly ? "当前入口仅可查看审批线索" : collab.enabled ?
          "同一同步主机上的设备共享协作单" : "协作接口暂不可用，请检查连接和主机版本"}</p>
      </div>
      <div className="desk-head-actions">
        {(canHost || collab.enabled) && !DEMO && <button className="desk-icon" title="刷新协作" aria-label="刷新协作" onClick={() => { collab.retry(); teams.refresh(); }}><RefreshCw size={16} /></button>}
        {add}
      </div>
    </header>
    <div className="collab-toolbar">
      <div className="collab-tabs" role="group" aria-label="协作视图">
        {canHost && <button type="button" aria-pressed={showProjects} onClick={() => { teams.setManual(false); onApprovals(false); }}>
          <Workflow size={16} />项目 <span>{teams.projects.length}</span></button>}
        <button type="button" aria-pressed={!showApprovals && !showProjects} onClick={() => { teams.setManual(true); onApprovals(false); }}><ClipboardCheck size={16} />协作单 <span>{collab.items.length}</span></button>
        <button type="button" aria-pressed={showApprovals} onClick={() => onApprovals(true)}><ShieldAlert size={16} />待审批 <span>{approvals.length}</span></button>
      </div>
      {!showApprovals && !showProjects && <div className="collab-filters" role="group" aria-label="筛选协作单">
        {DELEGATION_FILTERS.map(f => <button key={f.id} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
          {f.label} <span>{matching.filter(item => f.match(item.status)).length}</span></button>)}
      </div>}
    </div>
    {showProjects ? <TeamProjects collab={collab} tasks={tasks} now={now} open={open} search={search} create={onCreate}/> : showApprovals ? <div className="approval-list">
      {visibleApprovals.map(task => <section key={task.id} className="desk-sheet">
        <ApprovalRequest task={task} now={now} enabled={!readOnly && collab.enabled && fresh(task)} />
        <button className="desk-icon approval-open" title="打开原会话" aria-label="打开原会话" onClick={() => open(task)}><ArrowUpRight size={17} /></button>
      </section>)}
      {!visibleApprovals.length && <div className="collab-empty"><ClipboardCheck size={29} /><h2>{term ? "没有匹配的请求" : "当前没有待审批请求"}</h2></div>}
    </div> : <>
      {collab.error && <p role="alert" className="c-failed">{collab.error}</p>}
      <div className="collab-list">
        {visible.map(item => <DelegationCard key={item.id} item={item} tasks={byKey} titleOf={titleOf} now={now}
          act={collab.act} onOpen={id => { const t = tasks.find(row => row.id === id); if (t) open(t); }} enabled={collab.enabled} />)}
      </div>
      {!visible.length && <div className="collab-empty">
        {collab.enabled && !collab.loading && !collab.items.length && !term ?
          <button className="collab-start" type="button" onClick={onCreate} title="创建第一张协作单" aria-label="创建第一张协作单">
            <span><UserRound size={22} /></span><i /><Plus size={20} /><i /><span><Workflow size={22} /></span>
          </button> : <Workflow size={30} />}
        <h2>{collab.loading ? "正在同步…" : collab.items.length || term ? "没有匹配的协作单" : "暂无协作单"}</h2>
        {!collab.loading && collab.enabled && !collab.items.length && <p>选定或新建领导者，再给成员分工。结果会集中显示在领导者会话里。</p>}
      </div>}
    </>}
  </div>;
}
