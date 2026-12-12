// 与 docs/需求与接口约定.md §3 保持一致
export type ToolId = "codex" | "claude" | "gemini" | "dsh";
export type SessionModel = { id: string; name: string; efforts?: string[]; defaultEffort?: string; serviceTiers?: { id: string; name: string }[] };
export type QuotaWindow = { remainingPct: number; resetsAt?: number };
export type SubscriptionQuota = { fiveHour?: QuotaWindow; weekly?: QuotaWindow; updatedAt: number };
export type ToolQuotas = Partial<Record<ToolId, SubscriptionQuota>>;
export type TaskStatus = "working" | "needs-you" | "idle" | "finished" | "failed" | "unknown";

export type Tool = {
  id: ToolId;
  name: string;
  surfaces: string[];
  counts: Record<TaskStatus, number>;
};

export type StepKind =
  | "user" | "message" | "plan" | "command" | "edit" | "read" | "search"
  | "tool" | "agent" | "approval" | "wait" | "turn" | "error";

export type Step = {
  id: string;
  kind: StepKind;
  title: string;
  detail?: string;
  state: "running" | "done" | "failed" | "pending";
  at: number;
  durationMs?: number;
  command?: string;
  cwd?: string;
  exitCode?: number;
  output?: string;
  paths?: string[];
  diff?: { added: number; removed: number };
  text?: string;
  count?: number;
  turnId?: string;
};

export type PlanItem = { text: string; status: "done" | "active" | "pending" };

export type Task = {
  id: string;
  sessionId?: string;
  attachedTo?: string;
  tool: ToolId;
  surface: string;
  title: string;
  project?: string;
  cwd?: string;
  deviceId?: string;
  deviceName?: string;
  deviceOnline?: boolean;
  deviceReconnecting?: boolean;
  deviceDataStale?: boolean;
  status: TaskStatus;
  statusSince?: number;
  statusBasis?: string;
  waiting?: { reason: "permission" | "question" | "other"; text?: string };
  headline: string;
  headlineSource: "llm" | "rules";
  stage?: { task?: string; progress?: string; at?: number; source: "rules" | "llm" };
  goal?: string;
  plan?: PlanItem[];
  current?: Step;
  lastMessage?: { text: string; at: number };
  turn?: { startedAt: number; endedAt?: number; index?: number };
  turnOutcome?: "done" | "failed" | "aborted";
  questionKey?: string;
  stats: {
    commands: number; commandsFailed: number;
    filesChanged: number; toolCalls: number; subagents: number; searches: number;
  };
  files?: { path: string; op: "add" | "modify" | "delete" | "unknown" }[];
  tokens?: { input?: number; output?: number; contextPct?: number };
  depth: "full" | "partial" | "session-only";
  updatedAt: number;
  /** 看板内审批：后端能识别到具体权限请求时填写（可选，缺省时前端从 waiting 推断）。 */
  approval?: PendingApproval;
  /** 会话管理元数据（置顶/别名/归档/标签），后端支持后随快照下发。 */
  meta?: SessionMeta;
};

export type ApprovalDecision = "approve" | "reject";
export type PendingApproval = {
  id: string;
  kind: "command" | "file" | "tool" | "network" | "other";
  summary: string;
  command?: string;
  cwd?: string;
  paths?: string[];
  risk?: "low" | "medium" | "high";
  requestedAt: number;
  /** 后端确认能把决定回写到原客户端时为 true。 */
  canDecide?: boolean;
  environment?: string;
};

export type SessionMeta = {
  pinned?: boolean;
  alias?: string;
  archived?: boolean;
  tags?: string[];
  updatedAt?: number;
};

export type DelegationStatus = "pending" | "accepted" | "working" | "delivered" | "verified" | "rejected" | "cancelled";
export type DelegationEvent = { at: number; status: DelegationStatus; note?: string; by?: "user" | "agent" | "system" };
export type Delegation = {
  id: string;
  title: string;
  instruction: string;
  acceptanceCriteria?: string;
  /** 发起方：某个 AI 会话；缺省表示由你本人派发。 */
  fromTaskId?: string;
  fromTool?: ToolId;
  fromTitle?: string;
  revision: number;
  message?: string;
  toDevice?: string;
  receiptId?: string;
  delivery?: SessionMessage["state"];
  toTaskId?: string;
  toTool: ToolId;
  toTitle?: string;
  status: DelegationStatus;
  createdAt: number;
  updatedAt: number;
  /** 执行方交付的结果摘要。 */
  deliverable?: string;
  deliveredAt?: number;
  reviewNote?: string;
  events?: DelegationEvent[];
  /** 仅本机保存、尚未同步到后端。 */
  local?: boolean;

};

