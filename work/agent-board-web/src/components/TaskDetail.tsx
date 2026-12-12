import {
  Workflow, Archive, ArchiveRestore, ArrowLeft, Bot, PencilLine, Pin, PinOff, Tags, ChevronRight, Coins, FileDiff, FolderOpen, GitFork, Info, Globe, Puzzle, ShieldAlert, Sparkles, Target, Terminal, Activity,
} from "lucide-react";
import type { Task, Timeline } from "../types";
import { ago, basename, compactNumber, DEPTH_LABEL, dirname, duration, TOOL_META } from "../format";
import type { SessionAction } from "./TaskList";
import { StateIcon, StatusPill, ToolMark, TagChip } from "./ui";
import { TimelineView } from "./Timeline";
import { SessionIntervention } from "./SessionIntervention";
import type { HandoffContext } from "./SessionHandoffs";
import type { DictationStatus } from "../dictation";
import type { Live } from "../api";
import type { UserMessageLimit } from "../sessionPreferences";

function NowCard({ task, turn, now }: { task: Task; turn?: Task["turn"]; now: number }) {
  const cur = task.current;
  return (
    <div className={`card now st-${task.status}`}>
      <div className="stage-field">
        <div className="card-label"><Target size={13} />当前任务{task.stage?.source === "llm" && <span className="llm-tag"><Sparkles size={10} />AI 总结</span>}</div>
        <div className="now-headline">{task.stage?.task ?? "暂无可确认的阶段任务"}</div>
      </div>
      <div className="stage-field stage-progress">
        <div className="card-label"><Activity size={13} />当前进度{task.stage?.at !== undefined && <span className="muted">{ago(task.stage.at, now)}更新</span>}</div>
        <div className="stage-value">{task.stage?.progress ?? "日志暂未给出具体进度"}</div>
      </div>

      {task.waiting && (
        <div className="waiting-box">
          <ShieldAlert size={15} />
          <div>
            <div className="wb-title">{task.waiting.reason === "permission" ? "需要你批准" : task.waiting.reason === "question" ? "需要你回答" : "需要你处理"}</div>
            {task.waiting.text && <pre className="wb-text">{task.waiting.text}</pre>}
            <div className="muted small">{task.tool === "codex" && task.waiting.reason === "question"
              ? "打开会话窗口查看回答方式。"
              : `请到 ${TOOL_META[task.tool].name} ${task.surface} 中处理`}</div>
          </div>
        </div>
      )}

      {cur && (
        <div className="current-step">
          <StateIcon state={cur.state} size={14} />
          <div className="cs-main">
            <div className="cs-title">{cur.title}</div>
            {cur.command && <code className="cs-cmd">{cur.command}</code>}
          </div>
          <span className="cs-dur">{cur.state === "running" ? duration(now - cur.at) : duration(cur.durationMs)}</span>
        </div>
      )}

      <div className="now-foot">
        {turn && (
          <span>
            {turn.index ? `第 ${turn.index} 轮 · ` : "本轮 · "}
            {turn.endedAt
              ? `用时 ${duration(turn.endedAt - turn.startedAt)}，${ago(turn.endedAt, now)}结束`
              : `已进行 ${duration(now - turn.startedAt)}`}
          </span>
        )}
        {task.statusBasis && <span className="basis" title={task.statusBasis}><Info size={11} />{task.statusBasis}</span>}
      </div>
    </div>
  );
}

