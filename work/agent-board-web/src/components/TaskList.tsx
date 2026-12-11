import { Archive, ArchiveRestore, ChevronDown, ChevronRight, Copy, Ellipsis, PencilLine, Pin, PinOff, Tags, FileDiff, GitFork, Sparkles, Terminal } from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { Task, ToolId } from "../types";
import type { TaskBranch } from "../taskTree";
import { ago, duration, TOOL_META } from "../format";
import { StatusDot, ToolMark, TagChip } from "./ui";

export type SessionAction = "pin" | "archive" | "rename" | "tags";

type Props = {
  onAction?: (task: Task, action: SessionAction) => void;
  groups: [ToolId, TaskBranch[]][];
  grouped: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  now: number;
  collapsed: ReadonlySet<string>;
  onToggleBranch: (id: string) => void;
};

function PlanMini({ task }: { task: Task }) {
  if (!task.plan?.length) return null;
  const done = task.plan.filter((p) => p.status === "done").length;
  const active = task.plan.some((p) => p.status === "active") ? 1 : 0;
  return (
    <span className="planmini" title={`计划 ${done}/${task.plan.length}`}>
      {task.plan.map((p, i) => <i key={i} className={`pm-${p.status}`} />)}
      <b>{Math.min(done + active, task.plan.length)}/{task.plan.length}</b>
    </span>
  );
}

function Row({ task, selected, onSelect, onMenu, now }: {
  task: Task; selected: boolean; onSelect: () => void; onMenu: (event: MouseEvent<HTMLButtonElement>, task: Task) => void; now: number;
}) {
  const running = task.status === "working" && task.turn && !task.turn.endedAt;
  return (
    <button
      type="button"
      className={`task-row st-${task.status}`}
      onClick={onSelect}
      onContextMenu={event => onMenu(event, task)}
      aria-current={selected}
    >
      <div className="tr-top">
        <StatusDot status={task.status} />
        {task.meta?.pinned && <Pin size={12} className="pin-mark" aria-label="已置顶" />}
        <span className="tr-title" title={task.title}>{task.meta?.alias || task.title}</span>
        <span className="tr-time" title={new Date(task.updatedAt).toLocaleString()}>{ago(task.updatedAt, now)}</span>
      </div>
      <div className={`tr-headline${task.status === "needs-you" ? " attn" : ""}`}>
        {task.headlineSource === "llm" && <Sparkles size={11} className="llm-mark" aria-label="AI 总结" />}
        {task.headline}
      </div>
      {!!task.meta?.tags?.length && <div className="tr-tags">{task.meta.tags.map(tag => <TagChip key={tag} tag={tag} />)}</div>}
      <div className="tr-meta">
        <span className="chip-soft">{task.surface}</span>
        {task.deviceName && <span className={`task-device${task.deviceOnline === false ? " off" : ""}`} title={task.deviceName}>
          {task.deviceName}{task.deviceReconnecting ? " · 重连中" : task.deviceOnline === false ? " · 离线" : task.deviceDataStale ? " · 数据待刷新" : ""}
        </span>}
        {task.project && <span className="tr-proj" title={task.cwd}>{task.project}</span>}
        <PlanMini task={task} />
        <span className="tr-spacer" />
        {task.stats.commands > 0 && (
          <span className={`tr-stat${task.stats.commandsFailed ? " has-fail" : ""}`} title={`命令 ${task.stats.commands}，失败 ${task.stats.commandsFailed}`}>
            <Terminal size={11} />{task.stats.commands}{task.stats.commandsFailed ? <em>✕{task.stats.commandsFailed}</em> : null}
          </span>
        )}
        {task.stats.filesChanged > 0 && (
          <span className="tr-stat" title={`改动文件 ${task.stats.filesChanged}`}><FileDiff size={11} />{task.stats.filesChanged}</span>
        )}
        {running && <span className="tr-elapsed">{duration(now - task.turn!.startedAt)}</span>}
        {task.depth === "session-only" && <span className="tr-shallow" title="该工具暂未提供执行细节">浅</span>}
      </div>
    </button>
  );
}