/** 后端声明已实现的扩展能力；缺省时前端走本地/只读降级。 */
export type BoardCapabilities = {
  delegations?: boolean;
  teams?: boolean;
  localTeams?: boolean;
  sessionMeta?: boolean;
};

export type Snapshot = {
  generatedAt: number;
  readOnly?: boolean;
  syncStatus?: "connecting" | "online" | "reconnecting" | "offline";
  syncLastSeen?: number;
  syncIssue?: string;
  hubBuild?: string;
  collectorBuild?: string;
  devices?: SyncDevice[];
  summarizer: {
    mode: "rules" | "llm"; model?: string; error?: string;
    succeeded?: number; failed?: number;
    lastFailure?: { at: number; message: string }; lastSuccessMs?: number;
  };
  tools: Tool[];
  tasks: Task[];
  quotas?: ToolQuotas;
  launchers?: ToolId[];
  capabilities?: BoardCapabilities;
};
export type SyncDevice = {
  id: string; name: string; local: boolean; online: boolean; reconnecting?: boolean; stale?: boolean; lastSeen?: number;
  collectorBuild?: string; connectorBuild?: string; syncReportOnline?: boolean; awaitingSnapshot?: boolean;
  quotas?: ToolQuotas; launchers?: ToolId[];
};
export type SessionLaunchOptions = { models: SessionModel[]; cwd: string };
export type SessionLaunchReceipt = { id: string; state: "starting" | "started" | "rejected" | "unconfirmed"; taskId?: string; detail?: string };

export type Timeline = {
  id: string; steps: Step[]; truncated: boolean; limitedByLength?: boolean;
  fileChanges?: { files: NonNullable<Task["files"]>; total: number; turnStartedAt?: number };
  roundStats?: Pick<Task, "depth" | "stats" | "tokens" | "turn" | "updatedAt">;
};

export type MessageMode = "queue" | "resume";
export type MessageAction = MessageMode | "steer";
export type ConversationFile = { name: string; text?: string };
export type SessionMessage = {
  id: string;
  text: string;
  at: number;
  state: "sending" | "queued" | "steered" | "processing" | "completed" | "interrupted" | "rejected" | "unconfirmed" | "deleted";
  detail?: string;
  conversationMessageId?: string;
  queueId?: string;
  deliveryConfirmed?: boolean;
  files?: ConversationFile[];
  images?: (string | null)[];
};
export type ConversationEntry = {
  id: string; role: "user" | "assistant"; text: string; at: number; images?: (string | null)[];
  savedImages?: number[];
  files?: ConversationFile[]; phase?: "commentary" | "final"; turnId?: string; elapsedMs?: number;
};
export type CodexQuestion = {
  id: string; header?: string; text: string; options: { label: string; description?: string }[]; other: boolean; secret: boolean;
};
export type CodexPrompt = {
  id: string; questions: CodexQuestion[]; submission?: "queued" | "pending";
};
export type CodexQuestionAnswer = { option?: number; text?: string };
export type CodexSessionControls = {
  model?: string;
  effort?: string;
  serviceTier?: string;
  models: SessionModel[];
  canChangeModel: boolean;
  steerTurnId?: string;
  modelOnSend: boolean;
  waitingOnQuestion: boolean;
  prompts: CodexPrompt[];
  approvals?: PendingApproval[];
};
export type SessionMessages = {
  mode?: MessageMode; canDraft?: boolean; reason?: string; messages: SessionMessage[]; conversation?: ConversationEntry[];
  conversationClipped?: boolean; previousCursor?: string; canAttachImages?: boolean; canAttachFiles?: boolean;
  controls?: CodexSessionControls; asyncPrompts?: CodexPrompt[];
  canSteerQueued?: string[]; canCancelQueued?: string[];
  canArchiveImages?: boolean;
  modelDetails?: { model?: string; effort?: string; serviceTier?: string; source: "current" | "recent" };
};
