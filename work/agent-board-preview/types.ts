import type { Session } from '../agent-lookout/src/core/sessions/session.ts';
import type { AsyncPrompt } from './asyncQuestions.ts';

export type BoardSession = Session & { attachedTo?: string; codexIde?: boolean };
export type ToolId = 'codex' | 'claude' | 'gemini' | 'dsh';
export type SessionModel = { id: string; name: string; efforts?: string[]; defaultEffort?: string; serviceTiers?: { id: string; name: string }[] };
export type SessionModelDetails = { model?: string; effort?: string; serviceTier?: string; source: 'current' | 'recent' };
export type QuotaWindow = { remainingPct: number; resetsAt?: number };
export type SubscriptionQuota = { fiveHour?: QuotaWindow; weekly?: QuotaWindow; updatedAt: number };
export type ToolQuotas = Partial<Record<ToolId, SubscriptionQuota>>;
export type TaskStatus = 'working' | 'needs-you' | 'idle' | 'finished' | 'failed' | 'unknown';
export type StepKind = 'user' | 'message' | 'plan' | 'command' | 'edit' | 'read' | 'search' | 'tool' | 'agent' | 'approval' | 'wait' | 'turn' | 'error';
export type Step = {
  id: string; kind: StepKind; title: string; detail?: string;
  state: 'running' | 'done' | 'failed' | 'pending'; at: number; durationMs?: number;
  command?: string; cwd?: string; exitCode?: number; output?: string; paths?: string[];
  diff?: { added: number; removed: number }; text?: string; count?: number; turnId?: string;
};
export type Waiting = { reason: 'permission' | 'question' | 'other'; text?: string };
export type FileChange = { path: string; op: 'add' | 'modify' | 'delete' | 'unknown' };
export type Stats = { commands: number; commandsFailed: number; filesChanged: number; toolCalls: number; subagents: number; searches: number };
export type TaskStage = { task?: string; progress?: string; at?: number; source: 'rules' | 'llm' };
export type ConversationFile = { name: string; text?: string };
export type ConversationEntry = {
  id: string; role: 'user' | 'assistant'; text: string; at: number; images?: (string | null)[];
  files?: ConversationFile[]; phase?: 'commentary' | 'final'; turnId?: string; elapsedMs?: number;
};
export type MessageEvidence = { digest: string; at: number; turnId: string; messageId?: string; clientId?: string };
export type Activity = {
  steps: Step[]; goal?: string; plan?: { text: string; status: 'done' | 'active' | 'pending' }[];
  current?: Step; lastMessage?: { text: string; at: number }; turn?: { startedAt: number; endedAt?: number; index?: number };
  outcome?: 'done' | 'failed' | 'aborted'; failure?: string; waiting?: Waiting; stats: Stats;
  files?: FileChange[]; tokens?: { input?: number; output?: number; contextPct?: number };
  modelUsage?: { model?: string; effort?: string };
  conversation?: ConversationEntry[];
  conversationClipped?: boolean;
  messageEvidence?: MessageEvidence[];
  asyncQuestions?: AsyncPrompt[];
  depth: 'full' | 'partial' | 'session-only'; truncated: boolean;
};
export type SessionMeta = { pinned?: boolean; archived?: boolean; alias?: string; tags?: string[]; updatedAt: number };
export type Task = Pick<Activity, 'goal' | 'plan' | 'current' | 'lastMessage' | 'turn' | 'stats' | 'files' | 'tokens' | 'depth'> & {
  id: string; sessionId?: string; attachedTo?: string; tool: ToolId; surface: string; title: string; project?: string; cwd?: string; status: TaskStatus;
  statusSince?: number; statusBasis?: string; waiting?: Waiting; headline: string; headlineSource: 'llm' | 'rules'; stage?: TaskStage; updatedAt: number;
  turnOutcome?: Activity['outcome'];
  questionKey?: string;
  meta?: SessionMeta;
};
export type Snapshot = {
  capabilities?: { sessionMeta?: boolean; delegations?: boolean; teams?: boolean };
  collectorBuild?: string;
  connectorBuild?: string;
  generatedAt: number; summarizer: {
    mode: 'rules' | 'llm'; model?: string; error?: string;
    succeeded?: number; failed?: number;
    lastFailure?: { at: number; message: string }; lastSuccessMs?: number;
  };
  tools: { id: ToolId; name: string; surfaces: string[]; counts: Record<TaskStatus, number> }[]; tasks: Task[];
  quotas?: ToolQuotas;
  launchers?: ToolId[];
};
export const newStats = (): Stats => ({ commands: 0, commandsFailed: 0, filesChanged: 0, toolCalls: 0, subagents: 0, searches: 0 });
