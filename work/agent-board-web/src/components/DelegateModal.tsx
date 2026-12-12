import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Check, Copy, Plus, Quote, Send, Workflow, X } from "lucide-react";
import { DEMO } from "../api";
import { TOOL_META } from "../format";
import { DELEGATION_LABEL, messageOf, qualifiedId, quotedInstruction, sessionCode, targetState } from "../logic/delegation";
import { titleOf } from "../logic/workspace";
import type { Collaboration } from "../store";
import type { ConversationEntry, Delegation, SyncDevice, Task, ToolId } from "../types";
import { Modal } from "./Modal";
import { NewSession } from "./NewSession";
import { ConversationPreview, SessionPicker, sessionName, useSessionLibrary } from "./SessionPicker";
import { ToolMark } from "./ui";

function Destination({ task, label }: { task?: Task; label?: string }) {
  return <div className="pick-destination">
    {task && <ToolMark tool={task.tool} size={26} />}
    <div><strong>{task ? titleOf(task) : label}</strong>
      {task && <span>{[task.deviceName, TOOL_META[task.tool].name, task.surface, sessionCode(task), targetState(task, DEMO)].filter(Boolean).join(" · ")}</span>}
    </div>
  </div>;
}

function Review({ cards, tasks, collab, finish }: {
  cards: Delegation[]; tasks: Task[]; collab: Collaboration; finish: () => void;
}) {
  const [busy, setBusy] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  const [submitted, setSubmitted] = useState(new Map<string, Delegation>());
  async function dispatch(item: Delegation) {
    if (busy || !collab.enabled) return;
    setBusy(item.id);
    try {
      const result = await collab.act(item, "dispatch");
      setSubmitted(prev => new Map(prev).set(item.id, result));
      if (cards.length === 1 && result.status !== "pending" && result.delivery !== "unconfirmed") finish();
    } catch (e) {
      setErrors(prev => ({ ...prev, [item.id]: e instanceof Error ? e.message : "未收到发送回执，请在协作单核对。" }));
    } finally { setBusy(""); }
  }
  return <Modal title="核对指令" icon={<Workflow size={16} />} onClose={() => { if (!busy) finish(); }} className="delegate-modal">
    <div className="api-form">
      <span className="api-note">{DEMO ? "演示模式，不会发送真实消息。" : "已保存到协作单。请逐个确认目标，运行中的会话可能排队。"}</span>
      <pre className="del-preview">{messageOf(cards[0])}</pre>
      {cards.map(card => {
        const task = tasks.find(t => qualifiedId(t) === card.toTaskId);
        const current = collab.items.find(i => i.id === card.id);
        const result = submitted.get(card.id);
        const state = task && targetState(task, DEMO);
        const send = task && !task.meta?.archived && (state === "可直发" || state === "需排队");
        const changed = current && current.revision !== card.revision;
        const note = result ? result.delivery === "unconfirmed" ? "送达待核对，请勿重复发送" :
          result.delivery === "queued" ? "已排队" : result.status === "pending" ? "未能送达，请查看协作单" : DELEGATION_LABEL[result.status]
          : errors[card.id] || (changed || card.status !== "pending" || messageOf(card) !== messageOf(cards[0]) ?
            "协作单已变化，请返回核对。" : !send ? "请手动转交" : "");
        return <div className="pick-review" key={card.id}>
          <Destination task={task} label={card.toTitle} />
          {note ? <span role="status">{note}</span> :
            <button type="button" className="pick-next" disabled={!!busy || !collab.enabled} onClick={() => void dispatch(card)}>
              <Send size={15} />{busy === card.id ? "正在投递…" : "确认发送"}
            </button>}
        </div>;
      })}
      {!collab.enabled && <span className="c-failed">连接已断开，请稍后在协作单中核对。</span>}
      <div className="api-actions">
        <button type="button" onClick={async () => {
          try { await navigator.clipboard.writeText(messageOf(cards[0])); setCopied(true); }
          catch { setErrors(prev => ({ ...prev, copy: "复制失败，请手动选中指令复制。" })); }
        }}><Copy size={14} />{copied ? "已复制" : "复制指令"}</button>
        <button type="button" disabled={!!busy} onClick={finish}>查看协作单</button>
      </div>
      {errors.copy && <span role="alert">{errors.copy}</span>}
    </div>
  </Modal>;
}

