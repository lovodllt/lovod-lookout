import type { Session } from '../agent-lookout/src/core/sessions/session.ts';
import type { Activity, Step, TaskStatus } from './types.ts';

const statusBasis: Record<TaskStatus, string> = {
  working: '采集器确认本轮仍在处理。日志静默时，当前动作可能暂时未知。',
  'needs-you': '会话状态或日志记录了尚未处理的请求。',
  idle: '当前没有确认在运行的回合。',
  finished: '采集器判定会话已关闭，仍保留历史记录。',
  failed: '最近一轮有明确的失败记录。',
  unknown: '能够读取历史记录，会话是否仍打开尚未确认。',
};

export function isTurnEnd(step: Step) {
  return step.kind === 'turn' && step.id.endsWith(':end');
}

export function resolveTaskStatus(session: Session, activity?: Activity) {
  const original = session.status;
  let status = original;
  // A transcript proves the state of a turn. A live session is a separate fact.
  const open = session.alive !== false && !session.stale
    && (original === 'working' || (original === 'idle' && session.alive === true));
  if (open && activity?.waiting && !activity.outcome) status = 'needs-you';
  const endedAt = activity?.turn?.endedAt ?? activity?.steps.find(isTurnEnd)?.at;
  const quietTurn = original === 'unknown' && session.alive !== false
    && endedAt !== undefined && (activity?.outcome === 'done' || activity?.outcome === 'aborted');
  if (quietTurn) status = 'idle';
  if (activity?.outcome === 'failed' && status !== 'needs-you' && status !== 'working') status = 'failed';

  const at = status === original ? (session.statusSince ?? undefined)
    : status === 'needs-you' ? activity?.steps.find(step => step.kind === 'approval' && step.state === 'running')?.at
      : endedAt;
  const basis = quietTurn ? '日志确认最近一轮已结束，当前没有确认在运行的回合。'
    : status === 'unknown' && activity?.outcome === 'done'
    ? '最近一轮已完成，会话是否仍打开尚未确认。'
    : status === 'unknown' && activity?.outcome === 'aborted'
      ? '最近一轮已中断，会话是否仍打开尚未确认。'
      : statusBasis[status];
  return { status, statusSince: at === undefined ? undefined : Math.floor(at), statusBasis: basis };
}

export function timelineForStatus(status: TaskStatus, steps: Step[]): Step[] {
  if (status === 'working' || status === 'needs-you') return steps;
  return steps.map(step => step.state === 'running' ? { ...step, state: 'pending' } : step);
}
