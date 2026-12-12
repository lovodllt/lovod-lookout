import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Workflow, Activity, AlertCircle, ArrowUp, Check, CheckCheck, ChevronRight, CircleHelp, Clock3,
  Eye, EyeOff, Folder, FolderOpen, LayoutDashboard, List, MessageSquareText, Plus, Radio, RefreshCw, RotateCcw, ShieldAlert, Tags, TriangleAlert, Users, WifiOff,
} from "lucide-react";
import { DEMO } from "../api";
import { ago, duration, STATUS_LABEL } from "../format";
import {
  completionTime, defaultRules, deviceState, failureOptions, fresh, groupProjects, projectOf, quietOptions,
  taskAlerts, titleOf, type AlertRules, type Diagnostics, type Page,
} from "../logic/workspace";
import type { Snapshot, Task } from "../types";
import { DelegationView } from "./DelegationView";
import type { Collaboration } from "../store";
import { DeviceSummary, NetworkHealth } from "./NetworkHealth";
import { ToolMark } from "./ui";
import "../workspace.css";

const sections = [
  ["home", "工作台", LayoutDashboard], ["sessions", "会话", List], ["projects", "项目", FolderOpen], ["collaboration", "协作", Workflow],
  ["alerts", "异常监控", Activity], ["network", "网络诊断", Radio],
] as const;

export function WorkspaceNav({ page, onPage, alerts, issue }: {
  page: Page; onPage: (value: Page) => void; alerts: number; issue: boolean;
}) {
  return <nav className="desk-nav" aria-label="主导航">
    {sections.map(([key, name, Icon]) => <button type="button" key={key} aria-current={key === page ? "page" : undefined}
      onClick={() => onPage(key)}><Icon size={17} aria-hidden /><span>{name}</span>
      {key === "alerts" && alerts > 0 && <b>{alerts}</b>}
      {key === "network" && issue && <i aria-label="连接异常" />}</button>)}
  </nav>;
}

const storeKey = DEMO ? "lookout-workspace-demo" : "lookout-workspace";
type Preferences = { rules: AlertRules; reviewed: Record<string, number> };
function loadPreferences(): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(storeKey) ?? "{}");
    const { quietMinutes, failedCommands } = value.rules ?? {};
    return { rules: {
      quietMinutes: quietOptions.includes(quietMinutes) ? quietMinutes : defaultRules.quietMinutes,
      failedCommands: failureOptions.includes(failedCommands) ? failedCommands : defaultRules.failedCommands,
    }, reviewed: value.reviewed && typeof value.reviewed === "object" ? value.reviewed : {} };
  } catch { return { rules: defaultRules, reviewed: {} }; }
}

export function useWorkspace(tasks: Task[], data: Snapshot | undefined, now: number, offline: boolean) {
  const positions = useRef<Partial<Record<Page, number>>>({});
  const [projectSearch, setProjectSearch] = useState("");
  const [prefs, setPrefs] = useState(loadPreferences);
  const [storageError, setStorageError] = useState(false);
  function save(next: Preferences) {
    setPrefs(next);
    try { localStorage.setItem(storeKey, JSON.stringify(next)); setStorageError(false); }
    catch { setStorageError(true); }
  }
  function review(task: Task) {
    const reviewed = { ...prefs.reviewed };
    const at = completionTime(task);
    if (reviewed[task.id] === at) delete reviewed[task.id];
    else reviewed[task.id] = at;
    save({ ...prefs, reviewed: Object.fromEntries(Object.entries(reviewed).sort((a, b) => b[1] - a[1]).slice(0, 500)) });
  }
  const devices = data?.devices;
  const projects = useMemo(() => groupProjects(tasks, devices), [tasks, devices]);
  const incidents = offline ? [] : taskAlerts(tasks, now, prefs.rules, devices);
  const badDevices = devices?.filter(d => deviceState(d) !== "在线") ?? [];
  const issue = offline || !!data?.syncIssue || (!!data?.syncStatus && data.syncStatus !== "online") || badDevices.length > 0;
  return { ...prefs, storageError, positions, projectSearch, setProjectSearch, review, setRules: (rules: AlertRules) => save({ ...prefs, rules }), projects, incidents, badDevices, issue };
}