export function TaskList({ groups, grouped, selectedId, onSelect, now, collapsed, onToggleBranch, onAction }: Props) {
  const [menu, setMenu] = useState<{ task: Task; value: string; left: number; top: number; opener: HTMLButtonElement }>();
  const [notice, setNotice] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const open = !!menu;
  useEffect(() => {
    if (selectedId) document.querySelector<HTMLElement>(".task-row[aria-current=true]")?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setMenu(undefined);
    };
    const close = () => setMenu(undefined);
    window.addEventListener("pointerdown", outside);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2100);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function showMenu(event: MouseEvent<HTMLButtonElement>, task: Task) {
    event.preventDefault();
    const raw = task.id.slice(task.id.indexOf("|") + 1);
    const suffix = raw.slice(raw.indexOf(":") + 1);
    const sessionId = task.sessionId || (raw.startsWith("gemini-cli:") ? suffix.split(".", 1)[0] : suffix);
    const bounds = event.currentTarget.getBoundingClientRect();
    setMenu({
      task, value: `${TOOL_META[task.tool].name}|${sessionId}`,
      left: Math.max(6, Math.min(event.clientX || bounds.left + 10, window.innerWidth - 174)),
      top: Math.max(6, Math.min(event.clientY || bounds.top + 8, window.innerHeight - (onAction ? 200 : 56))),
      opener: event.currentTarget,
    });
    setNotice("");
  }

  function runAction(action: SessionAction) {
    if (!menu) return;
    menu.opener.focus({ preventScroll: true });
    setMenu(undefined);
    onAction?.(menu.task, action);
  }

  async function copyId() {
    if (!menu) return;
    const { value, opener } = menu;
    try {
      await navigator.clipboard.writeText(value);
      setNotice("已复制会话 ID");
    } catch {
      const input = document.createElement("textarea");
      input.value = value;
      input.className = "clipboard-fallback";
      document.body.appendChild(input);
      input.select();
      try { setNotice(document.execCommand("copy") ? "已复制会话 ID" : value); }
      catch { setNotice(value); }
      finally { input.remove(); }
    }
    setMenu(undefined);
    opener.focus({ preventScroll: true });
  }

  function renderBranch({ task, children }: TaskBranch) {
    const selected = task.id === selectedId;
    const hasBranches = children.length > 0;
    const expanded = !collapsed.has(task.id);
    const branchId = `task-branch-${encodeURIComponent(task.id)}`;
    const toggleLabel = `${expanded ? "折叠" : "展开"}关联会话 · ${task.title}`;
    return (
      <li key={task.id}>
        <div className={`task-node-row${selected ? " selected" : ""}${hasBranches ? " has-branches" : ""}`}>
          <Row task={task} selected={selected} onSelect={() => onSelect(task.id)} onMenu={showMenu} now={now} />
          <button type="button" className="row-more icon-btn" aria-label={`会话操作 · ${task.meta?.alias || task.title}`}
            aria-haspopup="menu" aria-expanded={menu?.task.id === task.id}
            onClick={event => showMenu(event, task)}><Ellipsis size={16} /></button>
          {hasBranches && (
            <button type="button" className="task-branch-toggle" aria-expanded={expanded} aria-controls={branchId}
              aria-label={toggleLabel} title={toggleLabel} onClick={() => onToggleBranch(task.id)}>
              <GitFork size={13} aria-hidden="true" />
              <span>{children.length}</span>
              {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            </button>
          )}
        </div>
        {hasBranches && <ul className="task-children" id={branchId} hidden={!expanded}>{expanded && children.map(renderBranch)}</ul>}
      </li>
    );
  }

  return <>
    {!groups.length ? <div className="empty">没有符合条件的任务</div> :
    <div className="task-list">
      {groups.map(([tool, branches]) => (
        <section key={tool} className="group">
          {grouped && <header className="group-head">
            <ToolMark tool={tool} size={18} />
            <span>{TOOL_META[tool]?.name ?? tool}</span>
            <span className="group-count">{branches.reduce((sum, branch) => sum + branch.matchCount, 0)}</span>
          </header>}
          <ul className="task-roots">{branches.map(renderBranch)}</ul>
        </section>
      ))}
    </div>}
    {menu && createPortal(
      <div ref={menuRef} role="menu" aria-label="会话操作" className="task-context-menu" style={{ left: menu.left, top: menu.top }}
        onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            event.stopPropagation();
            const items = Array.from(event.currentTarget.querySelectorAll("button"));
            const current = items.indexOf(document.activeElement as HTMLButtonElement);
            items[(current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
            return;
          }
          if (event.key !== "Escape" && event.key !== "Tab") return;
          event.preventDefault();
          setMenu(undefined);
          menu.opener.focus({ preventScroll: true });
        }}>
        {onAction && <>
          <button type="button" role="menuitem" autoFocus onClick={() => runAction("pin")}>
            {menu.task.meta?.pinned ? <><PinOff size={15} />取消置顶</> : <><Pin size={15} />置顶会话</>}
          </button>
          <button type="button" role="menuitem" onClick={() => runAction("rename")}><PencilLine size={15} />重命名</button>
          <button type="button" role="menuitem" onClick={() => runAction("tags")}><Tags size={15} />编辑标签</button>
          <button type="button" role="menuitem" onClick={() => runAction("archive")}>
            {menu.task.meta?.archived ? <><ArchiveRestore size={15} />移出归档</> : <><Archive size={15} />归档会话</>}
          </button>
        </>}
        <button autoFocus={!onAction} type="button" role="menuitem" onClick={() => void copyId()}>
          <Copy size={15} />复制会话 ID
        </button>
      </div>, document.body)}
    {notice && createPortal(<div className="task-copy-notice" role="status">{notice}</div>, document.body)}
  </>;
}
