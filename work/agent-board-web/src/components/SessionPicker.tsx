import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ChevronDown, FolderOpen, History, Pin, Plus, Search, X } from "lucide-react";
import { DEMO, readEarlierMessages, readSessionPreview } from "../api";
import { ago, clock, dayLabel, STATUS_LABEL, TOOL_META } from "../format";
import { capabilityReason, qualifiedId, sessionCode, sessionMatch, sessionSearch, targetState } from "../logic/delegation";
import { fresh, lastActivity, projectOf, titleOf } from "../logic/workspace";
import type { ConversationEntry, Delegation, Task } from "../types";
import { ToolMark } from "./ui";
import "./sessionPicker.css";

const chunk = 8;
const previewLimit = 6;
type Preview = { rows: ConversationEntry[]; cursor?: string; error?: boolean; busy?: boolean; reason?: string };
type Library = ReturnType<typeof useSessionLibrary>;

/** Ephemeral, dialog-scoped cache. Never walk the device history on every keystroke. */
export function useSessionLibrary(tasks: Task[]) {
  const [pages, setPages] = useState(new Map<string, Preview>());
  const live = useRef(new Map<string, AbortController>());
  const cache = useRef(new Map<string, Preview>());
  useEffect(() => () => {
    live.current.forEach(request => request.abort());
    live.current.clear();
  }, []);
  const load = useCallback(async (id: string, action: "preview" | "older" | "retry" = "preview") => {
    const current = cache.current.get(id);
    if (live.current.has(id) || (action === "preview" && current)) return;
    const controller = new AbortController();
    live.current.set(id, controller);
    const before = action === "older" ? current?.cursor : undefined;
    const publish = (entry: Preview) => {
      cache.current.set(id, entry);
      setPages(prev => new Map(prev).set(id, entry));
    };
    setPages(prev => new Map(prev).set(id, { rows: [], ...current, busy: true, error: false }));
    try {
      const page = before ? await readEarlierMessages(id, before, 12, controller.signal)
        : await readSessionPreview(id, previewLimit, controller.signal);
      if (controller.signal.aborted) return;
      const rows = (page.conversation ?? []).filter(message => message.text?.trim() && message.phase !== "commentary");
      const cursor = page.previousCursor === before ? undefined : page.previousCursor;
      publish({ rows: before && current ? [...rows, ...current.rows] : rows, cursor,
        reason: DEMO ? undefined : before ? current?.reason : page.mode ? undefined : page.reason || "当前会话仅支持查看。" });
    } catch {
      if (!controller.signal.aborted) publish({ rows: [], ...current, error: true });
    } finally {
      if (live.current.get(id) === controller) live.current.delete(id);
    }
  }, []);
  // The first preview may have resolved an older thread's previously unknown status.
  const retried = useRef(new Set<string>());
  useEffect(() => {
    for (const task of tasks) {
      const page = pages.get(task.id);
      if (!page?.reason?.startsWith("暂时无法确认") || task.status === "unknown") {
        retried.current.delete(task.id);
      } else if (!page.busy && !page.error && fresh(task) && !retried.current.has(task.id)) {
        retried.current.add(task.id);
        void load(task.id, "retry");
      }
    }
  }, [tasks, pages, load]);
  return { pages, load };
}

function Highlight({ text, words }: { text: string; words: string[] }) {
  if (!words.length) return <>{text}</>;
  const lower = text.toLowerCase();
  const parts = [];
  let from = 0;
  for (let i = 0; i < text.length;) {
    const hit = words.find(w => lower.startsWith(w, i));
    if (!hit) { i++; continue; }
    parts.push(text.slice(from, i), <mark key={i}>{text.slice(i, i + hit.length)}</mark>);
    from = i += hit.length;
  }
  return <>{parts}{text.slice(from)}</>;
}

