export type TeamStage = 'planning' | 'review' | 'running' | 'summary' | 'delivered' | 'verified' | 'cancelled';
export type TeamParticipant = {
  key: string; id: string; title: string; device: string; tool: string; project: string; hint: string; prompt?: string;
};
export type TeamPolicy = {
  mode: 'execute' | 'discuss';
  unlimited?: boolean;
  maxRounds: number;
  interventions: number;
  quietMinutes: number;
  progress: boolean;
};
export type Trigger = 'question' | 'dispute' | 'blocked' | 'progress' | 'failure' | 'quiet';
export type TeamJob = {
  id: string; kind: 'plan' | 'work' | 'ask' | 'followup' | 'summary' | 'consult' | 'moderate' | 'notice';
  from: string; to: string; text: string;
  state: 'ready' | 'sending' | 'queued' | 'processing' | 'done' | 'blocked';
  createdAt: number; sentAt?: number; finishedAt?: number; result?: string; note?: string;
  manual?: boolean; tokens?: number; canRetry?: boolean;
  round?: number; requestKey?: string; trigger?: Trigger; related?: string; activityAt?: number;
};
export type TeamProject = {
  id: string; revision: number; createdAt: number; updatedAt: number;
  title: string; goal: string; notes: string; stage: TeamStage; paused: boolean;
  leader: TeamParticipant; members: TeamParticipant[]; assignments: Record<string, string>;
  rounds: number; budget: number; jobs: TeamJob[]; warning?: string;
  // seriesId is historical. Only the most recent project in a bound series receives bindingId.
  seriesId?: string; bindingId?: string; workspaceKey?: string; workspace?: string; workspaceError?: boolean;
  policy?: TeamPolicy; round?: number; manualPlan?: boolean; currentTasks?: Record<string,string>;
};
export type TeamDraft = {
  id: string; goal: string; title: string; notes: string; leader: string;
  members: { id: string; hint: string; prompt?: string }[]; rounds: number; budget: number;
  policy?: TeamPolicy; assignments?: Record<string,string>;
  bind?: boolean; previous?: { id: string; bindingId: string; revision: number };
};
export type TeamChange =
  | { action: 'bind' }
  | { action: 'unbind'; bindingId: string }
  | { action: 'approve'; assignments: Record<string,string>; rounds: number; budget: number; policy?: TeamPolicy; prompts?: Record<string,string> }
  | { action: 'pause' | 'resume' | 'cancel' | 'verify' }
  | { action: 'retry'; job: string }
  | { action: 'record'; job: string; result: string }
  | { action: 'budget'; budget: number };
export type TeamScope = 'desktop' | 'board';

export type WorkspaceInfo = {
  root:string; run:string; maxBytes:number;
  files: {name:string; bytes:number; updatedAt:number}[];
  members: {key:string;sessionId:string;device:string;tool:string;title:string;role:string}[];
};
