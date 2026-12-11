import {
  AlertTriangle, Bot, CheckCircle2, CircleDashed, CircleDot, Clock, Eye, FilePen, FileSearch,
  Globe, HelpCircle, ListChecks, MessageSquare, Puzzle, ShieldAlert, Terminal, User, XCircle,
} from "lucide-react";
import type React from "react";
import type { StepKind, TaskStatus, ToolId } from "../types";
import { STATUS_LABEL } from "../format";
import { tagHue } from "../logic/meta";

const toolIcon: Record<ToolId, string> = { codex: "openai", claude: "claude", gemini: "gemini", dsh: "deepseek" };

export function StatusDot({ status, pulse = true }: { status: TaskStatus; pulse?: boolean }) {
  return <span className={`dot dot-${status}${pulse && (status === "working" || status === "needs-you") ? " pulse" : ""}`} aria-hidden />;
}

export function StatusPill({ status }: { status: TaskStatus }) {
  return (
    <span className={`pill pill-${status}`}>
      <StatusDot status={status} />
      {STATUS_LABEL[status]}
    </span>
  );
}

export function ToolMark({ tool, size = 28 }: { tool: ToolId; size?: number }) {
  return (
    <span className={`toolmark tm-${tool}`} style={{ width: size, height: size }} aria-hidden>
      <img width={Math.round(size * 0.76)} height={Math.round(size * 0.76)} src={`/tool-icons/${toolIcon[tool]}.svg`} alt="" />
    </span>
  );
}

const KIND_ICON: Record<StepKind, typeof Terminal> = {
  user: User, message: MessageSquare, plan: ListChecks, command: Terminal, edit: FilePen,
  read: FileSearch, search: Globe, tool: Puzzle, agent: Bot, approval: ShieldAlert,
  wait: Clock, turn: CircleDot, error: AlertTriangle,
};

export const KIND_LABEL: Record<StepKind, string> = {
  user: "你的请求", message: "AI 回复", plan: "计划", command: "命令", edit: "改文件", read: "读文件",
  search: "检索", tool: "工具", agent: "子 Agent", approval: "审批", wait: "等待", turn: "回合", error: "错误",
};

export function KindIcon({ kind, size = 14 }: { kind: StepKind; size?: number }) {
  const I = KIND_ICON[kind] ?? HelpCircle;
  return <I size={size} strokeWidth={2} />;
}

export function StateIcon({ state, size = 14 }: { state: "running" | "done" | "failed" | "pending"; size?: number }) {
  if (state === "running") return <span className="spinner" style={{ width: size, height: size }} aria-label="进行中" />;
  if (state === "failed") return <XCircle size={size} className="c-failed" aria-label="失败" />;
  if (state === "pending") return <CircleDashed size={size} className="c-needs" aria-label="待处理" />;
  return <CheckCircle2 size={size} className="c-done" aria-label="完成" />;
}

export function TagChip({ tag, onRemove, onClick, active }: { tag: string; onRemove?: () => void; onClick?: () => void; active?: boolean }) {
  const style = { "--tag-h": tagHue(tag) } as React.CSSProperties;
  const body = <><span className="tag-hash">#</span>{tag}</>;
  return (
    <span className={`tag-chip${active ? " on" : ""}`} style={style}>
      {onClick ? <button type="button" onClick={onClick} title={`筛选 #${tag}`}>{body}</button> : body}
      {onRemove && <button type="button" className="tag-x" aria-label={`移除标签 ${tag}`} onClick={onRemove}>×</button>}
    </span>
  );
}

export { Eye };
