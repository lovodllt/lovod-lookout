import type { SessionMessage, Snapshot, SyncDevice, Task } from "../types";

export type Page = "home" | "collaboration" | "sessions" | "projects" | "alerts" | "network";
export function pageFromURL(params: URLSearchParams): Page {
  if (params.has("task")) return "sessions";
  const view = params.get("view");
  return view === "collaboration" || view === "projects" || view === "alerts" || view === "network" || view === "sessions" ? view : "home";
}

export function deviceState(device: SyncDevice) {
  if (device.awaitingSnapshot) return "等待首报";
  if (device.reconnecting) return "重连中";
  if (!device.online) return "离线";
  if (device.stale) return "数据滞后";
  if (device.syncReportOnline === false) return "上报异常";
  return "在线";
}

export function fresh(task: Task, devices?: SyncDevice[]) {
  const source = devices?.find(d => d.id === task.deviceId);
  return task.deviceOnline !== false && !task.deviceReconnecting && !task.deviceDataStale
    && (!source || (source.online && !source.stale && !source.reconnecting && !source.awaitingSnapshot));
}

export const titleOf = (task: Task) => task.meta?.alias || task.title;
export function projectOf(task: Task) {
  const group = task.meta?.tags?.find(tag => /^项目\/.+/.test(tag))?.slice(3).trim();
  return group || task.project?.trim() || task.cwd?.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "未分组";
}

export function groupProjects(tasks: Task[], devices?: SyncDevice[]) {
  const groups = new Map<string, Task[]>();
  for (const task of tasks) {
    const key = projectOf(task);
    const group = groups.get(key);
    if (group) group.push(task);
    else groups.set(key, [task]);
  }
  return [...groups].map(([name, items]) => {
    const active = items.filter(task => fresh(task, devices));
    const working = active.filter(task => task.status === "working").length;
    const waiting = active.filter(task => task.status === "needs-you").length;
    const tools = [...new Set(items.map(task => task.tool))];
    const sources = new Set(items.map(task => task.deviceId ?? task.deviceName ?? "local"));
    const rank = (task: Task) => !fresh(task, devices) ? 3 : task.status === "needs-you" ? 0 : task.status === "working" ? 1 : 2;
    const latest = Math.max(...items.map(task => task.updatedAt));
    items.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
    return { name, items, working, waiting, tools, sources: sources.size, latest };
  }).sort((a, b) => Number(a.name === "未分组") - Number(b.name === "未分组")
    || b.waiting - a.waiting || b.working - a.working || b.latest - a.latest);
}

export type AlertRules = { quietMinutes: number; failedCommands: number };
export const defaultRules: AlertRules = { quietMinutes: 15, failedCommands: 3 };
export const quietOptions = [5, 15, 30, 60, 0];
export const failureOptions = [2, 3, 5, 10, 0];

export function lastActivity(task: Task) {
  return Math.max(task.updatedAt, task.current?.at ?? 0, task.lastMessage?.at ?? 0, task.stage?.at ?? 0,
    task.turn?.startedAt ?? 0, task.statusSince ?? 0);
}

export function hasFailure(task: Task) {
  return task.status === "failed" || (task.turnOutcome === "failed" && task.status !== "working" && task.status !== "needs-you");
}

export type Incident = { task: Task; reasons: string[]; failed: boolean };
export function taskAlerts(tasks: Task[], now: number, rules: AlertRules, devices?: SyncDevice[]) {
  const incidents: Incident[] = [];
  for (const task of tasks) {
    if (task.meta?.archived || !fresh(task, devices)) continue;
    const reasons: string[] = [];
    const failed = hasFailure(task);
    if (failed) reasons.push("执行失败");
    else if (task.status === "working") {
      const last = lastActivity(task);
      if (rules.quietMinutes && last > 0 && now - last >= rules.quietMinutes * 60_000)
        reasons.push(`${Math.floor((now - last) / 60_000)} 分钟无新记录`);
      if (rules.failedCommands && task.stats.commandsFailed >= rules.failedCommands)
        reasons.push(`本轮 ${task.stats.commandsFailed} 条命令失败`);
    }
    if (reasons.length) incidents.push({ task, reasons, failed });
  }
  return incidents.sort((a, b) => Number(b.failed) - Number(a.failed) || b.task.updatedAt - a.task.updatedAt);
}

export function completionTime(task: Task) {
  return task.turnOutcome === "done" && task.status !== "working" && task.status !== "needs-you"
    && task.status !== "failed" ? task.turn?.endedAt ?? 0 : 0;
}

export type Sample = { at: number; ms: number; status?: number; error?: string };
export type Transition = { at: number; name: string; state: string };
export type Diagnostics = { samples: Sample[]; events: Transition[]; states: Map<string, string> };
export function newDiagnostics(): Diagnostics {
  return { samples: [], events: [], states: new Map() };
}

// Save only timings and state changes for this page. No message bodies or addresses.
export function recordSample(previous: Diagnostics, sample: Sample, data?: Snapshot): Diagnostics {
  const events: Transition[] = [];
  const states = data ? new Map<string, string>() : new Map(previous.states);
  function observe(id: string, name: string, state: string) {
    const old = previous.states.get(id);
    if (state !== old && (old || state !== "在线")) events.push({ at: sample.at, name, state });
    states.set(id, state);
  }
  observe("board", "看板接口", sample.error ? "读取失败" : "在线");
  if (data?.syncStatus || data?.syncIssue) observe("sync", "远程同步", data.syncIssue ? "同步异常" :
    data.syncStatus === "offline" ? "离线" : data.syncStatus === "reconnecting" ? "重连中" :
      data.syncStatus === "connecting" ? "连接中" : "在线");
  for (const device of data?.devices ?? []) observe("device/" + device.id, device.name, deviceState(device));
  return { samples: [...previous.samples.slice(-29), sample], states, events: [...events, ...previous.events].slice(0, 20) };
}

const receiptLabels: Record<SessionMessage["state"], string> = {
  sending: "正在发送", queued: "看板已排队", steered: "已引导本轮", processing: "等待原会话确认", completed: "本轮已完成",
  interrupted: "本轮已中止", rejected: "发送失败", unconfirmed: "送达待确认", deleted: "已删除",
};
export function receiptLabel(receipt: SessionMessage) {
  if (receipt.state === "queued" && receipt.queueId) return "原客户端已排队";
  if (receipt.state === "processing" && (receipt.deliveryConfirmed || receipt.conversationMessageId)) return "原客户端已收到";
  return receiptLabels[receipt.state];
}
