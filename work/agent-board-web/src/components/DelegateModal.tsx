import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Check, Copy, Plus, Quote, Send, Workflow, X } from "lucide-react";
import { createTeam, DEMO } from "../api";
import type { TeamScope } from "../../../agent-board-preview/teamTypes";
import { defaultPolicy, TeamLimits, TeamMode } from "./TeamLimits";
import "./teams.css";
import { TOOL_META } from "../format";
import { capabilityReason, DELEGATION_LABEL, distinctAssignments, memberInstruction, messageOf, qualifiedId, sessionCode, targetState } from "../logic/delegation";
import { fresh, titleOf } from "../logic/workspace";
import type { Collaboration } from "../store";
import type { ConversationEntry, Delegation, SyncDevice, Task, ToolId } from "../types";
import { Modal } from "./Modal";
import { NewSession } from "./NewSession";
import { ConversationPreview, SessionPicker, sessionName, useSessionLibrary } from "./SessionPicker";
import { ToolMark } from "./ui";

type Library = ReturnType<typeof useSessionLibrary>;
function deliverable(task: Task, library?: Library) {
  const state = targetState(task, DEMO, library?.pages.get(task.id));
  return !task.meta?.archived && (state === "可直发" || state === "需排队");
}

function Destination({ task, label, library }: { task?: Task; label?: string; library: Library }) {
  return <div className="pick-destination">
    {task && <ToolMark tool={task.tool} size={26} />}
    <div><strong>{task ? titleOf(task) : label}</strong>
      {task && <span>{[task.deviceName, TOOL_META[task.tool].name, task.surface, sessionCode(task), targetState(task, DEMO, library.pages.get(task.id))].filter(Boolean).join(" · ")}</span>}
    </div>
  </div>;
}

function Review({ cards, tasks, collab, finish, library }: {
  cards: Delegation[]; tasks: Task[]; collab: Collaboration; finish: () => void; library: Library;
}) {
  const [busy, setBusy] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState("");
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
      {cards.map(card => {
        const task = tasks.find(t => qualifiedId(t) === card.toTaskId);
        const current = collab.items.find(i => i.id === card.id);
        const result = submitted.get(card.id);
        const send = task && deliverable(task, library);
        const changed = current && (current.revision !== card.revision || messageOf(current) !== messageOf(card));
        const note = result ? result.delivery === "unconfirmed" ? "送达待核对，请勿重复发送" :
          result.delivery === "queued" ? "已排队" : result.status === "pending" ? "未能送达，请查看协作单" : DELEGATION_LABEL[result.status]
          : errors[card.id] || (changed || card.status !== "pending" ?
            "协作单已变化，请返回核对。" : !send ? "请手动转交" : "");
        return <section className="pick-member" key={card.id}>
          <Destination task={task} label={card.toTitle} library={library} />
          <pre className="del-preview">{messageOf(card)}</pre>
          <div className="pick-review">
            <button type="button" className="pick-link" onClick={async () => {
              try { await navigator.clipboard.writeText(messageOf(card)); setCopied(card.id); }
              catch { setErrors(prev => ({ ...prev, copy: "复制失败，请手动选中指令复制。" })); }
            }}><Copy size={14} />{copied === card.id ? "已复制" : "复制指令"}</button>
            {note ? <span role="status">{note}</span> :
              <button type="button" className="pick-next" disabled={!!busy || !collab.enabled} onClick={() => void dispatch(card)}>
                <Send size={15} />{busy === card.id ? "正在投递…" : "确认发送"}
              </button>}
          </div>
        </section>;
      })}
      {!collab.enabled && <span className="c-failed">连接已断开，请稍后在协作单中核对。</span>}
      <div className="api-actions">
        <button type="button" disabled={!!busy} onClick={finish}>查看协作单</button>
      </div>
      {errors.copy && <span role="alert">{errors.copy}</span>}
    </div>
  </Modal>;
}