type Props = {
  collabSearch: string; newCard: number; reviewOnly: boolean; collab: Collaboration; allTasks: Task[]; showApprovals: boolean; onApprovals: (flag: boolean) => void; onCreate: () => void;
  page: Page; onPage: (value: Page) => void; data?: Snapshot; now: number; tasks: Task[];
  state: ReturnType<typeof useWorkspace>; diagnostics: Diagnostics; error?: string; at?: number; refresh: () => void;
  unread: Set<string>; open: (task: Task, chat?: boolean) => void; markRead: (task: Task) => void;
  editTags?: (task: Task) => void; manage?: () => void; days: number;
  refreshing: boolean; onNew?: () => void; project?: string; setProject: (name: string) => void;
};
function Row({ task, now, open, label, icon, detail, action, active, muted }: {
  task: Task; now: number; open: Props["open"]; label?: string; icon?: ReactNode; detail?: string;
  action?: ReactNode; active?: boolean; muted?: boolean;
}) {
  const plan = task.plan;
  const done = plan?.filter(p => p.status === "done").length ?? 0;
  const started = task.turn?.startedAt ?? task.statusSince;
  return <div className="desk-row">
    <button type="button" className="desk-entry" onClick={() => open(task)} title={titleOf(task)}>
      <ToolMark tool={task.tool} size={30} />
      <span className="entry-main">
        <span className="entry-title">{titleOf(task)}</span>
        <span className="entry-body">{detail || task.current?.title || task.stage?.progress || task.headline || STATUS_LABEL[task.status]}</span>
        <span className="entry-meta">{icon}{label && <strong>{label}</strong>}
          <span>{projectOf(task)}</span>{task.deviceName && <span>{task.deviceName}</span>}
        </span>
      </span>
      <span className="entry-end">
        <time>{active && started && now >= started ? duration(now - started) : ago(task.updatedAt, now)}</time>
        {active && !!plan?.length && <span className="entry-plan"><i><b style={{ width: (100 * done / plan.length) + "%" }} /></i>{done}/{plan.length}</span>}
        {!label && !active && <span>{muted ? "状态待确认" : STATUS_LABEL[task.status]}</span>}
      </span>
      {!action && <ChevronRight size={15} />}
    </button>
    {action}
  </div>;
}

function ProjectList({ state, project, setProject, now, open, data, editTags, error, days }: Props) {
  const { projectSearch: search, setProjectSearch: setSearch } = state;
  const term = search.toLowerCase().trim();
  const groups = state.projects.filter(g => !term || g.name.toLowerCase().includes(term) ||
    g.items.some(t => titleOf(t).toLowerCase().includes(term) || t.deviceName?.toLowerCase().includes(term)));
  const focus = groups.find(g => g.name === project) ?? groups[0];
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-pressed=true]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [focus?.name]);
  return <>
    <header className="desk-head"><div><h1>项目</h1><p>近 {days} 天的会话按项目名聚合，保留置顶和活跃会话。</p></div></header>
    <div className="desk-projects">
      <section className="desk-sheet project-list">
        <input type="search" aria-label="筛选项目" placeholder="筛选项目、会话或设备" value={search} onChange={e => setSearch(e.target.value)} />
        <div ref={list}>{groups.map(group => <button type="button" key={group.name} aria-pressed={group === focus} onClick={() => setProject(group.name)}>
          <Folder size={16} /><span>{group.name}</span><small>{group.items.length}</small>
        </button>)}</div>
        {!groups.length && <p className="desk-note">没有匹配的项目</p>}
      </section>
      {focus && <section className="desk-sheet project-focus">
        <h2><FolderOpen size={18} />{focus.name}</h2>
        <p className="desk-note">{focus.items.length} 个会话 · {focus.tools.length} 个工具 · {focus.sources} 台电脑
          {!error && ` · ${focus.working} 个工作中 · ${focus.waiting} 个待处理`}</p>
        {editTags && <p className="desk-note">用标签 <strong>#项目/名称</strong> 手动分组，优先采用第一个项目标签。</p>}
        {focus.items.map(t => <Row key={t.id} task={t} now={now} open={open} muted={!!error || !fresh(t, data?.devices)}
          action={editTags && <button className="desk-icon" title="编辑分组标签" aria-label={`编辑分组标签 · ${titleOf(t)}`} onClick={() => editTags(t)}><Tags size={15} /></button>} />)}
      </section>}
    </div>
  </>;
}

