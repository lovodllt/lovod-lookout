export type TeamStage = 'planning' | 'review' | 'running' | 'summary' | 'delivered' | 'verified' | 'cancelled';
export type TeamParticipant = {
  key: string; id: string; title: string; device: string; tool: string; project: string; hint: string;
};
export type TeamJob = {
  id: string; kind: 'plan' | 'work' | 'ask' | 'followup' | 'summary';
  from: string; to: string; text: string;
  state: 'ready' | 'sending' | 'queued' | 'processing' | 'done' | 'blocked';
  createdAt: number; sentAt?: number; finishedAt?: number; result?: string; note?: string;
  manual?: boolean; tokens?: number; canRetry?: boolean;
};
export type TeamProject = {
  id: string; revision: number; createdAt: number; updatedAt: number;
  title: string; goal: string; notes: string; stage: TeamStage; paused: boolean;
  leader: TeamParticipant; members: TeamParticipant[]; assignments: Record<string, string>;
  rounds: number; budget: number; jobs: TeamJob[]; warning?: string;
};
export type TeamDraft = {
  id: string; goal: string; title: string; notes: string; leader: string;
  members: { id: string; hint: string }[]; rounds: number; budget: number;
};
export type TeamChange =
  | { action: 'approve'; assignments: Record<string,string>; rounds: number; budget: number }
  | { action: 'pause' | 'resume' | 'cancel' | 'verify' }
  | { action: 'retry'; job: string }
  | { action: 'record'; job: string; result: string }
  | { action: 'budget'; budget: number };
export type TeamScope = 'desktop' | 'board';
