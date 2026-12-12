import type { Delegation, DelegationStatus, PendingApproval, Task } from "../types";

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
  { id: "active", label: "进行中", match: status => OPEN_DELEGATION.has(status) },
  { id: "review", label: "待验收", match: status => status === "delivered" },
  { id: "done", label: "已结束", match: status => status === "verified" || status === "cancelled" },
  { id: "all", label: "全部", match: () => true },
];

/** The hub qualifies IDs, while the paired desktop keeps local IDs unqualified. */
export function qualifiedId(task: Pick<Task, "deviceId" | "id">) {
  const prefix = (task.deviceId ?? "local") + "|";
  return task.id.startsWith(prefix) ? task.id : prefix + task.id;
}

export function messageOf(item: Delegation) {
  return item.message ?? [`【协作任务】${item.title}`, item.instruction,
    item.acceptanceCriteria && "验收标准\n" + item.acceptanceCriteria,
    item.reviewNote && "修改意见\n" + item.reviewNote, "完成后请概括结果和验证情况。"].filter(Boolean).join("\n\n");
}

/** 与会话窗口同一规则：这些客户端支持从看板直接发送指令。 */
export function canMessage(task: Pick<Task, "tool" | "surface" | "deviceOnline">) {
  if (task.deviceOnline === false) return false;
  return (task.tool === "gemini" && task.surface === "Antigravity CLI") || (task.tool === "codex" && ["CLI", "桌面端"].includes(task.surface));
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
