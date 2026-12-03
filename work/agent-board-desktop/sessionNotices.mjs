export const defaultNoticePreferences = Object.freeze({ enabled: false, question: true, completed: true });

export function noticePreferences(value) {
  return {
    enabled: value?.enabled === true,
    question: value?.question !== false,
    completed: value?.completed !== false,
  };
}

export function createNoticeTracker() {
  let known = new Map();
  let devices = new Map();

  return (tasks, observedAt = Date.now()) => {
    const next = new Map();
    const events = [];
    const seenDevices = new Map();
    for (const task of tasks) {
      const before = known.get(task.id);
      const device = task.deviceId ?? 'local';
      const lastSeen = devices.get(device);
      if (task.deviceOnline === false) {
        if (before) next.set(task.id, before);
        if (lastSeen !== undefined && !seenDevices.has(device)) seenDevices.set(device, lastSeen);
        continue;
      }
      seenDevices.set(device, observedAt);
      const question = task.questionKey ?? (task.waiting?.reason === 'question' ? task.statusSince ?? true : undefined);
      const completedAt = task.turnOutcome === 'done' && Number.isFinite(task.turn?.endedAt) ? task.turn.endedAt : 0;
      const messageAt = Number.isFinite(task.messageAt) ? task.messageAt : 0;
      const replyAt = Math.max(messageAt, completedAt);
      const priorReply = before?.replyAt || lastSeen || 0;
      if (lastSeen !== undefined && question !== undefined && question !== before?.question) {
        events.push({ taskId: task.id, title: task.title, kind: 'question' });
      }
      if (lastSeen !== undefined && replyAt > priorReply) {
        events.push({ taskId: task.id, title: task.title, kind: completedAt >= messageAt ? 'completed' : 'message' });
      }
      next.set(task.id, {
        question: question ?? (before?.question === true ? undefined : before?.question),
        replyAt: Math.max(replyAt, priorReply),
      });
    }
    known = next;
    devices = seenDevices;
    return events;
  };
}
