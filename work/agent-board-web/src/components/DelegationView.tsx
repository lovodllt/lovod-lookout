import { useState } from "react";
import {
  ArrowRight, Check, CircleSlash, ClipboardCheck, Copy, FileCheck2, Plus,
  RefreshCw, RotateCcw, Search, Send, ShieldAlert, Workflow, X,
} from "lucide-react";
import { DEMO, type DelegationAction } from "../api";
import { ago, clock, dayLabel, TOOL_META } from "../format";
import { approvalOf, canMessage, DELEGATION_FILTERS, DELEGATION_LABEL, messageOf, qualifiedId, type DelegationFilter } from "../logic/delegation";
import { fresh, titleOf } from "../logic/workspace";
import type { Collaboration } from "../store";
import type { Delegation, Task } from "../types";
import { ApprovalRequest } from "./ApprovalCard";
import { Modal } from "./Modal";
import { ToolMark } from "./ui";
import "../collaboration.css";

const descriptions = {
  dispatch: "确认发送", deliver: "登记交付", verify: "验收通过", reject: "退回修改", cancel: "停止跟踪", check: "核对回执",
};
function Endpoint({ tool, title, task, onOpen }: {
  tool?: Delegation["toTool"]; title?: string; task?: Task; onOpen: (id: string) => void;
}) {
  const content = <>{tool && <ToolMark tool={tool} size={20} />}<span>{title || "我"}</span></>;
  return task ? <button type="button" onClick={() => onOpen(task.id)} title={title}>{content}</button>
    : <span title={title}>{content}</span>;
}

