import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Link2, Monitor, Moon, Search, Sun, WifiOff, Sparkles, Radar } from "lucide-react";
import { DEMO, useSnapshot, useTimeline } from "./api";
import { demoSnapshot } from "./mock";
import type { SyncDevice, Task, TaskStatus, ToolId } from "./types";
import { ago, STATUS_LABEL, STATUS_ORDER } from "./format";
import { Sidebar } from "./components/Sidebar";
import { TaskList } from "./components/TaskList";
import { TaskDetail } from "./components/TaskDetail";
import { StatusDot } from "./components/ui";
import { ApiSettings } from "./components/ApiSettings";
import { SyncDevices } from "./components/SyncDevices";
import { SessionSettings } from "./components/SessionSettings";
import { NewSession } from "./components/NewSession";
import { BYTES_PER_KIB, readSessionPreferences, saveSessionPreferences, sessionIsVisible } from "./sessionPreferences";
import { buildTaskTree, expandedTasks, filterTaskTree, type TaskBranch } from "./taskTree";
import { dictation, type DictationStatus } from "./dictation";
import { ANDROID } from "./boardTransport";
import { readNotifications, saveNotifications, useAndroidNotices, type NotificationStatus } from "./sessionNotifications";

type StatusFilter = "live" | "attention" | "working" | "idle" | "finished" | "all";
const STATUS_FILTERS: { id: StatusFilter; label: string; match: (s: TaskStatus, unreadFailure: boolean) => boolean }[] = [
  { id: "live", label: "未关闭", match: (s) => s !== "finished" },
  { id: "attention", label: "需关注", match: (s, unreadFailure) => s === "needs-you" || unreadFailure },
  { id: "working", label: "工作中", match: (s) => s === "working" },
  { id: "idle", label: "空闲", match: (s) => s === "idle" },
  { id: "finished", label: "已关闭", match: (s) => s === "finished" },
  { id: "all", label: "全部", match: () => true },
];

const VIEWED_FAILURES_KEY = "lookout-viewed-failures";

declare global {
  interface Window {
    lookoutFailureAcknowledgements?: {
      read(): Promise<Record<string, number>>;
      mark(id: string, at: number): Promise<void>;
    };
  }
}

function readViewedFailures() {
  try {
    const saved = JSON.parse(localStorage.getItem(VIEWED_FAILURES_KEY) ?? "{}") as Record<string, unknown> | null;
    return new Map(Object.entries(saved ?? {}).filter((entry): entry is [string, number] =>
      typeof entry[1] === "number" && Number.isFinite(entry[1])));
  } catch { return new Map<string, number>(); }
}

function failureAt(task: Task) {
  return task.turn?.endedAt ?? task.statusSince ?? task.updatedAt;
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

function useTheme() {
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    (new URLSearchParams(location.search).get("theme") as "light" | "dark") ||
    (localStorage.getItem("board-theme") as "light" | "dark") ||
    (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem("board-theme", theme); }, [theme]);
  return [theme, setTheme] as const;
}