function Alerts({ state, now, open, onPage, error, unread, markRead }: Props) {
  const { rules, incidents, setRules, badDevices } = state;
  return <>
    <header className="desk-head"><div><h1>异常监控</h1><p>按会话最近的活动和本轮命令统计检查，规则仅在当前客户端生效。</p></div></header>
    <div className="desk-columns">
      <div className="desk-stack">
        {state.issue && <button type="button" className="desk-notice" onClick={() => onPage("network")}><WifiOff size={16} />
          {error ? "刷新失败，暂停判断会话异常" : badDevices.length ? `${badDevices.length} 台设备连接或上报异常` : "同步连接异常"}，查看网络诊断<ChevronRight size={15} /></button>}
        <section className="desk-sheet">
          <h2><Activity size={16} />需要排查 <small>{incidents.length}</small></h2>
          {!incidents.length && <p className="desk-calm">{error ? "重连后自动恢复检查" : "当前没有在线会话触发规则"}</p>}
          {incidents.map(({ task, reasons, failed }) => <Row key={task.id} task={task} now={now} open={open}
            icon={<TriangleAlert className={failed ? "c-failed" : "c-needs"} size={14} />}
            label={reasons.join(" · ")} action={failed && (unread.has(task.id)
              ? <button className="desk-icon" title="标为已读" aria-label="标为已读" onClick={() => markRead(task)}><CheckCheck size={17} /></button> : <small className="desk-read">已读</small>)} />)}
        </section>
      </div>
      <section className="desk-sheet desk-rules">
        <h2>监控规则</h2>
        <label>工作中无新记录<select value={rules.quietMinutes} onChange={e => setRules({ ...rules, quietMinutes: Number(e.target.value) })}>
          {quietOptions.map(n => <option key={n} value={n}>{n ? n + " 分钟" : "关闭"}</option>)}</select></label>
        <label>本轮命令失败累计<select value={rules.failedCommands} onChange={e => setRules({ ...rules, failedCommands: Number(e.target.value) })}>
          {failureOptions.map(n => <option key={n} value={n}>{n ? n + " 次" : "关闭"}</option>)}</select></label>
        <p className="desk-note">长时间运行的程序也可能没有输出。提醒只供排查，不会停止或重试任务。</p>
        <p className="desk-note">执行失败始终展示。已读只清除工作台提醒。</p>
      </section>
    </div>
  </>;
}