export function DelegationCard({ item, tasks, titleOf, now, onOpen, act, compact, enabled = false }: {
  item: Delegation; tasks: Map<string, Task>; titleOf: (task: Task) => string; now: number;
  onOpen: (id: string) => void; act: Collaboration["act"]; compact?: boolean; enabled?: boolean;
}) {
  const [dialog, setDialog] = useState<{ action: DelegationAction; revision: number }>();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const from = item.fromTaskId ? tasks.get(item.fromTaskId) : undefined;
  const to = item.toTaskId ? tasks.get(item.toTaskId) : undefined;
  const draft = item.status === "pending" || item.status === "rejected";
  const review = item.status === "delivered";
  const closed = item.status === "verified" || item.status === "cancelled";
  const canSend = !!to && (DEMO || (fresh(to) && canMessage(to) && to.status !== "unknown"));
  const outgoing = messageOf(item);
  const destination = [TOOL_META[item.toTool].name, to?.deviceName ?? item.toDevice, to ? titleOf(to) : item.toTitle].filter(Boolean).join(" · ");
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
  return <article className="desk-sheet del-card">
    <header><span className={`del-state ds-${item.status}`}>{item.delivery === "queued" && item.status === "accepted" ? "已排队" : DELEGATION_LABEL[item.status]}</span>
      <h2>{item.title}</h2><time>{ago(item.updatedAt, now)}</time></header>
    <div className="del-route">
      <Endpoint tool={item.fromTool} title={from ? titleOf(from) : item.fromTitle} task={from} onOpen={onOpen} />
      <ArrowRight size={15} /><Endpoint tool={item.toTool} title={to ? titleOf(to) : item.toTitle ?? TOOL_META[item.toTool].name} task={to} onOpen={onOpen} />
    </div>
    {(to?.deviceName || item.toDevice) && <p className="desk-note">{to?.deviceName ?? item.toDevice}</p>}
    <p className="del-copy">{item.instruction}</p>
    {item.acceptanceCriteria && <p className="del-copy"><b>验收标准</b>{item.acceptanceCriteria}</p>}
    {item.deliverable && <div className="del-result"><b>{item.status === "rejected" ? "上次交付" : "交付结果"}</b><p>{item.deliverable}</p></div>}
    {item.reviewNote && <p className="del-copy"><b>{item.status === "verified" ? "验收意见" : "修改意见"}</b>{item.reviewNote}</p>}
    {!closed && draft && !canSend && <p className="desk-note">目标会话暂时不能接收指令，可复制后手动转交。</p>}
    {!closed && item.delivery === "unconfirmed" && <p className="desk-note">送达待确认，请核对回执。不会自动重发。</p>}
    {!closed && ["interrupted", "rejected", "deleted"].includes(item.delivery ?? "") && <p className="desk-note">投递被拒绝、撤销或中止，请核对后再发送。</p>}
    <footer>
      <details><summary>进度记录</summary>{item.events?.map((evt, i) => <p key={i}>
        <time>{dayLabel(evt.at, now)} {clock(evt.at)}</time> {evt.note ?? DELEGATION_LABEL[evt.status]}</p>)}</details>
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
    </footer>
    {result && <p className="desk-note" role="status">{result}</p>}
    {error && !dialog && <p className="c-failed" role="alert">{error}</p>}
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

export function DelegationView({ collab, tasks, now, open, onCreate, showApprovals, onApprovals, readOnly, initialFilter }: {
  initialFilter: DelegationFilter; collab: Collaboration; tasks: Task[]; now: number; open: (task: Task) => void; onCreate: () => void;
  showApprovals: boolean; onApprovals: (show: boolean) => void; readOnly: boolean;
}) {
  const [filter, setFilter] = useState<DelegationFilter>(initialFilter);
  const [search, setSearch] = useState("");
  const approvals = tasks.filter(t => !t.meta?.archived && approvalOf(t));
  const byKey = new Map(tasks.map(t => [qualifiedId(t), t]));
  if (DEMO) for (const task of tasks) byKey.set(task.id, task);
  const term = search.trim().toLowerCase();
  const visible = collab.items.filter(item => DELEGATION_FILTERS.find(f => f.id === filter)!.match(item.status) &&
    (!term || [item.title, item.instruction, item.fromTitle, item.toTitle, item.toDevice].some(v => v?.toLowerCase().includes(term))));
  return <>
    <header className="desk-head"><div><h1>协作</h1>
      <p>{DEMO ? "本机演示，不会联系真实会话" : readOnly ? "当前入口仅可查看审批线索" : collab.enabled ?
        "同一同步主机上的设备共享协作单" : "协作接口暂不可用，请检查连接和主机版本"}</p></div>
      <div className="desk-head-actions">
        {collab.enabled && !DEMO && <button className="desk-icon" title="刷新协作单" aria-label="刷新协作单" onClick={collab.retry}><RefreshCw size={16} /></button>}
        {collab.enabled && <button className="desk-icon accent" title="新建协作单" aria-label="新建协作单" onClick={onCreate}><Plus size={18} /></button>}
      </div>
    </header>
    <div className="collab-tabs">
      <button type="button" aria-pressed={!showApprovals} onClick={() => onApprovals(false)}><Workflow size={16} />协作单 {collab.items.length}</button>
      <button type="button" aria-pressed={showApprovals} onClick={() => onApprovals(true)}><ShieldAlert size={16} />待审批 {approvals.length}</button>
    </div>
    {showApprovals ? <div className="collab-grid">
      {approvals.map(task => <section key={task.id} className="desk-sheet">
        <ApprovalRequest task={task} now={now} enabled={!readOnly && collab.enabled && fresh(task)} />
        <button className="desk-text-button" onClick={() => open(task)}>原会话 <ArrowRight size={14} /></button>
      </section>)}
      {!approvals.length && <div className="desk-calm"><ClipboardCheck size={18} />当前没有待审批请求</div>}
    </div> : <>
      <div className="collab-filters">
        <div className="seg">{DELEGATION_FILTERS.map(f => <button key={f.id} className={filter === f.id ? "on" : ""} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
          {f.label} {collab.items.filter(item => f.match(item.status)).length}</button>)}</div>
        <div className="search"><Search size={15} /><input placeholder="搜索协作单、设备或会话" value={search} aria-label="搜索协作单" onChange={e => setSearch(e.target.value)} />
          {search && <button className="icon-btn" aria-label="清空协作搜索" onClick={() => setSearch("")}><X size={14} /></button>}</div>
      </div>
      {collab.error && <p role="alert" className="c-failed">{collab.error}</p>}
      <div className="collab-grid">
        {visible.map(item => <DelegationCard key={item.id} item={item} tasks={byKey} titleOf={titleOf} now={now}
          act={collab.act} onOpen={id => { const t = tasks.find(row => row.id === id); if (t) open(t); }} enabled={collab.enabled} />)}
      </div>
      {!visible.length && <div className="collab-empty">
        <Workflow size={32} />
        <h2>{collab.loading ? "正在同步…" : collab.items.length ? "没有匹配的协作单" : "暂无协作单"}</h2>
        {collab.enabled && !collab.items.length && <p>点右上角的加号，选择执行会话。先保存，再核对发送。</p>}
      </div>}
    </>}
  </>;
}
