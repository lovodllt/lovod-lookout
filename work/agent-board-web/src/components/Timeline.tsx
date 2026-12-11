import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Copy, Check, Search, X, CircleAlert } from "lucide-react";
import type { Step, StepKind } from "../types";
import { clock, dayLabel, duration, basename } from "../format";
import { KindIcon, KIND_LABEL, StateIcon } from "./ui";
import { cleanDetail, groupRepeats, meaningfulDuration, type StepGroup } from "../logic/timeline";
import { ChatText } from "./ChatText";

type Filter = "all" | "action" | "command" | "edit" | "talk";
const FILTERS: { id: Filter; label: string; kinds?: StepKind[] }[] = [
  { id: "all", label: "全部" },
  { id: "action", label: "实际动作", kinds: ["command", "edit", "read", "search", "tool", "agent", "approval", "error"] },
  { id: "command", label: "命令", kinds: ["command"] },
  { id: "edit", label: "文件", kinds: ["edit", "read"] },
  { id: "talk", label: "对话与计划", kinds: ["user", "message", "plan"] },
];

function CopyBtn({ text }: { text: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      className="icon-btn"
      title="复制"
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard?.writeText(text).then(() => { setOk(true); setTimeout(() => setOk(false), 1200); });
      }}
    >
      {ok ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

function hasBody(s: Step) {
  return !!(s.command || s.output || s.text || (s.paths && s.paths.length) || s.cwd);
}

const isDialogue = (step: Step) => step.kind === "user" || step.kind === "message";
const imageLine = /^(?:!\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)\s*|<img\b[^>]*>\s*)+$/i;

function dialogueText(step: Step) {
  const text = (step.text ?? step.title).trim();
  return text.split(/\r?\n/).some(line => line.trim() && !imageLine.test(line.trim())) ? text : "";
}