function MessageExcerpt({ text, words }: { text: string; words: string[] }) {
  const [expanded, setExpanded] = useState(false);
  const hit = words.find(word => text.toLowerCase().includes(word));
  const start = hit && !expanded ? Math.max(0, text.toLowerCase().indexOf(hit) - 52) : 0;
  const short = text.length > 240;
  return <div className="pick-excerpt">
    <Highlight words={words} text={expanded || !short ? text : (start ? "…" : "") + text.slice(start, start + 240) + (start + 240 < text.length ? "…" : "")} />
    {short && <button type="button" className="pick-link" onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开"}</button>}
  </div>;
}

export function ConversationPreview({ task, library, words = [], chosen, toggle }: {
  task: Task; library: Library; words?: string[]; chosen?: ConversationEntry[]; toggle?: (entry: ConversationEntry) => void;
}) {
  const { pages, load } = library;
  const page = pages.get(task.id);
  const available = fresh(task);
  useEffect(() => {
    if (!available) return;
    const timer = window.setTimeout(() => void load(task.id), 220);
    return () => window.clearTimeout(timer);
  }, [available, task.id, load]);
  const messages = page?.rows ?? [];
  const hits = words.length ? messages.filter(m => words.some(w => m.text.toLowerCase().includes(w))) : [];
  const display = hits.length ? hits : messages;
  if (!available) return <p className="api-note">设备暂不可用，当前仅展示快照。</p>;
  return <div className="pick-messages">
    {hits.length > 0 && <span className="api-note">匹配到 {hits.length} 条对话</span>}
    {[...display].reverse().map(m => <div className="pick-message" key={m.id}>
      <div><strong>{m.role === "user" ? "我" : TOOL_META[task.tool].name}</strong>
        <time>{dayLabel(m.at, Date.now())} {clock(m.at)}</time>
        {toggle && <label><input type="checkbox" checked={!!chosen?.some(c => c.id === m.id)} onChange={() => toggle(m)} />引用</label>}
      </div>
      <MessageExcerpt text={m.text} words={words} />
    </div>)}
    {page?.reason && <p className="api-note">{capabilityReason(task, page.reason)}</p>}
    {!page || page.busy ? <span className="api-note" role="status">正在读取对话…</span> : page.error ?
      <button type="button" className="pick-link" onClick={() => void load(task.id, page.cursor ? "older" : "retry")}>读取失败，点击重试</button> : <>
        {!messages.length && <span className="api-note">暂无可预览的对话文本</span>}
        {page.cursor && <button type="button" className="pick-link" onClick={() => void load(task.id, "older")}>加载更早消息</button>}
      </>}
  </div>;
}

export function sessionName(t: Task) {
  return [titleOf(t), t.deviceName, TOOL_META[t.tool].name, t.surface, sessionCode(t)].filter(Boolean).join(" · ");
}

export function SessionPicker({ tasks, source, choosingSource, exclude, selected, recent, library, onPick, onSource, onCancel, onLaunch, memberPrompt, onMemberPrompt }: {
  tasks: Task[]; source?: Task; choosingSource: boolean; exclude: string[]; selected?: string;
  recent: Delegation[]; library: Library; onPick: (task: Task) => void; onSource: () => void;
  onCancel?: () => void; onLaunch?: () => void;
  memberPrompt?: Record<string,string>; onMemberPrompt?: (id:string, value:string) => void;
}) {
  const [query, setQuery] = useState("");
  const [device, setDevice] = useState("");
  const [project, setProject] = useState("");
  const [tool, setTool] = useState("");
  const [direct, setDirect] = useState(false);
  const [focus, setFocus] = useState(selected);
  const [peek, setPeek] = useState(false);
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 680px)").matches);
  const [scanning, setScanning] = useState(false);
  const stop = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const words = useMemo(() => sessionSearch(query), [query]);
  const same = source && projectOf(source);
  const eligible = tasks.filter(t => !t.meta?.archived && !exclude.includes(t.id));
  const names = new Map<string, number>();
  for (const task of eligible) names.set(titleOf(task), (names.get(titleOf(task)) ?? 0) + 1);
  const devices = new Map(eligible.map(t => [t.deviceId ?? "local", t.deviceName || "本机"]));
  const projects = [...new Set(eligible.map(projectOf))].sort((a,b) => a.localeCompare(b, "zh-CN"));
  const tools = [...new Set(eligible.map(t => t.tool))];
  const times = useMemo(() => {
    const touched = new Map<string, number>();
    for (const d of recent) {
      if (d.toTaskId && (!source || d.fromTaskId === qualifiedId(source)))
        touched.set(d.toTaskId, Math.max(touched.get(d.toTaskId) ?? 0, d.updatedAt));
    }
    return touched;
  }, [recent, source]);
  const pool = eligible.filter(t => (!device || (t.deviceId ?? "local") === device)
    && (!project || projectOf(t) === project) && (!tool || tool === t.tool))
    .map(t => {
      const state = targetState(t, DEMO, library.pages.get(t.id));
      return { t, state, canSend: state === "可直发" || state === "需排队",
        sameProject: same && same !== "未分组" && same === projectOf(t), used: times.get(qualifiedId(t)) ?? 0 };
    }).filter(r => !direct || r.canSend)
    .sort((a,b) => Number(!!b.sameProject) - Number(!!a.sameProject) || Number(b.canSend) - Number(a.canSend)
      || Number(!!b.t.meta?.pinned) - Number(!!a.t.meta?.pinned) || b.used - a.used || lastActivity(b.t) - lastActivity(a.t));
  const rows = pool.flatMap(row => {
    const { t } = row;
    const snippets = [t.stage?.progress, t.headline, t.lastMessage?.text, t.goal, t.stage?.task, t.current?.title,
      t.title, t.cwd, t.meta?.tags?.join(" "), t.surface, sessionCode(t), t.sessionId, t.id];
    const labels = [titleOf(t), t.deviceName || "本机", TOOL_META[t.tool].name, t.tool, projectOf(t), row.state, STATUS_LABEL[t.status]];
    const history = library.pages.get(t.id)?.rows;
    const snippet = sessionMatch(words, labels, snippets) ?? (history?.length ?
      sessionMatch(words, labels, [...snippets, ...history.map(m => m.text)]) : undefined);
    return snippet === undefined ? [] : [{ ...row, snippet: snippet.trim().slice(0, 160) }];
  });
  const active = rows.find(r => r.t.id === focus) ?? (narrow && peek ? undefined : rows[0]);
  const task = active?.t;
  const checked = DEMO || !!(task && library.pages.has(task.id) && !library.pages.get(task.id)?.busy);
  const loadPreview = !!task && (!narrow || peek);
  const remaining = pool.filter(({ t }) => fresh(t) && !library.pages.has(t.id) && !rows.some(r => r.t.id === t.id));
  const errors = pool.filter(({ t }) => library.pages.get(t.id)?.error).length;
  useEffect(() => {
    const media = matchMedia("(max-width: 680px)");
    const resize = () => setNarrow(media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  useEffect(() => {
    setScanning(false);
    if (list.current) list.current.scrollTop = 0;
    return () => stop.current?.abort();
  }, [query, device, project, tool, direct]);
  useEffect(() => {
    if (task && task.id !== focus) setFocus(task.id);
    if (!task) setPeek(false);
  }, [task, focus]);
  // The Android back button dispatches cancel directly on the open dialog.
  useEffect(() => {
    if (!narrow || !peek) return;
    const dialog = list.current?.closest("dialog");
    function back(event: Event) {
      event.preventDefault();
      event.stopPropagation();
      setPeek(false);
    }
    dialog?.addEventListener("cancel", back, true);
    return () => dialog?.removeEventListener("cancel", back, true);
  }, [narrow, peek]);
  async function scan() {
    const controller = new AbortController();
    stop.current = controller;
    const queue = remaining.slice(0, chunk);
    setScanning(true);
    async function worker() {
      while (!controller.signal.aborted && queue.length) {
        const next = queue.shift();
        if (next) await library.load(next.t.id);
      }
    }
    await Promise.all([worker(), worker()]);
    if (!controller.signal.aborted) setScanning(false);
  }
  function reset() {
    setQuery(""); setTool(""); setDevice(""); setProject(""); setDirect(false);
  }
  const filtered = !!(query || tool || device || project || direct);
  const cancel = () => { if (narrow && peek) setPeek(false); else onCancel?.(); };
  return <div className={"pick-body" + (peek ? " is-peek" : "")} onKeyDown={e => {
    if (e.key === "Escape" && narrow && peek) { e.preventDefault(); setPeek(false); }
  }}>
    <div className="pick-tools">
      <div className="pick-source">
        {choosingSource ? <span className="api-note">领导者负责汇总成员结果</span> :
          <button type="button" className="pick-link" onClick={() => onSource()} title={source && sessionName(source)}>
            <span>领导者</span><strong>{source ? sessionName(source) : "请重新选择"}</strong><ChevronDown size={14} /></button>}
        {onLaunch && <button type="button" className="pick-link" onClick={onLaunch}><Plus size={15} />{choosingSource ? "新建领导者" : "新会话"}</button>}
        {onCancel && <button type="button" className="pick-link" onClick={cancel}><ArrowLeft size={14} />返回</button>}
      </div>
      <div className="pick-search">
        <Search size={16} />
        <input type="text" aria-label="筛选会话" placeholder="搜会话、项目或关键词" maxLength={128}
          value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && task) {
              e.preventDefault(); setPeek(true); list.current?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus();
            }
          }} />
        {query && <button type="button" aria-label="清空关键词" onClick={() => setQuery("")}><X size={15} /></button>}
      </div>
      <div className="pick-filters">
        <select aria-label="筛选设备" value={device} onChange={e => setDevice(e.target.value)}>
          <option value="">全部设备</option>
          {[...devices].map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select>
        <select aria-label="筛选工具" value={tool} onChange={e => setTool(e.target.value)}>
          <option value="">全部工具</option>
          {tools.map(id => <option key={id} value={id}>{TOOL_META[id].name}</option>)}
        </select>
        <select aria-label="筛选项目" value={project} onChange={e => setProject(e.target.value)}>
          <option value="">全部项目</option>
          {projects.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
        {same && same !== "未分组" && !choosingSource && <button type="button" aria-pressed={project === same}
          onClick={() => setProject(project === same ? "" : same)}><FolderOpen size={14} />同项目</button>}
        {!choosingSource && <button type="button" aria-pressed={direct} onClick={() => setDirect(!direct)}>可投递</button>}
      </div>
      {words.length > 0 && <div className="pick-scan">
        <span>已搜摘要和已读对话{errors > 0 && " · " + errors + " 条读取失败"}</span>
        {scanning ? <button type="button" className="pick-link" onClick={() => { stop.current?.abort(); setScanning(false); }}>停止搜索</button>
          : remaining.length > 0 && <button type="button" className="pick-link" onClick={() => void scan()}
            title="分批查找其他在线会话最近 6 轮对话"><History size={14} />搜对话 · 接下来 {Math.min(remaining.length, chunk)} 条</button>}
      </div>}
    </div>
    <div className="pick-grid">
      <div className="pick-list" ref={list} onKeyDown={e => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        const buttons = list.current!.querySelectorAll<HTMLButtonElement>(".pick-row");
        const at = Array.from(buttons).indexOf(e.target as HTMLButtonElement);
        if (at === -1) return;
        e.preventDefault();
        const next = at + (e.key === "ArrowDown" ? 1 : -1);
        if (buttons[next]) { buttons[next].focus(); setFocus(rows[next].t.id); }
      }}>
        <div className="pick-count">
          <span aria-live="polite">{rows.length} 个会话{same && same !== "未分组" && !project && " · 同项目优先"}</span>
          {filtered && <button type="button" className="pick-link" onClick={reset}>清空筛选</button>}
        </div>
        {!rows.length && <div className="pick-empty">{scanning ? "正在搜索最近对话…" : "没有匹配的会话"}</div>}
        {rows.map(({ t, snippet, state }) => <button type="button" className="pick-row" key={t.id} title={sessionName(t)}
          aria-current={t.id === task?.id} onClick={() => { setFocus(t.id); setPeek(true); }}>
          <ToolMark tool={t.tool} size={29} />
          <span className="pick-text">
            <span className="pick-title"><strong>{t.meta?.pinned && <Pin size={12} />}<Highlight text={titleOf(t)} words={words} /></strong><time>{ago(lastActivity(t), Date.now())}</time></span>
            <span className="pick-meta"><span><Highlight text={(t.deviceName || "本机") + " · " + TOOL_META[t.tool].name} words={words} /></span>
              {names.get(titleOf(t))! > 1 && <span className="pick-code">{sessionCode(t)}</span>}
              <span data-state={state}>{state}</span></span>
            <span className="pick-snippet"><Highlight text={snippet || projectOf(t)} words={words} /></span>
          </span>
        </button>)}
      </div>
      <div className="pick-panel">
        {loadPreview ? <>
          <div className="pick-heading">
            <button type="button" className="pick-link pick-back" onClick={cancel}><ArrowLeft size={14} />返回列表</button>
            <span><FolderOpen size={14} /> <Highlight text={projectOf(task)} words={words} /></span>
            <strong>{titleOf(task)}</strong>
            <span>{task.deviceName || "本机"} · {TOOL_META[task.tool].name} · {task.surface} · {STATUS_LABEL[task.status]} · {sessionCode(task)}</span>
            {task.cwd && <span>{task.cwd}</span>}
          </div>
          <div className="pick-scroll" key={task.id}>
            <ConversationPreview task={task} library={library} words={words} />
          </div>
          <div className="pick-actions">
            {!choosingSource && onMemberPrompt && <label className="api-field picker-prompt">给此会话的补充提示
              <textarea key={task.id} rows={2} maxLength={800} value={memberPrompt?.[task.id] ?? ""}
                placeholder="选填，例如只核对显存，列出测试条件" onChange={e => onMemberPrompt(task.id,e.target.value)} />
            </label>}
            <span className="api-note">{choosingSource ? !active.canSend ? "领导者需要能通过看板收发消息。" :
              !checked ? "正在核对会话权限…" : "选定后可以手动分工，或交给领导者拟定。" : !active.canSend ?
              "可保存协作单，再复制指令手动转交。" : active.state === "需排队" ? "会话正在工作，发送后可能排队。" : "确认后才会发送指令。"}</span>
            <button type="button" className="pick-next" disabled={choosingSource && (!checked || !active.canSend)}
              onClick={() => onPick(task)}>{choosingSource ? "设为领导者" : "写任务"}<ArrowRight size={16} /></button>
          </div>
        </> : <div className="pick-empty">选择会话查看最近对话</div>}
      </div>
    </div>
  </div>;
}