function PlanCard({ task }: { task: Task }) {
  if (!task.plan?.length) return null;
  const done = task.plan.filter((p) => p.status === "done").length;
  return (
    <div className="card">
      <div className="card-label">计划 <span className="muted">{done}/{task.plan.length} 完成</span></div>
      <div className="plan-bar"><span style={{ width: `${(done / task.plan.length) * 100}%` }} /></div>
      <ol className="plan">
        {task.plan.map((p, i) => (
          <li key={i} className={`plan-${p.status}`}>
            <span className="plan-idx">{p.status === "done" ? "✓" : i + 1}</span>
            <span>{p.text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function StatsCard({ stats: s, tokens, fileCount }: { stats?: Task["stats"]; tokens?: Task["tokens"]; fileCount?: number }) {
  const items = [
    { icon: Terminal, label: "命令", value: s?.commands, sub: s?.commandsFailed ? `${s.commandsFailed} 失败` : undefined, bad: !!s?.commandsFailed },
    { icon: FileDiff, label: "文件", value: fileCount },
    { icon: Puzzle, label: "工具", value: s?.toolCalls },
    { icon: Globe, label: "检索", value: s?.searches },
    { icon: Bot, label: "子 Agent", value: s?.subagents },
  ];
  return (
    <div className="card">
      <div className="card-label">本轮统计</div>
      <div className="stats">
        {items.map((it) => (
          <div key={it.label} className={`stat${it.value ? "" : " zero"}`}>
            <it.icon size={13} />
            <b>{it.value ?? "—"}</b>
            <span>{it.label}</span>
            {it.sub && <em className={it.bad ? "c-failed" : ""}>{it.sub}</em>}
          </div>
        ))}
      </div>
      {tokens && (
        <div className="tokens">
          <Coins size={12} />
          <span>输入 {compactNumber(tokens.input)}</span>
          <span>输出 {compactNumber(tokens.output)}</span>
          {tokens.contextPct != null && (
            <span className="ctx" title="上下文占用">
              上下文 <span className="ctx-bar"><i style={{ width: `${Math.min(100, tokens.contextPct)}%` }} className={tokens.contextPct > 80 ? "hot" : ""} /></span>
              {Math.round(tokens.contextPct)}%
            </span>
          )}
        </div>
      )}
    </div>
  );
}

const OP_LABEL = { add: "新增", modify: "修改", delete: "删除", unknown: "改动" } as const;

function FilesCard({ files, total }: { files: Task["files"]; total: number }) {
  if (!files?.length) return null;
  return (
    <div className="card">
      <div className="card-label">本轮改过的文件 <span className="muted">{files.length < total ? `${files.length}/${total}` : total}</span></div>
      <ul className="files">
        {files.map((file) => {
          const directory = dirname(file.path);
          return (
            <li key={file.path} title={file.path}>
              <span className={`op op-${file.op}`}>{OP_LABEL[file.op]}</span>
              <div className="file-location">
                <span className="fname">{basename(file.path)}</span>
                {directory && <span className="fdir">{directory}</span>}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function TaskDetail({ onDelegate, handoffs, task, timeline, now, connected, readOnly, messageLimit, voiceInput, parentTask, relatedTasks, onSelectRelated, openChat, onTag, onAction }: {
  handoffs?: HandoffContext;
  onDelegate?: () => void; onTag: (tag: string) => void; onAction?: (task: Task, action: SessionAction) => void;
  task: Task; timeline: Live<Timeline>; now: number; connected: boolean; readOnly: boolean; messageLimit: UserMessageLimit;
  voiceInput?: DictationStatus;
  parentTask?: Task; relatedTasks: Task[]; onSelectRelated: (id: string) => void; openChat?: boolean;
}) {
  const title = task.meta?.alias || task.title;
  const selectedTimeline = timeline.data?.id === task.id ? timeline.data : undefined;
  const round = selectedTimeline?.roundStats;
  const details = selectedTimeline?.fileChanges;
  const taskTurn = task.turn?.startedAt;
  const timelineTurn = round?.turn?.startedAt;
  const newestRound = round && ((timelineTurn ?? 0) > (taskTurn ?? 0)
    || (timelineTurn === taskTurn && round.updatedAt >= task.updatedAt)) ? round : undefined;
  const currentFiles = details && (newestRound || (!round && (taskTurn === undefined || details.turnStartedAt === taskTurn))) ? details : undefined;
  const depth = newestRound?.depth ?? task.depth;
  const stats = newestRound?.stats ?? (task.depth === "session-only" ? undefined : task.stats);
  const tokens = newestRound ? newestRound.tokens : task.tokens;
  const files = newestRound ? currentFiles?.files : task.files ?? currentFiles?.files;
  const fileCount = !newestRound && task.files ? stats?.filesChanged : currentFiles?.total ?? stats?.filesChanged;
  return (
    <article className="detail">
      <header className="detail-head">
        <ToolMark tool={task.tool} size={34} />
        <div className="dh-main">
          <div className="dh-title">
            <h2 title={task.title}>{title}</h2>
            {(onDelegate || onAction) && <div className="detail-actions">
              {onDelegate && <button className="icon-btn" title="从此会话派单" aria-label="从此会话派单" onClick={onDelegate}><Workflow size={16} /></button>}
              {onAction && <>
              <button className="icon-btn" title={task.meta?.pinned ? "取消置顶" : "置顶会话"}
                aria-pressed={!!task.meta?.pinned} onClick={() => onAction(task, "pin")}>{task.meta?.pinned ? <PinOff size={15} /> : <Pin size={15} />}</button>
              <button className="icon-btn" title="重命名" onClick={() => onAction(task, "rename")}><PencilLine size={15} /></button>
              <button className="icon-btn" title="编辑标签" onClick={() => onAction(task, "tags")}><Tags size={15} /></button>
              <button className="icon-btn" title={task.meta?.archived ? "移出归档" : "归档会话"}
                aria-pressed={!!task.meta?.archived} onClick={() => onAction(task, "archive")}>{task.meta?.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}</button>
            </>}
            </div>}
          </div>
          <div className="dh-meta">
            <StatusPill status={task.status} />
            <span>{TOOL_META[task.tool].name} · {task.surface}</span>
            {task.deviceName && <span className={`task-device${task.deviceOnline === false ? " off" : ""}`}>{task.deviceName}{task.deviceReconnecting ? " · 重连中" : task.deviceOnline === false ? " · 离线" : task.deviceDataStale ? " · 数据待刷新" : ""}</span>}
            {task.cwd && <span className="dh-cwd" title={task.cwd}><FolderOpen size={12} />{task.cwd}</span>}
            {depth !== "full" && <span className={`depth depth-${depth}`} title="该任务能读到的数据深度">{DEPTH_LABEL[depth]}</span>}
            {task.meta?.tags?.map(tag => <TagChip tag={tag} key={tag} onClick={() => onTag(tag)} />)}
            <span className="muted">更新于 {ago(task.updatedAt, now)}</span>
          </div>
          {parentTask && <button type="button" className="parent-session-link" title={parentTask.title}
            onClick={() => onSelectRelated(parentTask.id)}>
            <ArrowLeft size={14} aria-hidden="true" />
            返回主会话<span className="parent-session-title">{parentTask.meta?.alias || parentTask.title}</span>
          </button>}
        </div>
      </header>

      <div className="detail-body">
        <div className="overview">
          <NowCard task={task} turn={newestRound?.turn ?? task.turn} now={now} />
          <SessionIntervention task={task} connected={connected} readOnly={readOnly} messageLimit={messageLimit}
            voiceInput={voiceInput} openInitially={openChat} handoffs={handoffs} onDelegate={onDelegate} />
          {relatedTasks.length > 0 && <details className="card related-sessions-card">
            <summary><GitFork size={14} />关联会话 <span>{relatedTasks.length}</span><ChevronRight size={14} className="related-sessions-disclosure" /></summary>
            <ul className="related-sessions">
              {relatedTasks.map(related => <li key={related.id}>
                <button type="button" onClick={() => onSelectRelated(related.id)}>
                  <StatusPill status={related.status} />
                  <span>{related.meta?.alias || related.title}</span>
                  <time dateTime={new Date(related.updatedAt).toISOString()}>{ago(related.updatedAt, now)}</time>
                  <ChevronRight size={14} />
                </button>
              </li>)}
            </ul>
          </details>}
          <PlanCard task={task} />
          <StatsCard stats={stats} tokens={tokens} fileCount={fileCount} />
          <FilesCard files={files} total={fileCount ?? 0} />
          {depth === "session-only" && !timeline.loading && !details && !selectedTimeline?.steps.length && (
            <div className="card hint">
              <Info size={13} /> 这个工具目前只能读到会话级状态，暂时拿不到命令、文件等执行细节。
            </div>
          )}
        </div>
        <TimelineView
          steps={selectedTimeline?.steps ?? []}
          truncated={selectedTimeline?.truncated ?? false}
          limitedByLength={selectedTimeline?.limitedByLength ?? false}
          loading={timeline.loading} error={task.deviceOnline === false ? "电脑离线，执行记录暂不可用" : timeline.error} retry={task.deviceOnline === false ? undefined : timeline.retry}
          now={now}
        />
      </div>
    </article>
  );
}