function StepRow({ step, now, defaultOpen }: { step: Step; now: number; defaultOpen: boolean }) {
  const dialogue = isDialogue(step);
  const [open, setOpen] = useState(defaultOpen && !dialogue);
  const [overflow, setOverflow] = useState(false);
  const preview = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  const text = dialogue ? (step.text ?? step.title).trim() : "";
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(line => line && !imageLine.test(line)
    && !/^(?:`{3,}\w*|~{3,}\w*|\$\$)$/.test(line)) ?? text;
  const multiline = text !== firstLine;
  const expandable = dialogue ? multiline || overflow : hasBody(step);
  const detail = cleanDetail(step.detail);
  const dur = !meaningfulDuration(step) ? "" : step.state === "running" ? duration(now - step.at) : duration(step.durationMs);

  useLayoutEffect(() => {
    const target = preview.current;
    if (!target || multiline) return;
    const check = () => setOverflow(target.getBoundingClientRect().height > target.parentElement!.clientHeight + 1);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(target);
    return () => observer.disconnect();
  }, [firstLine, multiline, open]);

  return (
    <li className={`step k-${step.kind} s-${step.state}${open ? " open" : ""}`}>
      <div
        className={`step-head${expandable ? " clickable" : ""}`}
        role={expandable ? "button" : undefined}
        tabIndex={expandable ? 0 : undefined}
        aria-expanded={expandable ? open : undefined}
        aria-controls={open && expandable ? bodyId : undefined}
        onClick={expandable ? () => setOpen(value => !value) : undefined}
        onKeyDown={expandable ? event => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          setOpen(value => !value);
        } : undefined}
      >
        <span className="step-time">{clock(step.at)}</span>
        <span className={`step-icon ki-${step.kind}`} title={KIND_LABEL[step.kind]}><KindIcon kind={step.kind} size={13} /></span>
        <div className="step-main">
          {dialogue && !open ? <div className="step-message-preview" role="group" aria-label={firstLine}>
              <div ref={preview} inert><ChatText text={firstLine} preserveLines textOnly /></div>
            </div> : <span className="step-title">
              {dialogue ? KIND_LABEL[step.kind] : step.title}
              {step.count && step.count > 1 ? <span className="step-count">×{step.count}</span> : null}
            </span>}
          {detail && <span className={`step-detail${step.state === "failed" ? " c-failed" : ""}`}>{detail}</span>}
        </div>
        <span className="step-right">
          {step.diff && <span className="diffstat"><b>+{step.diff.added}</b><i>−{step.diff.removed}</i></span>}
          {step.exitCode != null && step.exitCode !== 0 && <span className="exit-bad">exit {step.exitCode}</span>}
          {dur && <span className="step-dur">{dur}</span>}
          <StateIcon state={step.state} size={13} />
          {expandable && <ChevronRight size={13} className="chev" aria-hidden="true" />}
        </span>
      </div>
      {open && expandable && (
        <div id={bodyId} className="step-body">
          {step.command && (
            <div className="code-block">
              <div className="code-head"><span>$ 命令{step.cwd ? ` · ${step.cwd}` : ""}</span><CopyBtn text={step.command} /></div>
              <pre className="code cmd">{step.command}</pre>
            </div>
          )}
          {step.output && (
            <details className="code-block step-output">
              <summary className="code-head"><ChevronRight size={13} aria-hidden="true" />命令输出（末尾）</summary>
              <div className="step-output-body">
                <div className="step-output-copy"><CopyBtn text={step.output} /></div>
                <pre className={`code out${step.state === "failed" ? " bad" : ""}`}>{step.output}</pre>
              </div>
            </details>
          )}
          {dialogue ? <div className="step-text step-message-body"><ChatText text={text} preserveLines textOnly /></div>
            : step.text && <div className="step-text">{step.text}</div>}
          {step.paths && step.paths.length > 0 && (
            <div className="path-list">
              {step.paths.map((p) => <span key={p} className="path-chip" title={p}>{basename(p)}<em>{p}</em></span>)}
            </div>
          )}
          {!step.command && step.cwd && <div className="muted small">目录：{step.cwd}</div>}
        </div>
      )}
    </li>
  );
}

function StepRun({ run, now }: { run: StepGroup; now: number }) {
  const first = run.steps[0];
  if (run.steps.length === 1) return <StepRow step={first} now={now} defaultOpen={first.state === "failed" || first.state === "running"} />;
  return <li className="step-run">
    <details>
      <summary><span className="step-time">{clock(first.at)}</span><KindIcon kind={first.kind} />
        <span className="step-title">{first.title}</span><b>×{run.steps.length}</b><ChevronRight size={14} /></summary>
      <ol className="steps">{run.steps.map(step => <StepRow key={step.id} step={step} now={now} defaultOpen={false} />)}</ol>
    </details>
  </li>;
}

export function TimelineView({ steps, now, truncated, limitedByLength, loading, error, retry }: {
  error?: string; retry?: () => void;
  steps: Step[]; now: number; truncated: boolean; limitedByLength: boolean; loading: boolean;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [showWait, setShowWait] = useState(false);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const failed = steps.filter(step => step.state === "failed").length;

  const visible = useMemo(() => {
    const f = FILTERS.find((x) => x.id === filter)!;
    const needle = query?.trim().toLowerCase();
    return steps.filter((s) => (!failuresOnly || s.state === "failed")
      && (showWait || s.kind !== "wait" || s.state === "running" || s.state === "failed")
      && (!needle || [s.title, s.command, s.detail, s.output, s.text, s.cwd, ...s.paths ?? []].some(value => value?.toLowerCase().includes(needle)))
      && (!f.kinds || f.kinds.includes(s.kind)) && (!isDialogue(s) || dialogueText(s)));
  }, [steps, filter, showWait, failuresOnly, query]);

  const waitCount = steps.filter((s) => s.kind === "wait").reduce((a, s) => a + (s.count ?? 1), 0);

  // 按回合分组（保持倒序）
  const today = new Date(now).toDateString();
  const groups = useMemo(() => {
    const out: { key: string; label: string; steps: Step[] }[] = [];
    for (const s of visible) {
      const key = s.turnId ?? dayLabel(s.at, now);
      const last = out[out.length - 1];
      if (last && last.key === key) last.steps.push(s);
      else out.push({ key, label: dayLabel(s.at, now), steps: [s] });
    }
    return out.map(group => ({ ...group, runs: groupRepeats(group.steps) }));
  }, [visible, today]);

  return (
    <section className="timeline">
      <div className="tl-toolbar">
        <div className="tl-title">
          <h3>执行记录</h3><span className="muted">{visible.length} 条</span>
          {(failed > 0 || failuresOnly) && <button className="fail-filter" aria-pressed={failuresOnly}
            onClick={() => { setFailuresOnly(!failuresOnly); setFilter("all"); }}><CircleAlert size={13} />失败 {failed}</button>}
          <button type="button" className="icon-btn tl-search" aria-label="搜索执行记录" aria-pressed={query !== null}
            onClick={() => setQuery(query === null ? "" : null)}><Search size={15} /></button>
          <label className="toggle">
            <input type="checkbox" checked={showWait} onChange={(e) => setShowWait(e.target.checked)} />
            显示等待{waitCount ? `（${waitCount}）` : ""}
          </label>
        </div>
        <div className="seg">
          {FILTERS.map((f) => (
            <button key={f.id} className={filter === f.id ? "on" : ""} onClick={() => { setFilter(f.id); setFailuresOnly(false); }}>{f.label}</button>
          ))}
        </div>
        {query !== null && <div className="search timeline-search">
          <Search size={14} /><input autoFocus aria-label="搜索执行内容" placeholder="查找命令、路径、输出或对话"
            value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setQuery(null); }} />
          <button className="icon-btn" aria-label="关闭记录搜索" onClick={() => setQuery(null)}><X size={14} /></button>
        </div>}
      </div>
      {error && <div role="status" className="board-warning">{retry ? `执行记录刷新失败${steps.length ? "，保留上次结果" : ""}` : error}
        {retry && <button onClick={retry}>重试</button>}</div>}
      {loading && !steps.length ? (
        <div className="skeleton-list">{Array.from({ length: 6 }, (_, i) => <div key={i} className="skeleton" />)}</div>
      ) : !visible.length ? (
        error ? null : <div className="empty small">{query || failuresOnly || filter !== "all" ? "没有符合筛选条件的记录" : "没有可显示的记录"}</div>
      ) : (
        groups.map((g, gi) => (
          <div key={g.key + gi} className="tl-group">
            <div className="tl-group-head">
              <span>{g.label}</span>
              <span className="muted">{clock(g.steps[g.steps.length - 1].at)} – {clock(g.steps[0].at)}</span>
              <span className="muted">{g.steps.length} 条</span>
            </div>
            <ol className="steps">
              {g.runs.map(run => <StepRun key={run.key} run={run} now={now} />)}
            </ol>
          </div>
        ))
      )}
      {truncated && <div className="muted small center">{limitedByLength ? "已达到执行记录长度上限" : "仅显示最近可读取的记录"}</div>}
    </section>
  );
}
