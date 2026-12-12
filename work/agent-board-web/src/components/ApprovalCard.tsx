import { useState } from "react";
import { Check, FolderOpen, ShieldAlert, X } from "lucide-react";
import { decideApproval, DEMO, useSessionMessages } from "../api";
import { ago, TOOL_META } from "../format";
import { approvalOf } from "../logic/delegation";
import { fresh, titleOf } from "../logic/workspace";
import type { ApprovalState } from "../store";
import type { ApprovalDecision, PendingApproval, Task } from "../types";
import { Modal } from "./Modal";

export function ApprovalCard({ task, approval, state, canDecide, onDecide, now, compact }: {
  task: Task; approval: PendingApproval; state?: ApprovalState; canDecide: boolean; now: number; compact?: boolean;
  onDecide: (decision: ApprovalDecision, note?: string) => void;
}) {
  const [confirm, setConfirm] = useState<ApprovalDecision>();
  const summary = <div className="approval-info">
    <strong>{titleOf(task)}</strong>
    {approval.risk === "high" && <span className="approval-risk">高风险</span>}
    <p>{TOOL_META[task.tool].name} · {task.deviceName || task.surface} · {ago(approval.requestedAt, now)}</p>
    {approval.environment && <p>执行环境 {approval.environment}</p>}
    {approval.summary && <p>{approval.summary}</p>}
    {approval.command && <pre dir="ltr">{approval.command}</pre>}
    {approval.cwd && <p><FolderOpen size={13} /> {approval.cwd}</p>}
  </div>;
  return <section className={compact ? "approval-card compact" : "approval-card"} aria-label="审批请求">
    {summary}
    {state && <p role="status" className="desk-note">{state.detail}</p>}
    {canDecide && (!state || state.state === "failed") ? <div className="collab-actions">
      <button type="button" className="desk-icon" aria-label="拒绝" title="拒绝" onClick={() => setConfirm("reject")}><X size={17} /></button>
      <button type="button" className="desk-icon accent" aria-label="仅批准这一次" title="仅批准这一次" onClick={() => setConfirm("approve")}><Check size={17} /></button>
    </div> : !state && <p className="desk-note">请在 {TOOL_META[task.tool].name} {task.surface} 核对并处理。</p>}
    {confirm && canDecide && <Modal title={confirm === "approve" ? "批准这一次执行？" : "拒绝本次请求？"} icon={<ShieldAlert size={16} />} onClose={() => setConfirm(undefined)}>
      <div className="api-form">{summary}
        <div className="api-actions"><button className="api-primary" type="button" onClick={() => { setConfirm(undefined); onDecide(confirm); }}>
          {DEMO && "模拟"}{confirm === "approve" ? "确认单次批准" : "确认拒绝"}</button></div>
      </div>
    </Modal>}
  </section>;
}

export function LiveApproval({ task, approval, now, enabled }: {
  task: Task; approval: PendingApproval; now: number; enabled: boolean;
}) {
  const [state, setState] = useState<ApprovalState>();
  async function send(decision: ApprovalDecision) {
    if (!enabled || state?.state === "sending" || !approval.canDecide) return;
    setState({ decision, state: "sending", detail: "提交中…" });
    try {
      const result = DEMO ? { state: "resolved" } : await decideApproval(task.id, approval.id, decision);
      setState(result.state === "resolved" ? { decision, state: "resolved", detail: DEMO ? "演示请求已处理，未执行命令。" : "原客户端已结束该请求，请查看执行结果。" }
        : { decision, state: "unconfirmed", detail: "尚未确认决定是否生效，请在原客户端核对。" });
    } catch {
      setState({ decision, state: "unconfirmed", detail: "请求已过期或回执丢失，请在原客户端核对。" });
    }
  }
  return <ApprovalCard task={task} approval={approval} canDecide={enabled && !!approval.canDecide}
    state={state} onDecide={send} now={now} />;
}

export function ApprovalRequest({ task, now, enabled }: { task: Task; now: number; enabled: boolean }) {
  const observe = enabled && !DEMO && fresh(task) && task.tool === "codex" && ["桌面端", "CLI"].includes(task.surface);
  const history = useSessionMessages(observe ? task.id : null, 1, false);
  const live = history.data?.controls?.approvals;
  const fallback = approvalOf(task);
  if (live?.length) return <>{live.map(a => <LiveApproval key={a.id} task={task} approval={a} now={now} enabled={observe && !history.error} />)}</>;
  return fallback ? <LiveApproval key={fallback.id} task={task} approval={fallback} now={now} enabled={DEMO && enabled} /> : null;
}
