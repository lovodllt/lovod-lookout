import { useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowDown, Check, Search, Workflow } from "lucide-react";
import { DEMO } from "../api";
import { STATUS_LABEL, TOOL_META } from "../format";
import { canMessage, qualifiedId } from "../logic/delegation";
import { fresh, projectOf, titleOf } from "../logic/workspace";
import type { Collaboration } from "../store";
import type { Task } from "../types";
import { Modal } from "./Modal";

function label(task: Task) {
  return [TOOL_META[task.tool].name, titleOf(task), projectOf(task), task.deviceName, task.surface, STATUS_LABEL[task.status]].filter(Boolean).join(" · ");
}

export function DelegateModal({ tasks, from, create, onClose }: {
  tasks: Task[]; from?: Task; create: Collaboration["create"]; onClose: () => void;
}) {
  const [source, setSource] = useState(from?.id ?? "");
  const [filter, setFilter] = useState("");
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
  const candidates = useMemo(() => {
    const words = filter.trim().toLowerCase().split(/\s+/);
    const project = sourceTask && projectOf(sourceTask);
    return tasks.filter(t => t.id !== source && !t.meta?.archived).map(t => {
      const text = label(t);
      const search = [text, t.tool, t.title, t.id, ...t.meta?.tags ?? []].join(" ").toLowerCase();
      const sameProject = !!project && project !== "未分组" && project === projectOf(t);
      const sendable = DEMO || (canMessage(t) && fresh(t) && t.status !== "unknown");
      return { t, text, sameProject, sendable, search };
    }).filter(row => words.every(word => row.search.includes(word)))
      .sort((a, b) => Number(b.sameProject) - Number(a.sameProject) || Number(b.sendable) - Number(a.sendable) || b.t.updatedAt - a.t.updatedAt);
  }, [filter, tasks, source, sourceTask]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !ready || !targetTask || targetTask.meta?.archived) return;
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
        <select value={source} onChange={e => { setSource(e.target.value); setFilter(""); setTarget(""); }}>
          <option value="">我</option>
          {tasks.map(t => <option key={t.id} value={t.id}>{label(t)}</option>)}
        </select>
      </label>
      <div className="api-field">
        <span><ArrowDown size={13} /> 执行会话 · {candidates.length}</span>
        <div className="search">
          <Search size={15} />
          <input type="search" aria-label="筛选执行会话" placeholder="标题、项目、设备或工具，可用空格组合" value={filter}
            onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
            onChange={e => { setFilter(e.target.value); setTarget(""); }} />
        </div>
        <select required aria-label="执行会话" value={target} onChange={e => setTarget(e.target.value)}>
          <option value="">{candidates.length ? "选择已有会话" : "没有匹配的会话"}</option>
          {candidates.map(({ t, text, sameProject, sendable }) => <option key={t.id} value={t.id}>
            {sameProject ? "同项目 · " : ""}{text}{sendable ? "" : " · 手动转交"}
          </option>)}
        </select>
      </div>
      {targetTask && <p className="api-note">{label(targetTask)}</p>}
      <label className="api-field">任务标题<input required value={title} maxLength={80} placeholder="例如，补充对齐回归用例" onChange={e => setTitle(e.target.value)} /></label>
      <label className="api-field">具体指令<textarea required rows={4} value={instruction} maxLength={5500}
        placeholder="写清要做的事、范围和限制" onChange={e => setInstruction(e.target.value)} /></label>
      <label className="api-field">验收标准<textarea rows={2} value={criteria} maxLength={1200}
        placeholder="选填，例如附上测试结果和改动文件" onChange={e => setCriteria(e.target.value)} /></label>
      <p className="api-note">{DEMO ? "演示仅保存在此客户端，不会发送消息。" : "保存后在协作单中确认发送。来源会话的聊天记录不会自动附带。"}</p>
      {error && <p role="alert" className="c-failed">{error}</p>}
      <div className="api-actions"><button type="submit" className="api-primary" disabled={!ready || busy || targetTask?.meta?.archived}><Check size={15} />{busy ? "保存中…" : "保存协作单"}</button></div>
    </form>
  </Modal>;
}