export function DelegateModal({ tasks, from, collab, devices, onClose, onSaved }: {
  tasks: Task[]; from?: Task; collab: Collaboration; devices: SyncDevice[]; onClose: () => void; onSaved: () => void;
}) {
  const [source, setSource] = useState(from?.id);
  const [targets, setTargets] = useState<string[]>([]);
  const [step, setStep] = useState<"target" | "source" | "edit">("target");
  const [replace, setReplace] = useState<string>();
  const [launch, setLaunch] = useState<ToolId | "choose">();
  const [starting, setStarting] = useState("");
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [criteria, setCriteria] = useState("");
  const [quotes, setQuotes] = useState<ConversationEntry[]>([]);
  const [showQuotes, setShowQuotes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<Delegation[]>([]);
  const requests = useRef(new Map<string, string>());
  const library = useSessionLibrary();
  const sourceTask = tasks.find(t => t.id === source);
  const dest = targets.flatMap(id => tasks.filter(t => t.id === id && !t.meta?.archived));
  const text = quotedInstruction(instruction, quotes);
  const ready = collab.enabled && !busy && (!source || sourceTask) && dest.length > 0 && dest.length === targets.length &&
    !targets.includes(source ?? "") && !!instruction.trim() && text.length <= 5500;
  const tools = [...new Set(devices.flatMap(d => d.launchers ?? []))].filter(tool => Object.hasOwn(TOOL_META, tool));
  const launchers = devices.filter(d => launch && launch !== "choose" && d.launchers?.includes(launch));

  function pickTarget(id: string) {
    setTargets(prev => replace ? prev.map(x => x === replace ? id : x) : [...new Set([...prev, id])]);
    setReplace(undefined);
    setStep("edit");
    setError("");
  }
  useEffect(() => {
    if (!starting) return;
    const task = tasks.find(t => t.id === starting || qualifiedId(t) === starting);
    if (task) { setStarting(""); pickTarget(task.id); }
  }, [starting, tasks]);
  function changeSource(id?: string) {
    if (source !== id) { setQuotes([]); setShowQuotes(false); }
    setSource(id);
    setStep(targets.length && !replace ? "edit" : "target");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError("");
    const cards: Delegation[] = [];
    try {
      for (const target of dest) {
        const fields = { title: title.trim() || instruction.trim().split(/\r?\n/)[0].slice(0, 50),
          instruction: text, acceptanceCriteria: criteria.trim() || undefined,
          fromTaskId: sourceTask && qualifiedId(sourceTask), toTaskId: qualifiedId(target) };
        const signature = JSON.stringify(fields);
        const requestId = requests.current.get(signature) ?? crypto.randomUUID();
        requests.current.set(signature, requestId);
        cards.push(await collab.create({ ...fields, requestId }, sourceTask, target));
      }
      setSaved(cards);
    } catch (cause) {
      setError((cards.length ? "已保存 " + cards.length + " 张，均未发送。可用原内容重试。" : "") +
        (cause instanceof Error ? cause.message : "保存失败。"));
    } finally { setBusy(false); }
  }

  if (saved.length) return <Review cards={saved} tasks={tasks} collab={collab} finish={onSaved} />;
  if (step !== "edit") {
    const choosingSource = step === "source";
    const back = choosingSource ? () => setStep(targets.length && !replace ? "edit" : "target") :
      targets.length ? () => { setStep("edit"); setReplace(undefined); } : undefined;
    return <>
      <Modal title={choosingSource ? "选择来源会话" : "选择执行会话"} icon={<Workflow size={16} />}
        className="delegate-modal pick-dialog" onClose={back ?? onClose}>
        {starting ? <div className="api-form"><p role="status">等待新会话出现在看板…</p>
          <button className="pick-link" onClick={() => setStarting("")}>返回列表</button></div> :
          <SessionPicker key={step} tasks={tasks} source={sourceTask} choosingSource={choosingSource}
            exclude={choosingSource ? targets : [...targets.filter(id => id !== replace), source ?? ""]}
            selected={choosingSource ? source : replace} recent={collab.items} library={library}
            onPick={t => choosingSource ? changeSource(t.id) : pickTarget(t.id)} onSource={reset => reset ? changeSource() : setStep("source")}
            onCancel={back} onLaunch={!choosingSource && tools.length ? () => setLaunch("choose") : undefined} />}
      </Modal>
      {launch === "choose" ? <Modal title="新建执行会话" onClose={() => setLaunch(undefined)}>
        <div className="api-form">
          <span className="api-note">先在目标电脑发送一条开场消息。会话创建后会自动选中，再单独确认协作指令。</span>
          {tools.map(tool => <button type="button" className="pick-link" key={tool} onClick={() => setLaunch(tool)}>
            <ToolMark tool={tool} size={26} />{TOOL_META[tool].name}</button>)}
        </div>
      </Modal> : launch && <NewSession tool={launch} devices={launchers} preferredDevice={launchers[0]?.id ?? ""}
        onClose={() => setLaunch(undefined)} onStarted={id => { setLaunch(undefined); setStarting(id); }} />}
    </>;
  }

  return <Modal title="写协作任务" icon={<Workflow size={16} />} onClose={() => { if (!busy) onClose(); }} className="delegate-modal">
    <form className="api-form" onSubmit={submit}>
      <button type="button" disabled={busy} className="pick-link" onClick={() => setStep("source")}>
        <ArrowLeft size={14} />来源 · {sourceTask ? sessionName(sourceTask) : source ? "会话不可用，请重新选择" : "我"}
      </button>
      <div className="pick-targets">
        {targets.map(id => {
          const task = dest.find(t => t.id === id);
          return <div key={id} className="pick-review">
            <Destination task={task} label="会话不可用，请更换" />
            <button type="button" disabled={busy} className="pick-link" onClick={() => { setReplace(id); setStep("target"); }}>更换</button>
            {targets.length > 1 && <button type="button" aria-label="移除执行会话" disabled={busy} className="pick-link"
              onClick={() => setTargets(prev => prev.filter(x => x !== id))}><X size={16} /></button>}
          </div>;
        })}
        <button type="button" className="pick-link" disabled={busy} onClick={() => setStep("target")}><Plus size={15} />添加执行会话</button>
      </div>
      <label className="api-field">任务指令<textarea required rows={4} maxLength={5500} value={instruction} disabled={busy}
        placeholder="交给对方做什么？希望得到什么结果？" onChange={e => setInstruction(e.target.value)} /></label>
      {sourceTask && <div className="pick-quote">
        <button type="button" className="pick-link" aria-expanded={showQuotes} onClick={() => setShowQuotes(!showQuotes)}>
          <Quote size={14} />{showQuotes ? "收起来源对话" : "引用来源消息"}{quotes.length > 0 && " · 已选 " + quotes.length}</button>
        {showQuotes && <div className="pick-quotes"><ConversationPreview key={sourceTask.id} library={library} task={sourceTask} chosen={quotes}
          toggle={entry => { if (!busy) setQuotes(prev => prev.some(m => m.id === entry.id) ? prev.filter(m => m.id !== entry.id)
            : [...prev, entry].sort((a,b) => a.at - b.at)); }} /></div>}
        {quotes.length > 0 && <span className={text.length > 5500 ? "c-failed" : "api-note"}>含引用 {text.length} / 5500 字
          <button type="button" disabled={busy} className="pick-link" onClick={() => setQuotes([])}>清除引用</button></span>}
      </div>}
      <label className="api-field">任务标题<input value={title} maxLength={80} disabled={busy} placeholder="选填，默认取指令首行" onChange={e => setTitle(e.target.value)} /></label>
      <label className="api-field">验收标准<textarea rows={2} value={criteria} maxLength={1200} disabled={busy}
        placeholder="选填，例如附上复现步骤和测试结果" onChange={e => setCriteria(e.target.value)} /></label>
      <p className="api-note">{DEMO ? "演示操作仅保存在本机。" :
        "每个目标单独保存一张协作单，同步主机上的设备可见。仅附所选文字，确认后才会发送。"}</p>
      {(!collab.enabled || error) && <p role="alert" className="c-failed">{error || "同步暂不可用，连接恢复后可保存。"}</p>}
      <div className="api-actions"><button type="submit" className="api-primary" disabled={!ready}>
        <Check size={15} />{busy ? "保存中…" : "保存并预览"}</button></div>
    </form>
  </Modal>;
}
