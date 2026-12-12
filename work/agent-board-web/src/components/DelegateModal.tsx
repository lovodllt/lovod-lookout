import { useRef, useState, type FormEvent } from "react";
import { ArrowDown, Check, Workflow } from "lucide-react";
import { DEMO } from "../api";
import { STATUS_LABEL, TOOL_META } from "../format";
import { canMessage, qualifiedId } from "../logic/delegation";
import { fresh, titleOf } from "../logic/workspace";
import type { Collaboration } from "../store";
import type { Task } from "../types";
import { Modal } from "./Modal";

function label(task: Task) {
  return [TOOL_META[task.tool].name, task.deviceName, titleOf(task), STATUS_LABEL[task.status]].filter(Boolean).join(" · ");
}

export function DelegateModal({ tasks, from, create, onClose }: {
  tasks: Task[]; from?: Task; create: Collaboration["create"]; onClose: () => void;
}) {
  const [source, setSource] = useState(from?.id ?? "");
  const [target, setTarget] = useState("");
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [criteria, setCriteria] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef({ signature: "", id: "" });
  const sourceTask = tasks.find(t => t.id === source);
  const targetTask = tasks.find(t => t.id === target);
  const ready = (!source || sourceTask) && targetTask && source !== target && title.trim() && instruction.trim();
  const sendable = (t: Task) => DEMO || (canMessage(t) && fresh(t) && t.status !== "unknown");
  const candidates = tasks.filter(t => t.id !== source && (!t.meta?.archived || t.id === target))
    .sort((a, b) => Number(sendable(b)) - Number(sendable(a)) || b.updatedAt - a.updatedAt);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !ready || !targetTask) return;
    const fields = { title: title.trim(), instruction: instruction.trim(), acceptanceCriteria: criteria.trim() || undefined,
      fromTaskId: sourceTask && qualifiedId(sourceTask), toTaskId: qualifiedId(targetTask) };
    const signature = JSON.stringify(fields);
    if (request.current.signature !== signature) request.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      await create({ ...fields, requestId: request.current.id }, sourceTask, targetTask);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败。");
      setBusy(false);
    }
  }

  return <Modal title="新建协作单" icon={<Workflow size={16} />} onClose={() => { if (!busy) onClose(); }} className="delegate-modal">
    <form className="api-form" onSubmit={submit}>
      <label className="api-field">来源
        <select value={source} onChange={e => { setSource(e.target.value); if (target === e.target.value) setTarget(""); }}>
          <option value="">我</option>
          {tasks.map(t => <option key={t.id} value={t.id}>{label(t)}</option>)}
        </select>
      </label>
      <label className="api-field"><span><ArrowDown size={13} /> 执行会话</span>
        <select required aria-label="执行会话" value={target} onChange={e => setTarget(e.target.value)}>
          <option value="">选择设备和已有会话</option>
          {candidates.map(t => <option key={t.id} value={t.id}>{label(t)}{sendable(t) ? "" : " · 手动转交"}</option>)}
        </select>
      </label>
      {targetTask && <p className="api-note">{label(targetTask)}</p>}
      <label className="api-field">任务标题<input required value={title} maxLength={80} placeholder="例如，补充对齐回归用例" onChange={e => setTitle(e.target.value)} /></label>
      <label className="api-field">具体指令<textarea required rows={4} value={instruction} maxLength={5500}
        placeholder="写清要做的事、范围和限制" onChange={e => setInstruction(e.target.value)} /></label>
      <label className="api-field">验收标准<textarea rows={2} value={criteria} maxLength={1200}
        placeholder="选填，例如附上测试结果和改动文件" onChange={e => setCriteria(e.target.value)} /></label>
      <p className="api-note">{DEMO ? "演示仅保存在此客户端，不会发送消息。" : "保存后在协作单中确认发送。来源会话的聊天记录不会自动附带。"}</p>
      {error && <p role="alert" className="c-failed">{error}</p>}
      <div className="api-actions"><button type="submit" className="api-primary" disabled={!ready || busy}><Check size={15} />{busy ? "保存中…" : "保存协作单"}</button></div>
    </form>
  </Modal>;
}