export function DelegateModal({ tasks, from, collab, devices, onClose, onSaved }: {
  tasks: Task[]; from?: Task; collab: Collaboration; devices: SyncDevice[]; onClose: () => void; onSaved: () => void;
}) {
  const [source, setSource] = useState(from && deliverable(from) ? from.id : undefined);
  const [targets, setTargets] = useState<string[]>([]);
  const [step, setStep] = useState<"target" | "source" | "edit">(source ? "target" : "source");
  const [replace, setReplace] = useState<string>();
  const [launch, setLaunch] = useState<ToolId | "choose">();
  const [starting, setStarting] = useState("");
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [criteria, setCriteria] = useState("");
  const [focus, setFocus] = useState<Record<string, string>>({});
  const [quotes, setQuotes] = useState<Record<string, ConversationEntry[]>>({});
  const [showQuotes, setShowQuotes] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<Delegation[]>([]);
  const { teams } = collab;
  const [method, setMethod] = useState<"leader" | "manual" | "cards">(teams.scopes.length && !teams.manual ? "leader" : "cards");
  const automatic = method !== "cards";
  const manual = method === "manual";
  const [bind, setBind] = useState(true);
  const [settings, setPolicy] = useState(defaultPolicy);
  const [prompts, setPrompts] = useState<Record<string,string>>({});
  const editPrompt = (id: string, value: string) => setPrompts(prev => ({ ...prev, [id]: value }));
  const [scope, setScope] = useState<TeamScope>(teams.scopes[0]);
  const [hints, setHints] = useState<Record<string,string>>({});
  const [notes, setNotes] = useState("");
  const [rounds, setRounds] = useState(2);
  const [budget, setBudget] = useState("");
  const requests = useRef(new Map<string, string>());
  const library = useSessionLibrary(tasks);
  const sourceTask = tasks.find(t => t.id === source);
  const dest = targets.flatMap(id => tasks.filter(t => t.id === id && !t.meta?.archived));
  const sourcePage = sourceTask && library.pages.get(sourceTask.id);
  const canLead = sourceTask && deliverable(sourceTask, library) && (DEMO || !!sourcePage);
  const enhanced = teams.supports(scope);
  const policy = {...settings, unlimited:teams.shared(scope) || undefined};
  const textFor = (id: string) => memberInstruction(instruction, focus[id] ?? "", quotes[id] ?? [], prompts[id]);
  const manualValid = !manual || (targets.some(id => focus[id]?.trim()) && targets.every(id => (focus[id] ?? "").length <= 1200)
    && (policy.mode === "discuss" || distinctAssignments(targets.map(id => focus[id] ?? "").filter(text => text.trim()))));
  const unique = distinctAssignments(targets.map(id => focus[id] ?? ""));
  const teamReady = enhanced && manualValid && teams.scopes.includes(scope) && !busy && canLead && !!instruction.trim() && instruction.length <= 1400
    && targets.length > 0 && targets.length <= 8 && dest.length === targets.length && dest.every(t =>
      (library.pages.has(t.id) && !library.pages.get(t.id)?.busy && deliverable(t, library) && qualifiedId(t) !== qualifiedId(sourceTask)));
  const ready = collab.enabled && !busy && canLead && dest.length > 0 && dest.length === targets.length &&
    unique && !!instruction.trim() && dest.every(t => qualifiedId(t) !== qualifiedId(sourceTask) && textFor(t.id).length <= 5500);
  const online = devices.filter(d => d.online && !d.stale && !d.reconnecting && !d.awaitingSnapshot);
  const tools = [...new Set(online.flatMap(d => d.launchers ?? []))].filter(tool =>
    Object.hasOwn(TOOL_META, tool) && (step !== "source" || tool === "codex" || tool === "gemini"));
  const launchers = online.filter(d => launch && launch !== "choose" && d.launchers?.includes(launch));
  useEffect(() => {
    for (const t of [sourceTask, ...dest]) if (t && fresh(t) && !library.pages.has(t.id)) void library.load(t.id);
  }, [tasks, source, targets, library.load]);

  function clearMember(id: string) {
    setPrompts(prev => { const next = { ...prev }; delete next[id]; return next; });
    setHints(prev => { const next = { ...prev }; delete next[id]; return next; });
    setFocus(prev => { const next = { ...prev }; delete next[id]; return next; });
    setQuotes(prev => { const next = { ...prev }; delete next[id]; return next; });
    if (showQuotes === id) setShowQuotes(undefined);
  }

  function pickTarget(id: string) {
    if (replace && replace !== id) clearMember(replace);
    setTargets(prev => replace ? prev.map(x => x === replace ? id : x) : [...new Set([...prev, id])]);
    setReplace(undefined);
    setStep("edit");
    setError("");
  }
  useEffect(() => {
    if (!starting) return;
    const task = tasks.find(t => t.id === starting || qualifiedId(t) === starting);
    if (task) {
      setStarting("");
      if (step === "source") changeSource(task.id);
      else pickTarget(task.id);
    }
  }, [starting, tasks]);
  function changeSource(id: string) {
    if (source !== id) { setQuotes({}); setShowQuotes(undefined); }
    setSource(id);
    setStep(targets.length && !replace ? "edit" : "target");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (automatic) {
      if (!teamReady || !sourceTask) return;
      setBusy(true);
      setError("");
      const fields = { title, goal: instruction, notes, leader: qualifiedId(sourceTask), rounds, budget: Number(budget),
        bind:teams.bindings(scope) && bind, policy, assignments: manual ? Object.fromEntries(dest.map((t,i) => ["M"+(i+1), focus[t.id]?.trim() ?? ""])) : undefined,
        members: dest.map(t => ({ id: qualifiedId(t), hint: manual ? "" : hints[t.id] ?? "", prompt: prompts[t.id]?.trim() ?? "" })) };
      const signature = scope + JSON.stringify(fields);
      const id = requests.current.get(signature) ?? crypto.randomUUID();
      requests.current.set(signature, id);
      try {
        await createTeam(scope, { id, ...fields });
        teams.setManual(false);
        teams.refresh();
        onSaved();
      } catch (e) {
        setError(e instanceof Error ? e.message : "保存失败，请到项目页核对。");
      } finally { setBusy(false); }
      return;
    }
    if (!ready || !sourceTask) return;
    setBusy(true);
    setError("");
    const cards: Delegation[] = [];
    try {
      for (const target of dest) {
        const fields = { title: title.trim() || instruction.trim().split(/\r?\n/)[0].slice(0, 50),
          instruction: textFor(target.id), acceptanceCriteria: criteria.trim() || undefined,
          fromTaskId: qualifiedId(sourceTask), toTaskId: qualifiedId(target) };
        const signature = JSON.stringify(fields);
        const requestId = requests.current.get(signature) ?? crypto.randomUUID();
        requests.current.set(signature, requestId);
        cards.push(await collab.create({ ...fields, requestId }, sourceTask, target));
      }
      teams.setManual(true);
      setSaved(cards);
    } catch (cause) {
      setError((cards.length ? "已保存 " + cards.length + " 张，均未发送。可用原内容重试。" : "") +
        (cause instanceof Error ? cause.message : "保存失败。"));
    } finally { setBusy(false); }
  }

  if (saved.length) return <Review cards={saved} tasks={tasks} collab={collab} finish={onSaved} library={library} />;
  if (step !== "edit") {
    const choosingSource = step === "source";
    const back = choosingSource ? source ? () => setStep(targets.length && !replace ? "edit" : "target") : undefined :
      targets.length ? () => { setStep("edit"); setReplace(undefined); } : undefined;
    return <>
      <Modal title={choosingSource ? "选择领导者" : "选择协作成员"} icon={<Workflow size={16} />}
        className="delegate-modal pick-dialog" onClose={back ?? onClose}>
        {starting ? <div className="api-form"><p role="status">等待新会话出现在看板…</p>
          <button className="pick-link" onClick={() => setStarting("")}>返回列表</button></div> :
          <SessionPicker key={step} tasks={tasks} source={sourceTask} choosingSource={choosingSource}
            exclude={choosingSource ? targets : [...targets.filter(id => id !== replace), source ?? ""]}
            memberPrompt={prompts} onMemberPrompt={editPrompt}
            selected={choosingSource ? source : replace} recent={collab.items} library={library}
            onPick={t => choosingSource ? changeSource(t.id) : pickTarget(t.id)} onSource={() => setStep("source")}
            onCancel={back} onLaunch={tools.length ? () => setLaunch("choose") : undefined} />}
      </Modal>
      {launch === "choose" ? <Modal title={choosingSource ? "新建领导者" : "新建成员会话"} onClose={() => setLaunch(undefined)}>
        <div className="api-form">
          <span className="api-note">{choosingSource ? "首条消息会立即发送。建议只说明领导者角色并让它等待目标，避免重复规划。" :
            "首条消息会立即发送。会话创建后会自动选中，再单独确认协作指令。"}</span>
          {tools.map(tool => <button type="button" className="pick-link" key={tool} onClick={() => setLaunch(tool)}>
            <ToolMark tool={tool} size={26} />{TOOL_META[tool].name}</button>)}
        </div>
      </Modal> : launch && <NewSession tool={launch} devices={launchers} preferredDevice={launchers[0]?.id ?? ""}
        onClose={() => setLaunch(undefined)} onStarted={id => { setLaunch(undefined); setStarting(id); }} />}
    </>;
  }

  return <Modal title={automatic ? "新建协作项目" : "写协作任务"} icon={<Workflow size={16} />} onClose={() => { if (!busy) onClose(); }} className="delegate-modal">
    <form className="api-form" onSubmit={submit}>
      {(!!teams.scopes.length || automatic) && <div className="team-switch" role="group" aria-label="分工方式">
        <button type="button" disabled={busy} aria-pressed={method === "leader"} onClick={() => setMethod("leader")}>领导者分工</button>
        <button type="button" disabled={busy} aria-pressed={manual} onClick={() => setMethod("manual")}>手动分工</button>
        <button type="button" disabled={busy} aria-pressed={!automatic} onClick={() => setMethod("cards")}>独立协作单</button>
      </div>}
      {DEMO && <span className="api-note">本机演示，使用模拟回执，不会发送真实消息。</span>}
      {automatic && teams.bindings(scope) && <div className="team-binding-choice">
        <label className="team-progress-option"><input type="checkbox" checked={bind} disabled={busy}
          onChange={e => setBind(e.target.checked)} />长期绑定团队</label>
        <span className="api-note">保留领导者、成员和补充提示。可在领导者会话中查看进度、切换执行或讨论并发起下一轮，直到手动解绑。</span>
      </div>}
      {automatic && <TeamMode policy={policy} setPolicy={setPolicy} />}
      {!automatic && <span className="api-note">每人一张协作单，逐个确认发送，可手动转交给只读会话。</span>}
      <button type="button" disabled={busy} className="pick-link" onClick={() => setStep("source")}>
        <ArrowLeft size={14} />领导者 · {sourceTask ? sessionName(sourceTask) : "会话不可用，请重新选择"}
      </button>
      {!canLead && <div className="api-note" role="status">
        {sourceTask && !sourcePage ? "正在核对领导者权限…" :
          (sourceTask && capabilityReason(sourceTask, sourcePage?.reason)) || "领导者暂不可用，请重新选择。"}
        {sourceTask && sourcePage && fresh(sourceTask) && <button className="pick-link" type="button" disabled={sourcePage.busy}
          onClick={() => void library.load(sourceTask.id, "retry")}>重新核对</button>}
      </div>}
      <label className="api-field">{automatic ? "项目目标" : targets.length > 1 ? "共同目标" : "任务指令"}<textarea required rows={3} maxLength={automatic ? 1400 : 5500} value={instruction} disabled={busy}
        placeholder={automatic ? manual ? "共同目标是什么？在下方给每位成员写分工。" : "想解决什么问题？领导者会先拟定方案，等你批准。" : "交给成员做什么？希望得到什么结果？"} onChange={e => setInstruction(e.target.value)} /></label>
      {automatic && instruction.length > 1400 && <span className="c-failed">请把目标缩短到 1400 字以内。</span>}
      {automatic && <span className="api-note">候选成员 · {targets.length} / 8　未分配任务的会话将保持待命。</span>}
      <div className="pick-targets">
        {targets.map((id, index) => {
          const task = dest.find(t => t.id === id);
          const chosen = quotes[id] ?? [];
          const length = textFor(id).length;
          return <section key={id} className="pick-member">
            <div className="pick-review">
              <Destination task={task} label="会话不可用，请更换" library={library} />
              <button type="button" disabled={busy} className="pick-link" onClick={() => { setReplace(id); setStep("target"); }}>更换</button>
              {targets.length > 1 && <button type="button" aria-label="移除成员" disabled={busy} className="pick-link"
                onClick={() => { clearMember(id); setTargets(prev => prev.filter(x => x !== id)); }}><X size={16} /></button>}
            </div>
            {method === "leader" && <label className="api-field">M{index+1} · 给领导者的分工参考<input disabled={busy} maxLength={160}
              placeholder="选填，例如只负责 Windows 端复测" value={hints[id] ?? ""} onChange={e => setHints({ ...hints, [id]: e.target.value })} /></label>}
            {automatic && task && !deliverable(task, library) && <span className="c-failed">{capabilityReason(task, library.pages.get(id)?.reason) || "该会话暂不能自动接收任务，请更换或切换到独立协作单。"}</span>}
            {method !== "leader" && <label className="api-field">M{index+1} · 成员分工
              <textarea rows={2} maxLength={manual ? 1200 : 3000} value={focus[id] ?? ""} disabled={busy} required={!automatic && targets.length > 1}
                placeholder={manual ? "填写任务，留空则待命" : "例如，独立复测手机端并记录异常"}
                onChange={e => setFocus({ ...focus, [id]: e.target.value })} />
            </label>}
            <label className="api-field">M{index+1} · 补充提示
              <textarea rows={2} maxLength={800} value={prompts[id] ?? ""} disabled={busy}
                placeholder="选填，只随这个成员的任务投递" onChange={e => editPrompt(id,e.target.value)} />
            </label>
            {manual && (focus[id] ?? "").length > 1200 && <small className="c-failed">此项分工超过 1200 字，请缩短。</small>}
            {!automatic && sourceTask && <div className="pick-quote">
              <button type="button" className="pick-link" disabled={busy} aria-expanded={showQuotes === id}
                onClick={() => setShowQuotes(showQuotes === id ? undefined : id)}>
                <Quote size={14} />{showQuotes === id ? "收起对话" : "引用领导者消息"}{chosen.length > 0 && " · 已选 " + chosen.length}</button>
              {showQuotes === id && <div className="pick-quotes"><ConversationPreview key={sourceTask.id} library={library} task={sourceTask} chosen={chosen}
                toggle={entry => { if (!busy) setQuotes({ ...quotes, [id]: chosen.some(m => m.id === entry.id)
                  ? chosen.filter(m => m.id !== entry.id) : [...chosen, entry].sort((a,b) => a.at - b.at) }); }} /></div>}
              <span className={length > 5500 ? "c-failed" : "api-note"}>本成员指令 {length} / 5500 字
                {chosen.length > 0 && <button type="button" disabled={busy} className="pick-link"
                  onClick={() => setQuotes({ ...quotes, [id]: [] })}>清除引用</button>}</span>
            </div>}
          </section>;
        })}
        <button type="button" className="pick-link" disabled={busy || (automatic && targets.length >= 8)} onClick={() => setStep("target")}><Plus size={15} />添加成员</button>
        {manual && !manualValid && <span className="api-note">至少分配一项任务，每项最多 1200 字。执行模式下请避免重复分工。</span>}
        {!automatic && !unique && <span role="status" className="api-note">请为每位成员填写不同的分工，避免重复执行。</span>}
      </div>
      <label className="api-field">{automatic ? "项目名称" : "任务标题"}<input value={title} maxLength={80} disabled={busy} placeholder={automatic ? "选填，默认取目标首行" : "选填，默认取指令首行"} onChange={e => setTitle(e.target.value)} /></label>
      {automatic ? <>
        <label className="api-field">共享资料与验收标准<textarea rows={2} value={notes} maxLength={1100} disabled={busy}
          placeholder="选填，例如关键路径、已知结论和验收要求" onChange={e => setNotes(e.target.value)} /></label>
        <TeamLimits policy={policy} setPolicy={setPolicy} rounds={rounds} setRounds={setRounds} budget={budget} setBudget={setBudget} />
        {teams.scopes.length > 1 && <label className="api-field">托管位置<select value={scope} onChange={e => setScope(e.target.value as TeamScope)}>
          <option value="board">同步主机 · 多端共享</option><option value="desktop">本机 · 仅当前桌面</option>
        </select></label>}
        <p className="api-note">{scope === "desktop" ? "本机托管，退出软件后暂停。 " : "由当前看板后台托管。 "}
          {manual ? "先保存供你审核，批准前不会给任何会话发消息。" : "先发目标、共享资料和分工参考给领导者，等你批准后再派单。"}
          补充提示仅投递给对应成员，项目记录对同一看板可见。</p>
        {!enhanced && <span className="c-failed">当前托管端尚未确认支持新版协作，请检查主机版本或改用独立协作单。</span>}
        {!teams.scopes.includes(scope) && <p className="c-failed">托管端暂时不可用，请等待重连。</p>}
      </> : <><label className="api-field">验收标准<textarea rows={2} value={criteria} maxLength={1200} disabled={busy}
        placeholder="选填，例如附上复现步骤和测试结果" onChange={e => setCriteria(e.target.value)} /></label>
      <p className="api-note">{DEMO ? "演示操作仅保存在本机。" :
        "每位成员只收到共同目标、自己的分工和引用，以及验收标准。协作单在同步设备间共享，确认后才发送。"}</p></>}
      {((!automatic && !collab.enabled) || error) && <p role="alert" className="c-failed">{error || "同步暂不可用，连接恢复后可保存。"}</p>}
      <div className="api-actions"><button type="submit" className="api-primary" disabled={automatic ? !teamReady : !ready}>
        <Check size={15} />{busy ? "保存中…" : manual ? "保存并审核分工" : automatic ? "请领导者拟定分工" : "保存并预览"}</button></div>
    </form>
  </Modal>;
}