export default function App({ onConnectionSettings }: { onConnectionSettings?: () => void }) {
  const snap = useSnapshot();
  const offline = !snap.data && !!snap.error;
  const data = snap.data ?? (offline && !onConnectionSettings ? demoSnapshot() : undefined);
  const now = useNow();
  const [theme, setTheme] = useTheme();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sessionSettingsOpen, setSessionSettingsOpen] = useState(false);
  const [notifications, setNotifications] = useState<NotificationStatus>();
  const [notificationsError, setNotificationsError] = useState(false);
  const [voiceInput, setVoiceInput] = useState<DictationStatus>();
  const [voiceStatusError, setVoiceStatusError] = useState(false);
  const [preferences, setPreferences] = useState(readSessionPreferences);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [launchTool, setLaunchTool] = useState<ToolId>();
  const [waitingForLaunch, setWaitingForLaunch] = useState<string>();
  const [openedLaunch, setOpenedLaunch] = useState<string>();
  const [device, setDevice] = useState("all");
  const [mobileDetail, setMobileDetail] = useState(() => new URLSearchParams(location.search).has("task"));

  const [tool, setTool] = useState<ToolId | "all">("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("live");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(() => new URLSearchParams(location.search).get("task"));
  const [collapsedBranches, setCollapsedBranches] = useState(() => new Set<string>());
  const [viewedFailures, setViewedFailures] = useState(readViewedFailures);

  useAndroidNotices(snap.data, notifications);

  useEffect(() => {
    let current = true;
    setNotificationsError(false);
    function refreshNotifications() {
      void readNotifications().then(status => {
        if (current) { setNotifications(status); setNotificationsError(false); }
      }).catch(() => { if (current) setNotificationsError(true); });
    }
    function onVisibility() { if (document.visibilityState === "visible") refreshNotifications(); }
    refreshNotifications();
    if (ANDROID) document.addEventListener("visibilitychange", onVisibility);
    return () => {
      current = false;
      if (ANDROID) document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [sessionSettingsOpen]);

  useEffect(() => window.lookoutNotices?.onOpen(taskId => {
    setDevice("all");
    setTool("all");
    setStatusFilter("all");
    setQuery("");
    setSelectedId(taskId);
    setMobileDetail(true);
  }), []);

  useEffect(() => {
    let current = true;
    void window.lookoutFailureAcknowledgements?.read().then(saved => {
      if (current) setViewedFailures(viewed => new Map([...Object.entries(saved), ...viewed]));
    }).catch(() => { /* Use the acknowledgements already stored by the browser. */ });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    try { localStorage.setItem(VIEWED_FAILURES_KEY, JSON.stringify(Object.fromEntries(viewedFailures))); }
    catch { /* Keep acknowledgements for the current page if storage is unavailable. */ }
  }, [viewedFailures]);

  const markFailureViewed = useCallback((task: Task) => {
    if (task.status !== "failed") return;
    const at = failureAt(task);
    void window.lookoutFailureAcknowledgements?.mark(task.id, at).catch(() => { /* The browser still stores this acknowledgement. */ });
    setViewedFailures(current => {
      if (current.get(task.id) === at) return current;
      return new Map(current).set(task.id, at);
    });
  }, []);

  useEffect(() => {
    let current = true;
    setVoiceStatusError(false);
    void dictation?.status().then(status => {
      if (current) setVoiceInput(status);
    }).catch(() => { if (current) setVoiceStatusError(true); });
    return () => { current = false; };
  }, [sessionSettingsOpen]);

  async function setVoiceEnabled(enabled: boolean) {
    if (dictation) setVoiceInput(await dictation.setEnabled(enabled));
  }
  const summary = data?.summarizer;
  const summaryLabel = summary?.mode !== "llm" ? "规则总结" : summary.error
    ? (summary.succeeded ? "AI 总结部分回退" : "AI 总结异常") : "AI 总结";
  const summaryHint = summary?.mode === "llm" ? [
    summary.model,
    summary.failed ? `${summary.failed} 条任务暂用规则总结` : undefined,
    summary.lastFailure ? `最近一次失败：${summary.lastFailure.message} · ${ago(summary.lastFailure.at, now)}` : summary.error,
  ].filter(Boolean).join("\n") : "规则提炼，未配置 LLM";

  const devices = data?.devices;
  const readOnly = data?.readOnly === true;
  const syncStatus = data?.syncStatus;
  const syncAge = data?.syncLastSeen ? ` · 最后同步 ${ago(data.syncLastSeen, now)}` : "";
  const canSeeDevices = !readOnly && (devices || onConnectionSettings);
  const syncIssue = data?.syncIssue || snap.error;
  const actualDevice = devices?.some(item => item.id === device) ? device : "all";
  const launchDevices: SyncDevice[] = (devices ?? [{ id: "local", name: "本机", online: !snap.error, local: true, launchers: data?.launchers }])
    .filter(candidate => candidate.online && launchTool && candidate.launchers?.includes(launchTool));
  const allDeviceTasks = useMemo(() => (data?.tasks ?? []).filter(task => actualDevice === "all" || task.deviceId === actualDevice),
    [data, actualDevice]);
  const deviceTasks = useMemo(() => allDeviceTasks.filter(task => sessionIsVisible(task, now, preferences.historyDays)),
    [allDeviceTasks, now, preferences.historyDays]);
  const unreadFailures = useMemo(() => new Set(deviceTasks.filter(task =>
    task.status === "failed" && viewedFailures.get(task.id) !== failureAt(task)).map(task => task.id)), [deviceTasks, viewedFailures]);
  const tree = useMemo(() => buildTaskTree(allDeviceTasks, deviceTasks), [allDeviceTasks, deviceTasks]);
  const filteredLists = useMemo(() => {
    const search = query.trim().toLowerCase();
    const toolTasks = deviceTasks.filter(task => tool === "all" || task.tool === tool);
    return STATUS_FILTERS.map(filter => {
      const eligible = new Set(toolTasks.filter(task => filter.match(task.status, unreadFailures.has(task.id))).map(task => task.id));
      const branches = filterTaskTree(tree.roots, eligible, search);
      return { id: filter.id, label: filter.label, branches, count: branches.reduce((sum, branch) => sum + branch.matchCount, 0) };
    });
  }, [tree, deviceTasks, tool, query, unreadFailures]);
  const selectedFilter = filteredLists.find(filter => filter.id === statusFilter)!;
  const groups = useMemo(() => {
    const groups = new Map<ToolId, TaskBranch[]>();
    for (const branch of selectedFilter.branches) {
      const group = groups.get(branch.task.tool);
      if (group) group.push(branch);
      else groups.set(branch.task.tool, [branch]);
    }
    return [...groups];
  }, [selectedFilter]);
  const navigation = useMemo(() => groups.flatMap(([, branches]) => expandedTasks(branches, collapsedBranches)),
    [groups, collapsedBranches]);

  const sessionStarted = useCallback((taskId: string) => {
    setLaunchTool(undefined);
    setDevice("all");
    setTool("all");
    setQuery("");
    setStatusFilter("all");
    setWaitingForLaunch(taskId);
  }, []);

  useEffect(() => {
    if (!waitingForLaunch || !tree.branches.has(waitingForLaunch)) return;
    setSelectedId(waitingForLaunch);
    setOpenedLaunch(waitingForLaunch);
    setMobileDetail(true);
    setWaitingForLaunch(undefined);
  }, [waitingForLaunch, tree.branches]);

  useEffect(() => {
    if (openedLaunch && selectedId !== openedLaunch) setOpenedLaunch(undefined);
  }, [openedLaunch, selectedId]);

  // 选择不在列表里时，自动选第一条
  useEffect(() => {
    if (data && (!selectedId || !tree.branches.has(selectedId))) {
      setSelectedId(navigation[0]?.id ?? null);
    }
  }, [navigation, selectedId, tree.branches, data]);

  useEffect(() => {
    const u = new URL(location.href);
    if (selectedId) u.searchParams.set("task", selectedId); else u.searchParams.delete("task");
    history.replaceState(null, "", u);
  }, [selectedId]);

  // j/k 键盘切换
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (settingsOpen || document.querySelector("dialog[open]")
        || (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]"))) return;
      if (e.key === "/") { e.preventDefault(); document.getElementById("q")?.focus(); return; }
      if (e.key !== "j" && e.key !== "k" && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      let anchorId = selectedId;
      let i = navigation.findIndex(task => task.id === anchorId);
      while (i === -1 && anchorId) {
        anchorId = tree.parents.get(anchorId)?.id ?? null;
        i = navigation.findIndex(task => task.id === anchorId);
      }
      const n = e.key === "j" || e.key === "ArrowDown" ? Math.min(navigation.length - 1, i + 1) : Math.max(0, i - 1);
      if (navigation[n]) {
        e.preventDefault();
        setSelectedId(navigation[n].id);
        markFailureViewed(navigation[n]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigation, selectedId, settingsOpen, tree.parents, markFailureViewed]);

  const selectedBranch = selectedId ? tree.branches.get(selectedId) : undefined;
  const selected: Task | undefined = selectedBranch?.task;
  const parentTask = selectedId ? tree.parents.get(selectedId) : undefined;
  const timeline = useTimeline(selected?.deviceOnline === false ? null : selected?.id ?? null, preferences.timelineKiB * BYTES_PER_KIB);

  function selectTask(id: string) {
    const task = tree.branches.get(id)?.task;
    if (task) markFailureViewed(task);
    const ancestors: string[] = [];
    for (let parent = tree.parents.get(id); parent; parent = tree.parents.get(parent.id)) {
      ancestors.push(parent.id);
    }
    if (ancestors.some(parent => collapsedBranches.has(parent))) {
      setCollapsedBranches(current => {
        const next = new Set(current);
        for (const parent of ancestors) next.delete(parent);
        return next;
      });
    }
    setSelectedId(id);
    setMobileDetail(true);
  }

  function toggleBranch(id: string) {
    setCollapsedBranches(current => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  const totals = useMemo(() => {
    const c: Record<TaskStatus, number> = { "needs-you": 0, working: 0, failed: 0, idle: 0, unknown: 0, finished: 0 };
    for (const t of deviceTasks) if (t.deviceOnline !== false && (t.status !== "failed" || unreadFailures.has(t.id))) c[t.status]++;
    return c;
  }, [deviceTasks, unreadFailures]);

  const sidebarTools = useMemo(() => (data?.tools ?? []).map((tool) => {
    const counts = Object.fromEntries(STATUS_ORDER.map((status) => [status, 0])) as Record<TaskStatus, number>;
    let unreadFailureCount = 0;
    for (const task of deviceTasks) {
      if (task.tool !== tool.id) continue;
      counts[task.status]++;
      if (unreadFailures.has(task.id)) unreadFailureCount++;
    }
    return { ...tool, counts, unreadFailureCount };
  }), [data, deviceTasks, unreadFailures]);

  return (
    <div className={onConnectionSettings ? "app app-android" : "app"}>
      <header className="topbar">
        <div className="brand"><Radar size={18} /><span>lovod-lookout</span></div>
        <div className="kpis">
          {(["needs-you", "working", "failed", "idle"] as TaskStatus[]).filter(s => s !== "failed" || totals.failed > 0).map((s) => (
            <button key={s} className={`kpi kpi-${s}${totals[s] ? "" : " zero"}`}
              onClick={() => setStatusFilter(s === "needs-you" || s === "failed" ? "attention" : s === "working" ? "working" : "idle")}>
              <StatusDot status={s} /><b>{totals[s]}</b>{STATUS_LABEL[s]}
            </button>
          ))}
        </div>
        <div className="top-right">
          <div className="search">
            <Search size={14} />
            <input id="q" placeholder="搜索任务、项目、请求…  /" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          {summary && (
            <span className={`summ${summary.error ? " err" : ""}`} title={summaryHint}>
              <Sparkles size={12} />{summaryLabel}
            </span>
          )}
          <span className={`live${offline || syncStatus === "offline" ? " off" : ""}`} title={syncIssue}>
            {offline ? <><WifiOff size={12} />{onConnectionSettings ? "看板离线" : "后端未连接 · 演示数据"}</>
              : syncStatus === "offline" ? <><WifiOff size={12} />远程同步暂不可用{syncAge}</>
              : syncStatus === "reconnecting" ? <>远程同步重连中{syncAge}</>
              : syncStatus === "connecting" ? "正在连接同步主机"
              : DEMO ? "演示数据" : <><i />{waitingForLaunch ? "正在同步新会话…" : snap.at ? `${ago(snap.at, now)}同步` : "连接中"}</>}
          </span>
          {canSeeDevices && <button className="icon-btn sync-top-entry" type="button" onClick={() => setDevicesOpen(true)} title="设备管理" aria-label="设备管理" aria-haspopup="dialog">
            <Monitor size={16} /><strong>设备管理</strong>{devices && <span>{devices.filter(item => item.online).length}/{devices.length}</span>}
          </button>}
          {onConnectionSettings && <button type="button" className="icon-btn connection-entry" onClick={onConnectionSettings}
            title="连接设置" aria-label="连接设置" aria-haspopup="dialog">{snap.error ? <WifiOff size={17} /> : <Link2 size={17} />}</button>}
          <button className="icon-btn lg" onClick={() => setTheme(theme === "dark" ? "light" : "dark")} title="切换主题">
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </header>

      {!data ? (
        offline && onConnectionSettings
          ? <div className="boot"><WifiOff size={22} /><p>看板离线。请检查 Tailscale 和同步主机。</p>
            <button className="sync-secondary" onClick={onConnectionSettings}>连接设置</button></div>
          : <div className="boot"><div className="spinner" style={{ width: 22, height: 22 }} />
            {onConnectionSettings ? "正在连接看板…" : "正在读取本机 AI 会话…"}</div>
      ) : (
        <main className="layout" data-mobile-detail={mobileDetail && !!selected}>
          <Sidebar tools={sidebarTools} selected={tool} onSelect={setTool}
            onNewSession={!readOnly && !snap.error && !DEMO ? setLaunchTool : undefined}
            quotas={actualDevice === "all" ? data?.quotas : devices?.find(item => item.id === actualDevice && item.online)?.quotas}
            onSettings={readOnly ? undefined : () => setSettingsOpen(true)} apiEnabled={data.summarizer.mode === "llm"}
            onSessionSettings={() => setSessionSettingsOpen(true)} />
          <section className="list-pane">
            {devices && <div className="device-filter">
              <Monitor size={15} aria-hidden="true" />
              <select aria-label="筛选电脑" value={actualDevice} onChange={event => { setDevice(event.target.value); setMobileDetail(false); }}>
                <option value="all">所有电脑</option>
                {devices.map(item => <option key={item.id} value={item.id}>{item.name}{item.online ? "" : item.reconnecting ? "（重连中）" : "（离线）"}</option>)}
              </select>
            </div>}
            <div className="filters">
              {filteredLists.map((f) => (
                <button key={f.id} className={statusFilter === f.id ? "on" : ""} onClick={() => setStatusFilter(f.id)}>
                  {f.label}<span>{f.count}</span>
                </button>
              ))}
            </div>
            {data.tools.length ? <TaskList groups={groups} grouped={tool === "all"} selectedId={selectedId} onSelect={selectTask} now={now}
              collapsed={collapsedBranches} onToggleBranch={toggleBranch} />
              : <div className="empty">本机暂未检测到 AI 工具。</div>}
          </section>
          <section className="detail-pane">
            {selected && <button type="button" className="mobile-back" onClick={() => setMobileDetail(false)}><ArrowLeft size={16} />任务列表</button>}
            {selected ? <TaskDetail key={selected.id} task={selected} timeline={timeline} now={now} messageLimit={preferences.userMessageLimit}
              voiceInput={voiceInput}
              openChat={openedLaunch === selected.id}
              parentTask={parentTask} relatedTasks={selectedBranch?.children.map(branch => branch.task) ?? []} onSelectRelated={selectTask}
              readOnly={readOnly || DEMO}
              connected={!snap.error && selected.deviceOnline !== false} /> : <div className="empty">选择左侧任务查看详情</div>}
          </section>
        </main>
      )}
      {settingsOpen && !readOnly && <ApiSettings onClose={() => setSettingsOpen(false)} />}
      {sessionSettingsOpen && <SessionSettings preferences={preferences} voiceInput={voiceInput} voiceStatusError={voiceStatusError}
        notifications={notifications} notificationsError={notificationsError} onNotificationChange={async (value, requestPermission) =>
          setNotifications(await saveNotifications(value, requestPermission))}
        onVoiceToggle={setVoiceEnabled} onClose={() => setSessionSettingsOpen(false)} onSave={value => {
        saveSessionPreferences(value);
        setPreferences(value);
        setSessionSettingsOpen(false);
      }} />}
      {devicesOpen && canSeeDevices && <SyncDevices devices={devices ?? []} now={now} hubBuild={data?.hubBuild} syncIssue={syncIssue}
        onClose={() => setDevicesOpen(false)} />}
      {launchTool && <NewSession key={launchTool} tool={launchTool} devices={launchDevices}
        preferredDevice={launchDevices.find(item => item.id === actualDevice)?.id ?? launchDevices[0]?.id ?? ""}
        onClose={() => setLaunchTool(undefined)} onStarted={sessionStarted} />}
    </div>
  );
}