function Home(props: Props) {
  const { data, tasks, state, now, error, unread, open, onPage, setProject, markRead } = props;
  const live = tasks.filter(t => !error && fresh(t, data?.devices));
  const waiting = live.filter(t => t.status === "needs-you").sort((a, b) => a.updatedAt - b.updatedAt);
  const running = live.filter(t => t.status === "working");
  const attention = state.incidents.filter(i => !i.failed || unread.has(i.task.id));
  const count = waiting.length + attention.length;
  const reviewCount = props.collab.items.filter(i => i.status === "delivered").length;
  const teamCount = props.collab.teams.projects.filter(p => p.stage === "review" || p.stage === "delivered"
    || (p.stage !== "cancelled" && p.stage !== "verified" && p.jobs.some(j => j.state === "blocked"))).length;
  const approvalCount = waiting.filter(t => t.waiting?.reason === "permission").length;
  function collaboration(approvals: boolean) { onPage("collaboration"); props.onApprovals(approvals); }
  const completed = tasks.filter(t => completionTime(t) > 0 && now - completionTime(t) <= props.days * 86400000).sort((a, b) => completionTime(b) - completionTime(a));
  const [showAll, setShowAll] = useState(false);
  const pending = completed.filter(t => state.reviewed[t.id] !== completionTime(t));
  const shown = showAll ? completed : pending;
  return <>
    <header className="desk-head">
      <div><h1>工作台</h1><p>{error ? "正在显示上次同步的记录" : `${running.length} 个会话正在工作，${count ? count + " 个需要关注" : "暂时没有待处理事项"}`}</p></div>
      <div className="desk-head-actions">
        {props.collab.enabled && <button className="desk-icon" title="新建协作单" aria-label="新建协作单" onClick={props.onCreate}><Workflow size={17} /></button>}
        <button type="button" className="desk-icon" aria-label="刷新工作台" title="刷新工作台" disabled={props.refreshing} onClick={props.refresh}>
          <RefreshCw size={16} className={props.refreshing ? "spinning" : ""} />
        </button>
        {props.onNew && <button type="button" className="desk-icon accent" title="新建会话" aria-label="新建会话" onClick={props.onNew}><Plus size={19} /></button>}
      </div>
    </header>
    {(approvalCount > 0 || reviewCount > 0 || teamCount > 0) && <div className="collab-shortcuts">
      {teamCount > 0 && <button onClick={() => { props.collab.teams.setManual(false); collaboration(false); }}><Users size={15} />协作项目待处理 {teamCount}<ChevronRight size={14} /></button>}
      {approvalCount > 0 && <button onClick={() => collaboration(true)}><ShieldAlert size={15} />待审批 {approvalCount}<ChevronRight size={14} /></button>}
      {reviewCount > 0 && <button onClick={() => { props.collab.teams.setManual(true); collaboration(false); }}><Workflow size={15} />协作待验收 {reviewCount}<ChevronRight size={14} /></button>}
    </div>}
    {state.issue && <button type="button" className="desk-notice" onClick={() => onPage("network")}><WifiOff size={15} />
      连接或上报异常，查看网络诊断<ChevronRight size={14} /></button>}
    <div className="desk-columns">
      <div className="desk-stack">
        <section className="desk-sheet">
          <h2><CircleHelp size={17} />待处理<small>{count}</small></h2>
          {!count && <div className="desk-calm"><CheckCheck size={16} />{error ? "等待连接恢复" : "当前没有待处理的问题或新告警"}</div>}
          {waiting.map(t => {
            const permission = t.waiting?.reason === "permission";
            const question = t.waiting?.reason === "question";
            return <Row key={t.id} task={t} now={now} open={open} detail={t.waiting?.text || t.headline}
              icon={permission ? <ShieldAlert size={14} className="c-needs" /> : <CircleHelp size={14} className="c-needs" />}
              label={permission ? "待审批" : question ? "待回答" : "待处理"}
              action={<button className="desk-icon accent" title={question ? "看对话" : "看详情"} aria-label={question ? "看对话" : "看详情"} onClick={() => open(t, question)}>
                {question ? <MessageSquareText size={17} /> : <ChevronRight size={19} />}</button>} />;
          })}
          {attention.map(({ task, reasons, failed }) => <Row task={task} key={task.id} now={now} open={open}
            icon={<AlertCircle size={14} className={failed ? "c-failed" : "c-needs"} />} label={reasons.join(" · ")}
            action={failed && <button className="desk-icon" aria-label="标为已读" title="标为已读" onClick={() => markRead(task)}><CheckCheck size={17} /></button>} />)}
        </section>
        <section className="desk-sheet">
          <h2><Activity size={17} />正在进行<small>{running.length}</small></h2>
          {!running.length && <p className="desk-calm">{error ? "在线状态待确认" : "没有正在运行的会话"}</p>}
          {running.map(t => <Row key={t.id} task={t} now={now} open={open} active icon={<Clock3 size={13} />}
            label={ago(t.updatedAt, now) + "更新"} />)}
        </section>
        <section className="desk-sheet">
          <h2><CheckCheck size={17} />待验收<small>{pending.length}</small>
            {completed.length > pending.length && <button className="desk-icon" title={showAll ? "只看待验收" : "显示已看"} aria-label={showAll ? "只看待验收" : "显示已看"} onClick={() => setShowAll(!showAll)}>
              {showAll ? <EyeOff size={16} /> : <Eye size={16} />}</button>}</h2>
          {!shown.length && <p className="desk-calm">暂无待查看的已完成回合</p>}
          {shown.map(t => <Row key={t.id} task={t} now={now} open={open} detail={t.lastMessage?.text || t.headline}
            label={ago(completionTime(t), now) + "完成"} action={
              state.reviewed[t.id] === completionTime(t)
                ? <button className="desk-icon" title="撤销已看" aria-label="撤销已看" onClick={() => state.review(t)}><RotateCcw size={16} /></button>
                : <button className="desk-icon" title="标为已看" aria-label="标为已看" onClick={() => state.review(t)}><Check size={18} /></button>} />)}
        </section>
      </div>
      <div className="desk-stack">
        <DeviceSummary {...props} onOpen={() => onPage("network")} />
        <section className="desk-sheet">
          <button className="desk-link" onClick={() => onPage("projects")}><FolderOpen size={16} />近期项目<ChevronRight size={16} /></button>
          {!state.projects.length && <p className="desk-note">暂无项目</p>}
          {state.projects.slice(0, 6).map(g => <button className="desk-project" key={g.name} onClick={() => { setProject(g.name); onPage("projects"); }}>
            <Folder size={16} /><span>{g.name}</span>
            <span className="desk-tools">{g.tools.map(tool => <ToolMark key={tool} tool={tool} size={21} />)}</span><small>{g.items.length}</small>
          </button>)}
        </section>
      </div>
    </div>
  </>;
}

