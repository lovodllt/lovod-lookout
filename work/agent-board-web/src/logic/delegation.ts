import type { ConversationEntry, Delegation, DelegationStatus, PendingApproval, Task } from "../types";

export const DELEGATION_LABEL: Record<DelegationStatus, string> = {
  pending: "待发送",
  accepted: "待确认",
  working: "执行中",
  delivered: "待验收",
  verified: "已验收",
  rejected: "已打回",
  cancelled: "已取消",
};

export const OPEN_DELEGATION: ReadonlySet<DelegationStatus> = new Set(["pending", "accepted", "working", "rejected"]);

export type DelegationFilter = "active" | "review" | "done" | "all";
export const DELEGATION_FILTERS: { id: DelegationFilter; label: string; match: (status: DelegationStatus) => boolean }[] = [
  { id: "all", label: "全部", match: () => true },
  { id: "active", label: "进行中", match: status => OPEN_DELEGATION.has(status) },
  { id: "review", label: "待验收", match: status => status === "delivered" },
  { id: "done", label: "已结束", match: status => status === "verified" || status === "cancelled" },
];

/** The hub qualifies IDs, while the paired desktop keeps local IDs unqualified. */
export function qualifiedId(task: Pick<Task, "deviceId" | "id">) {
  const prefix = (task.deviceId ?? "local") + "|";
  return task.id.startsWith(prefix) ? task.id : prefix + task.id;
}

export function messageOf(item: Pick<Delegation, "message" | "title" | "instruction" | "acceptanceCriteria" | "reviewNote">) {
  const title = item.instruction.split("\n", 1)[0] === item.title ? "【协作任务】" : `【协作任务】${item.title}`;
  return item.message ?? [title, item.instruction,
    item.acceptanceCriteria && "验收标准\n" + item.acceptanceCriteria,
    item.reviewNote && "修改意见\n" + item.reviewNote, "请简报结论、验证证据和未解决的问题。"].filter(Boolean).join("\n\n");
}

export function sessionSearch(query: string) {
  return [...new Set(query.toLowerCase().trim().split(/\s+/).filter(Boolean))];
}

export function sessionCode(task: Pick<Task, "sessionId" | "id">) {
  return "#" + (task.sessionId || task.id).split("|").at(-1)!.slice(-7);
}

/** Match across columns. Keep a snippet of the field that made a result relevant. */
export function sessionMatch(words: string[], labels: string[], snippets: (string | undefined)[]) {
  const fallback = snippets.find(s => s?.trim()) || "";
  if (!words.length) return fallback;
  const heading = labels.join(" ").toLowerCase();
  const missing = words.filter(w => !heading.includes(w));
  let hit: string | undefined;
  for (const line of snippets) {
    if (!missing.length) break;
    if (!line) continue;
    const text = line.toLowerCase();
    for (let i = missing.length - 1; i >= 0; i--) {
      const pos = text.indexOf(missing[i]);
      if (pos < 0) continue;
      hit ??= pos > 26 ? "…" + line.slice(pos - 18) : line;
      missing.splice(i, 1);
    }
  }
  return missing.length ? undefined : hit ?? fallback;
}

export function targetState(task: Task, demo = false, preview?: { reason?: string; error?: boolean }) {
  if (task.deviceReconnecting) return "重连中";
  if (task.deviceOnline === false) return "离线";
  if (task.deviceDataStale) return "数据滞后";
  if (!demo && (preview?.reason || preview?.error || !canMessage(task) || task.status === "unknown")) return "仅手动";
  return task.status === "working" || task.status === "needs-you" ? "需排队" : "可直发";
}

export function memberInstruction(goal: string, focus: string, entries: ConversationEntry[], prompt = "") {
  const assignment = focus.trim();
  const text = [goal.trim(), assignment && "你的分工\n" + assignment, prompt.trim() && "补充提示\n" + prompt.trim()].filter(Boolean).join("\n\n");
  return quotedInstruction(text, entries);
}

