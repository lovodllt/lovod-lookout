import { Layers, Plug, ChevronRight, Settings2, MessageSquarePlus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SubscriptionQuota, TaskStatus, Tool, ToolId } from "../types";
import { STATUS_ORDER, STATUS_LABEL, TOOL_META } from "../format";
import { StatusDot, ToolMark } from "./ui";

type Props = {
  tools: (Tool & { unreadFailureCount: number })[];
  quotas?: Partial<Record<ToolId, SubscriptionQuota>>;
  selected?: ToolId | "all";
  children?: ReactNode;
  onSelect: (t: ToolId | "all") => void;
  onNewSession?: (tool: ToolId) => void;
  onSettings?: () => void;
  onSessionSettings: () => void;
  apiEnabled: boolean;
};

const quotaWindows = [
  { key: "weekly", label: "周额度剩余" },
  { key: "fiveHour", label: "5 小时额度剩余" },
] as const;
const quotaPercent = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const quotaReadTime = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function quotaWindowsOf(quota?: SubscriptionQuota) {
  return quotaWindows.flatMap(({ key, label }) => {
    const remaining = quota?.[key]?.remainingPct;
    return typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0 && remaining <= 100
      ? [{ key, label, remaining }]
      : [];
  });
}

function total(c: Record<TaskStatus, number>) {
  return STATUS_ORDER.reduce((a, s) => a + (c[s] ?? 0), 0);
}

function StackBar({ counts }: { counts: Record<TaskStatus, number> }) {
  const sum = total(counts) || 1;
  return (
    <div className="stackbar" aria-hidden>
      {STATUS_ORDER.map((s) => counts[s] ? <span key={s} className={`bg-${s}`} style={{ width: `${(counts[s] / sum) * 100}%` }} /> : null)}
    </div>
  );
}

export function Sidebar({ children, tools, quotas, selected, onSelect, onNewSession, onSettings, onSessionSettings, apiEnabled }: Props) {
  const [menu, setMenu] = useState<{ tool: ToolId; x: number; y: number; opener: HTMLButtonElement }>();
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(".tool-session-menu")) setMenu(undefined);
    };
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setMenu(undefined); menu.opener.focus(); }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", close);
    };
  }, [menu]);
  const all = tools.reduce((acc, t) => {
    for (const s of STATUS_ORDER) acc[s] = (acc[s] ?? 0) + (t.counts[s] ?? 0);
    return acc;
  }, {} as Record<TaskStatus, number>);

  return (
    <aside className="sidebar" aria-label="AI 工具">
      {children}
      <div className="side-title">AI 工具</div>
      <button className={`tool-item${selected === "all" ? " active" : ""}`} aria-label="全部工具" aria-pressed={selected === "all"} onClick={() => onSelect("all")}>
        <span className="toolmark tm-all"><Layers size={14} /></span>
        <span className="tool-body">
          <span className="tool-name">全部</span>
          <span className="tool-sub">{tools.length} 个工具</span>
        </span>
        <span className="tool-count">{total(all)}</span>
      </button>
      {tools.map((t) => {
        const name = TOOL_META[t.id]?.name ?? t.name;
        const attention = (t.counts["needs-you"] ?? 0) + t.unreadFailureCount;
        const quota = quotas?.[t.id];
        const windows = quotaWindowsOf(quota);
        const sameRemaining = windows.length === 2 && windows[0].remaining === windows[1].remaining;
        const quotaSummary = windows.map(({ label, remaining }) => `${label} ${quotaPercent.format(remaining)}%`).join(" · ");
        const quotaTitle = quotaSummary && quota && Date.now() - quota.updatedAt > 20 * 60_000
          ? `${quotaSummary} · 上次读取 ${quotaReadTime.format(quota.updatedAt)}`
          : quotaSummary;
        return (
          <button key={t.id} className={`tool-item${selected === t.id ? " active" : ""}`} aria-label={name}
            aria-pressed={selected === t.id} title={quotaTitle || name}
            aria-description={quotaTitle || undefined} onClick={() => { setMenu(undefined); onSelect(t.id); }}
            onContextMenu={onNewSession && (event => {
              event.preventDefault();
              const box = event.currentTarget.getBoundingClientRect();
              setMenu({ tool: t.id, x: Math.min(event.clientX || box.right, window.innerWidth - 180),
                y: Math.min(event.clientY || box.top, window.innerHeight - 48), opener: event.currentTarget });
            })}>
            <span className="tool-quota-mark">
              <ToolMark tool={t.id} />
              <svg viewBox="0 0 28 28" className="tool-quota-rings" aria-hidden="true" focusable="false">
                <circle cx="14" cy="14" r="12.75" className="tool-quota-track" />
                {windows.sort((left, right) => right.remaining - left.remaining).map(({ key, remaining }, index) =>
                  remaining > 0 && <path key={key} pathLength="100"
                    d="M 14 1.25 A 12.75 12.75 0 1 1 14 26.75 A 12.75 12.75 0 1 1 14 1.25"
                    className={`tool-quota-ring quota-${key}${sameRemaining && index === 1 ? " quota-ring-inner" : ""}`}
                    strokeDasharray={remaining === 100 ? undefined : `0 ${100 - remaining} ${remaining} 0`} />)}
              </svg>
            </span>
            <span className="tool-body">
              <span className="tool-name">
                {name}
                {attention > 0 && <span className="badge-attn" title="需要关注">{attention}</span>}
              </span>
              <span className="tool-sub" title={t.surfaces.join(" · ")}>{t.surfaces.join(" · ") || "未识别端"}</span>
              <StackBar counts={t.counts} />
            </span>
            <span className="tool-count">{total(t.counts)}</span>
          </button>
        );
      })}

      {onSettings && <button type="button" className="tool-item api-entry" title="API 接入" aria-label="API 接入" aria-haspopup="dialog" onClick={onSettings}>
        <span className="toolmark tm-all"><Plug size={15} /></span>
        <span className="tool-body">
          <span className="tool-name">API 接入</span>
          <span className="tool-sub">{apiEnabled ? "AI 总结已启用" : "规则总结"}</span>
        </span>
        <ChevronRight size={13} className="api-chevron" aria-hidden="true" />
      </button>}
      <button type="button" className="tool-item api-entry session-settings-entry" aria-label="设置" aria-haspopup="dialog" onClick={onSessionSettings}>
        <span className="toolmark tm-all"><Settings2 size={15} /></span>
        <span className="tool-body"><span className="tool-name">设置</span></span>
        <ChevronRight size={13} className="api-chevron" aria-hidden="true" />
      </button>
      <div className="legend">
        {STATUS_ORDER.map((s) => (
          <span key={s}><StatusDot status={s} pulse={false} />{STATUS_LABEL[s]}</span>
        ))}
      </div>
      {menu && onNewSession && createPortal(
        <div className="task-context-menu tool-session-menu" role="menu" aria-label={`${TOOL_META[menu.tool].name} 操作`}
          style={{ left: Math.max(4, menu.x), top: Math.max(4, menu.y) }}>
          <button type="button" role="menuitem" autoFocus onClick={() => { setMenu(undefined); onNewSession(menu.tool); }}>
            <MessageSquarePlus size={15} aria-hidden="true" />新建会话
          </button>
        </div>, document.body)}
    </aside>
  );
}
