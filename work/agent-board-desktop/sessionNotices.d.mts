export type NoticePreferences = { enabled: boolean; question: boolean; completed: boolean };
export type NoticeEvent = { taskId: string; title: string; kind: "question" | "completed" | "message" };
type NoticeTask = {
  id: string; title: string; deviceId?: string; deviceOnline?: boolean; statusSince?: number;
  waiting?: { reason: string }; questionKey?: string; turn?: { endedAt?: number }; turnOutcome?: "done" | "failed" | "aborted";
  messageAt?: number;
};
export const defaultNoticePreferences: Readonly<NoticePreferences>;
export function noticePreferences(value: unknown): NoticePreferences;
export function createNoticeTracker(): (tasks: readonly NoticeTask[], observedAt?: number) => NoticeEvent[];