export function distinctAssignments(focus: string[]) {
  if (focus.length < 2) return true;
  const keys = focus.map(s => s.trim().replace(/\s+/g, " ").toLowerCase());
  return keys.every(Boolean) && new Set(keys).size === keys.length;
}

export function quotedInstruction(text: string, entries: ConversationEntry[]) {
  return [text.trim(), ...entries.map(entry =>
    (entry.role === "user" ? "引用我的消息" : "引用来源会话的 AI 回复") + "\n" +
      entry.text.trim().split("\n").map(line => "> " + line).join("\n"))].join("\n\n");
}

/** Always match the device-qualified source, even on the original desktop. */
export function outgoingHandoffs(items: Delegation[], task: Task) {
  const source = qualifiedId(task);
  const rank = (row: Delegation) => row.status === "delivered" ? 0 : row.status === "verified" ? 2 : 1;
  return items.filter(item => item.fromTaskId === source && item.status !== "cancelled")
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
}

export function appendHandoffResult(draft: string, item: Delegation) {
  if (!item.deliverable || !["delivered", "verified"].includes(item.status)) return draft;
  const header = [item.title, item.toTitle, item.toDevice].filter(Boolean).join(" · ");
  const block = "【协作结果】" + header + "\n" + item.deliverable.split("\n").map(line => "> " + line).join("\n");
  if (draft.includes(block)) return draft;
  return draft ? draft + "\n\n" + block : block;
}

export function leaderDraft(draft: string, items: Delegation[]) {
  const next = items.reduce(appendHandoffResult, draft);
  const prompt = "请汇总以上成员的结果，列出一致结论、分歧和仍需验证的事项。";
  return next === draft || draft.includes(prompt) ? next : next + "\n\n" + prompt;
}

export function localCodex(task: Pick<Task, "tool" | "surface">) {
  return task.tool === "codex" && ["CLI", "桌面端", "IDE 扩展", "Codex 客户端"].includes(task.surface);
}

export function capabilityReason(task: Task, reason?: string) {
  return task.tool === "codex" && task.surface === "IDE 扩展" && reason === "当前会话仅支持查看。"
    ? "会话所在电脑的采集器仅开放了查看权限，请更新该电脑的 LOVOD-Lookout。" : reason;
}

/** 与会话窗口同一规则：这些客户端支持从看板直接发送指令。 */
export function canMessage(task: Pick<Task, "tool" | "surface" | "deviceOnline">) {
  if (task.deviceOnline === false) return false;
  return (task.tool === "gemini" && task.surface === "Antigravity CLI") || localCodex(task);
}

/** 尽量从任务里还原一条待审批请求：优先使用后端提供的 approval 字段。 */
export function approvalOf(task: Task): PendingApproval | undefined {
  if (task.status !== "needs-you") return;
  if (task.approval) return task.approval;
  if (task.waiting?.reason !== "permission") return undefined;
  const text = task.waiting.text?.trim() || task.headline?.trim() || "";
  const looksLikeCommand = !!task.waiting.text && /^[\w./~-]+(\s|$)/.test(text) && !/[\u4e00-\u9fff]/.test(text.slice(0, 12));
  return {
    id: `${task.id}:${task.statusSince ?? task.updatedAt}`,
    kind: looksLikeCommand ? "command" : "other",
    summary: looksLikeCommand ? "请求执行命令" : text || "请求权限",
    command: looksLikeCommand ? text : undefined,
    cwd: task.cwd,
    risk: /\b(rm\s+-rf|sudo|chmod|chown|mkfs|dd\s+if=|git\s+push\s+(-f|--force)|curl[^|]*\|\s*(ba)?sh)\b/.test(text) ? "high" : looksLikeCommand ? "medium" : undefined,
    requestedAt: task.statusSince ?? task.updatedAt,
  };
}