export function Workspace(props: Props) {
  const scroller = useRef<HTMLElement>(null);
  const [showTop, setShowTop] = useState(false);
  const { page, state: { positions } } = props;
  useLayoutEffect(() => {
    const node = scroller.current!;
    node.scrollTop = positions.current[page] ?? 0;
    setShowTop(node.scrollTop > node.clientHeight);
    return () => { positions.current[page] = node.scrollTop; };
  }, [page, positions]);
  useLayoutEffect(() => {
    if (page === "collaboration" && scroller.current) scroller.current.scrollTop = 0;
  }, [props.newCard]);
  return <section ref={scroller} className="desk-page" key={props.page}
    onScroll={e => setShowTop(e.currentTarget.scrollTop > e.currentTarget.clientHeight)}>
    <div className="desk-content">
      {props.state.storageError && <p role="alert">设置只能在当前页面暂存，刷新后可能丢失。</p>}
      {props.page === "home" && <Home {...props} />}
      {props.page === "collaboration" && <DelegationView search={props.collabSearch} key={props.newCard} initialFilter={props.reviewOnly ? "review" : "all"} collab={props.collab} tasks={props.allTasks} now={props.now} open={props.open}
        onCreate={props.onCreate} showApprovals={props.showApprovals} onApprovals={props.onApprovals} readOnly={!!props.data?.readOnly} />}
      {props.page === "projects" && <ProjectList {...props} />}
      {props.page === "alerts" && <Alerts {...props} />}
      {props.page === "network" && <NetworkHealth {...props} />}
    </div>
    {showTop && <button className="desk-icon back-top" title="回到顶部" aria-label="回到顶部" onClick={() =>
      scroller.current?.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}>
      <ArrowUp size={18} />
    </button>}
  </section>;
}
