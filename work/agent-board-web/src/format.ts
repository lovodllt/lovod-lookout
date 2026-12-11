import type { TaskStatus, ToolId } from "./types";

export const STATUS_LABEL: Record<TaskStatus, string> = {
  "needs-you": "等你处理",
  working: "工作中",
  failed: "失败",
  idle: "空闲",
  unknown: "历史记录",
  finished: "已关闭",
};

export const STATUS_ORDER: TaskStatus[] = ["needs-you", "working", "failed", "idle", "unknown", "finished"];

export const TOOL_META: Record<ToolId, { name: string; mark: string }> = {
  codex: { name: "GPT", mark: "GPT" },
  claude: { name: "Claude", mark: "Cl" },
  gemini: { name: "Gemini", mark: "Ge" },
  dsh: { name: "DSH", mark: "DS" },
};

export const DEPTH_LABEL = {
  full: "完整执行细节",
  partial: "部分执行细节",
  "session-only": "仅会话状态",
} as const;

export function ago(ts: number | undefined, now: number): string {
  if (!ts) return "—";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return "刚刚";
  if (s < 60) return `${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

export function duration(ms: number | undefined): string {
  if (ms == null || !isFinite(ms)) return "";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 10_000) {
    const tenths = Math.round(ms / 100) / 10;
    if (tenths < 10) return `${tenths.toFixed(1)}s`;
  }
  // 先对总秒数取整再拆分，避免出现“7分60秒”。
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const rs = total % 60;
  if (m < 60) return rs ? `${m}分${rs}秒` : `${m}分`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}时${m % 60}分` : `${h}时`;
}

export function clock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function dayLabel(ts: number, now: number): string {
  const d = new Date(ts);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return "今天";
  const y = new Date(now - 86400000);
  if (d.toDateString() === y.toDateString()) return "昨天";
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function compactNumber(n: number | undefined): string {
  if (n == null) return "—";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(n);
}

export function basename(p: string): string {
  const parts = p.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export function dirname(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i > 0 ? p.slice(0, i) : "";
}
