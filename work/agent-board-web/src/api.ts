import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { newDiagnostics, recordSample } from "./logic/workspace";
import { detailReader, pollDelay } from "./logic/poll";
import { demoSnapshot, demoTimeline } from "./mock";
import { ANDROID, boardFetch } from "./boardTransport";
import type { TeamChange, TeamDraft, TeamProject, TeamScope, WorkspaceInfo } from "../../agent-board-preview/teamTypes";
import { readSyncSnapshot, SyncResponseError, type SyncSnapshotCache } from "../../agent-board-desktop/snapshotFetch.mjs";
import type { ApprovalDecision, CodexQuestionAnswer, ConversationEntry, Delegation, MessageAction, SessionLaunchOptions, SessionLaunchReceipt, SessionMessage, SessionMessages, SessionMeta, Snapshot, SyncDevice, Timeline, ToolId } from "./types";

const params = new URLSearchParams(location.search);
export const DEMO = ANDROID ? params.get("demo") === "preview" : params.has("demo");
const POLL_MS = 3000;
const SUMMARIZER_SETTINGS = "/api/v2/settings/summarizer";

export type SummarySettings = {
  enabled: boolean;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  managed: ("baseUrl" | "apiKey" | "model")[];
};
export type SummarySettingsForm = Pick<SummarySettings, "enabled" | "baseUrl" | "model"> & { apiKey: string };

function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  if (signal.aborted) return signal;
  const controller = new AbortController();
  const cancel = () => {
    signal.removeEventListener("abort", cancel);
    timeout.removeEventListener("abort", cancel);
    controller.abort(signal.aborted ? signal.reason : timeout.reason);
  };
  signal.addEventListener("abort", cancel, { once: true });
  timeout.addEventListener("abort", cancel, { once: true });
  return controller.signal;
}

async function postSettings<T>(path: string, form: SummarySettingsForm, signal?: AbortSignal): Promise<T> {
  const response = await boardFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Board-Settings": "1" },
    body: JSON.stringify(form),
    signal: withTimeout(12000, signal),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "请求失败。");
  return payload as T;
}

export const readSummarySettings = (signal?: AbortSignal) => getJson<SummarySettings>(SUMMARIZER_SETTINGS, signal);
export const saveSummarySettings = (form: SummarySettingsForm) => postSettings<SummarySettings>(SUMMARIZER_SETTINGS, form);
export const testSummarySettings = (form: SummarySettingsForm) => postSettings<{ ok: true; model: string }>(SUMMARIZER_SETTINGS + "/test", form);
export const readSummaryModels = (connection: Pick<SummarySettingsForm, "baseUrl" | "apiKey">, signal: AbortSignal) =>
  postSettings<{ models: string[]; baseUrl?: string }>(SUMMARIZER_SETTINGS + "/models", { ...connection, enabled: false, model: "" }, signal);

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await boardFetch(url, { signal, cache: "no-store" });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return (await r.json()) as T;
}

export type Live<T> = { data?: T; error?: string; loading: boolean; at?: number; retry?: () => void };

function usePoll<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>, interval = POLL_MS) {
  const [state, setState] = useState<Live<T> & { key?: string }>({ loading: true });
  const loadRef = useRef(load);
  loadRef.current = load;
  const intervalRef = useRef(interval);
  intervalRef.current = interval;
  const retryRef = useRef<() => void>(undefined);
  const retry = useCallback(() => retryRef.current?.(), []);

  useEffect(() => {
    if (key == null) { setState({ loading: false }); return; }
    let timer: number | undefined;
    let active: AbortController | undefined;
    let failures = 0;
    const tick = async () => {
      if (document.hidden || active) return;
      const request = new AbortController();
      active = request;
      try {
        const data = await loadRef.current(request.signal);
        if (request.signal.aborted) return;
        failures = 0;
        setState({ key, data, loading: false, at: Date.now() });
      } catch (e) {
        if (request.signal.aborted) return;
        failures++;
        setState(s => ({ ...(s.key === key ? s : {}), key, loading: false, error: e instanceof Error ? e.message : String(e) }));
      }
      active = undefined;
      timer = window.setTimeout(tick, pollDelay(intervalRef.current, failures));
    };
    const pause = () => {
      window.clearTimeout(timer);
      active?.abort();
      active = undefined;
    };
    const refresh = () => {
      pause();
      if (!document.hidden) void tick();
    };
    retryRef.current = refresh;
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    void tick();
    return () => {
      pause();
      retryRef.current = undefined;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [key]);
  return { ...(state.key === key ? state : { loading: !!key, data: undefined, error: undefined, at: undefined }), retry };
}

export function useSnapshot() {
  const cache = useRef<SyncSnapshotCache<Snapshot>>(undefined);
  const [diagnostics, setDiagnostics] = useState(newDiagnostics);
  const live = usePoll("snapshot", async signal => {
    if (DEMO) return demoSnapshot();
    const start = performance.now();
    let status: number | undefined;
    const sample = (snapshot?: Snapshot, error?: string) => {
      const timing = { at: Date.now(), ms: Math.round(performance.now() - start), status, error };
      setDiagnostics(prev => recordSample(prev, timing, snapshot));
    };
    try {
      const result = await readSyncSnapshot<Snapshot>(async headers => {
        const response = await boardFetch("/api/v2/snapshot", {
          headers, signal: withTimeout(20_000, signal), cache: "no-store",
        });
        status = response.status;
        return response;
      }, cache.current);
      signal.throwIfAborted();
      cache.current = result;
      sample(result.snapshot);
      return result.snapshot;
    } catch (error) {
      signal.throwIfAborted();
      const detail = error instanceof SyncResponseError ? error.message :
        error instanceof DOMException && error.name === "TimeoutError" ? "读取看板超时。" : "请检查网络和看板服务是否在线。";
      sample(undefined, detail);
      throw new Error(detail);
    }
  });
  return { ...live, diagnostics };
}

export function useTimeline(id: string | null, maxBytes: number): Live<Timeline> {
  const read = useMemo(() => detailReader<Timeline>(boardFetch), []);
  return usePoll(id ? `${id}:${maxBytes}` : null, async (signal) =>
    DEMO
      ? demoTimeline(id!)
      : { ...await read(`/api/v2/tasks/${encodeURIComponent(id!)}/timeline?maxBytes=${maxBytes}`, withTimeout(15_000, signal)), id: id! });
}

const messagesUrl = (id: string) => `/api/v2/tasks/${encodeURIComponent(id)}/messages`;

export async function latestReceipt(id: string, signal: AbortSignal) {
  const result = await getJson<SessionMessages>(messagesUrl(id) + "?limit=1", withTimeout(12_000, signal));
  return result.messages.reduce<SessionMessage | undefined>((latest, item) =>
    !latest || item.at > latest.at ? item : latest, undefined);
}

export async function readSessionPreview(id: string, limit: number, signal: AbortSignal,
  read: (url: string, signal: AbortSignal) => Promise<SessionMessages> = getJson): Promise<SessionMessages> {
  if (DEMO) {
    const conversation = demoTimeline(id).steps.flatMap(step => {
      if ((step.kind !== "user" && step.kind !== "message") || !step.text) return [];
      const entry: ConversationEntry = { id: step.id, role: step.kind === "user" ? "user" : "assistant", text: step.text, at: step.at };
      if (id === "gemini:demo-survey" && step.kind === "user") entry.images = ["/board-512.png"];
      return [entry];
    }).sort((a, b) => a.at - b.at);
    return { messages: [], conversation, reason: "演示会话仅支持查看。" };
  }
  return read(messagesUrl(id) + "?" + new URLSearchParams({ limit: String(limit) }), withTimeout(11_000, signal));
}

export function useSessionMessages(id: string | null, limit: number, active: boolean) {
  const read = useMemo(() => detailReader<SessionMessages>(boardFetch), []);
  return usePoll<SessionMessages>(id ? `${id}:${limit}` : null, signal =>
    readSessionPreview(id!, limit, signal, read), active ? 1500 : POLL_MS);
}

export function readEarlierMessages(id: string, before: string, limit: number, signal: AbortSignal) {
  const query = new URLSearchParams({ before, limit: String(limit) });
  return getJson<SessionMessages>(messagesUrl(id) + "?" + query, withTimeout(11_000, signal));
}

export class MessageRequestError extends Error {}

async function postSessionAction<T>(id: string, body: unknown) {
  const response = await boardFetch(messagesUrl(id), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Lookout-Action": "board-session-message" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json();
  if (!response.ok) {
    if (response.status >= 500) throw new Error("未收到发送回执。");
    throw new MessageRequestError(payload.error ?? "无法发送指令。");
  }
  return payload as T;
}

export const sendSessionMessage = (id: string, body: {
  requestId: string; text: string; mode: MessageAction; images?: string[]; files?: { name: string; data: string }[];
  model?: string; effort?: string; expectedTurnId?: string;
}) => postSessionAction<SessionMessage>(id, body);

export async function checkSessionReceipt(id: string, requestId: string) {
  const query = new URLSearchParams({ receipt: requestId });
  const result = await getJson<{ receipt?: SessionMessage | null }>(messagesUrl(id) + "?" + query, AbortSignal.timeout(12_000));
  if (result.receipt === undefined) throw new MessageRequestError("这台电脑的采集器暂不支持核对回执。");
  return result.receipt;
}

export function archiveSessionImage(id: string, href: string) {
  const url = new URL(href, location.origin);
  if (url.origin !== location.origin || url.pathname !== "/api/v2/tasks/" + encodeURIComponent(id) + "/chat-image") {
    throw new MessageRequestError("找不到这张会话图片。");
  }
  const result = postSessionAction<{ saved?: boolean }>(id, {
    type: "save-image", messageId: url.searchParams.get("message"), index: Number(url.searchParams.get("index")),
    source: url.searchParams.get("source") ?? undefined,
  });
  return result.then(receipt => {
    if (receipt.saved !== true) throw new MessageRequestError("这台电脑的采集器暂不支持保存图片。");
  });
}

export const answerSessionQuestion = (id: string, questionId: string, answers: Record<string, CodexQuestionAnswer>) =>
  postSessionAction<{ confirmed: boolean; queued?: boolean; detail?: string }>(id, { type: "answer", questionId, answers });

export const steerQueuedMessage = (id: string, messageId: string, expectedTurnId: string) =>
  postSessionAction<SessionMessage>(id, { type: "steer-queued", messageId, expectedTurnId });

export const cancelQueuedMessage = (id: string, messageId: string) =>
  postSessionAction<SessionMessage>(id, { type: "cancel-queued", messageId });

export const selectSessionModel = (id: string, model: string, effort?: string) =>
  postSessionAction<{ model: string; effort?: string }>(id, { type: "model", model, effort });

export const selectSessionServiceTier = (id: string, serviceTier: string) =>
  postSessionAction<{ serviceTier: string }>(id, { type: "service-tier", serviceTier });

const launchUrl = (device: string, tool: ToolId) => "/api/v2/session-launch/" + encodeURIComponent(device) + "/" + tool;

export function readSessionLaunchOptions(device: string, tool: ToolId, signal: AbortSignal) {
  return getJson<SessionLaunchOptions>(launchUrl(device, tool), withTimeout(14_000, signal));
}

export function readSessionLaunchReceipt(device: string, tool: ToolId, requestId: string, signal: AbortSignal) {
  return getJson<SessionLaunchReceipt>(launchUrl(device, tool) + "?" + new URLSearchParams({ requestId }), withTimeout(14_000, signal));
}

export async function startSession(device: string, tool: ToolId, body: { requestId: string; text: string; model?: string; effort?: string }) {
  const response = await boardFetch(launchUrl(device, tool), {
    method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Lookout-Action": "board-session-launch" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status >= 500) throw new Error("暂未收到新建会话的回执。");
    throw new MessageRequestError(result.error ?? "无法新建会话。");
  }
  return result as SessionLaunchReceipt;
}

export type SyncInfo = { devices: SyncDevice[]; url: string; bundle?: string; hubBuild?: string };
export async function readSyncInfo(signal: AbortSignal): Promise<SyncInfo> {
  const response = await boardFetch("/api/sync/devices", { signal: withTimeout(8000, signal), cache: "no-store" });
  if (!response.ok) throw new SyncResponseError(response.status);
  const info = await response.json().catch(() => null);
  if (!Array.isArray(info?.devices) || typeof info.url !== "string") throw new SyncResponseError();
  return info;
}

async function postSync<T>(path: string) {
  const response = await boardFetch(path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Board-Sync": "1" }, body: "{}",
    signal: AbortSignal.timeout(6000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "同步操作失败。");
  return result as T;
}

// ============ 扩展接口 ============

async function sendJson<T>(path: string, method: "POST" | "PATCH", action: string, body: unknown, timeout = 12_000): Promise<T> {
  const response = await boardFetch(path, {
    method, headers: { "Content-Type": "application/json", "X-Agent-Lookout-Action": action },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status >= 500) throw new Error(payload.error ?? "后端暂时无法处理。");
    throw new MessageRequestError(payload.error ?? `请求被拒绝（${response.status}）。`);
  }
  return payload as T;
}

const taskUrl = (id: string) => `/api/v2/tasks/${encodeURIComponent(id)}`;

export const patchSessionMeta = (taskId: string, patch: Partial<SessionMeta>) =>
  sendJson<{ meta: SessionMeta }>(taskUrl(taskId) + "/meta", "PATCH", "board-session-meta", patch);

export const decideApproval = (taskId: string, approvalId: string, decision: ApprovalDecision) =>
  postSessionAction<{ state: "resolved" | "unconfirmed" }>(taskId, { type: "approval", approvalId, decision });

export type DelegationDraft = Pick<Delegation, "title" | "instruction" | "acceptanceCriteria"> & {
  requestId: string; fromTaskId: string; toTaskId: string;
};
export type DelegationAction = "dispatch" | "check" | "deliver" | "verify" | "reject" | "cancel";

const collaborationPath = "/api/v2/delegations";
const teamsPath = (scope: TeamScope) => scope === "desktop" ? "/api/v2/teams" : collaborationPath + "/teams";
export function useTeamList(scope: TeamScope, enabled: boolean) {
  const read = useMemo(() => detailReader<{ projects: TeamProject[]; coordination?: number; bindings?:boolean; sharedWorkspace?:boolean }>(boardFetch), []);
  const path = teamsPath(scope);
  return usePoll(enabled ? path : null, async signal => DEMO ? { projects:(await import("./logic/demoTeams")).demoTeams(), coordination:1, bindings:true, sharedWorkspace:true } : read(path, withTimeout(12_000, signal)), 5000);
}
const projectPath = (scope: TeamScope, id: string) => teamsPath(scope) + "/" + encodeURIComponent(id) + "/workspace";
async function sharedData<T>(url:string) {
  if (DEMO) throw new Error("演示项目不会访问真实文件。");
  const response = await boardFetch(url,{signal:AbortSignal.timeout(30000),cache:"no-store"});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "无法读取项目目录。");
  return data as T;
}
export const getWorkspace = (scope:TeamScope, id:string) => sharedData<WorkspaceInfo>(projectPath(scope,id));
export const downloadShared = (scope:TeamScope,id:string,name:string) =>
  sharedData<{base64:string;sha256:string}>(projectPath(scope,id)+"?file="+encodeURIComponent(name));
export async function uploadShared(scope:TeamScope,id:string,file:File) {
  if (DEMO) throw new Error("演示项目不会上传真实文件。");
  const base64 = await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(",")[1]);
    reader.onerror=()=>reject(new Error("无法打开该文件。"));
    reader.readAsDataURL(file);
  });
  return sendJson(projectPath(scope,id),"POST","board-delegation",{name:file.name,base64},30000);
}

export const createTeam = async (scope: TeamScope, draft: TeamDraft) =>
  DEMO ? (await import("./logic/demoTeams")).previewProject(draft) : sendJson<TeamProject>(teamsPath(scope), "POST", "board-delegation", draft);
export const changeTeam = async (scope: TeamScope, p: TeamProject, change: TeamChange) =>
  DEMO ? (await import("./logic/demoTeams")).changePreview(p,change) : sendJson<TeamProject>(teamsPath(scope) + "/" + encodeURIComponent(p.id), "POST", "board-delegation", { ...change, revision: p.revision });

export function useDelegationList(enabled: boolean) {
  const read = useMemo(() => detailReader<{ items: Delegation[] }>(boardFetch), []);
  return usePoll(enabled ? collaborationPath : null, signal =>
    read(collaborationPath, withTimeout(12_000, signal)), 8000);
}
export const createDelegation = (draft: DelegationDraft) =>
  sendJson<Delegation>(collaborationPath, "POST", "board-delegation", draft);
export const updateDelegation = (item: Delegation, action: DelegationAction, note?: string) =>
  sendJson<Delegation>(collaborationPath + "/" + encodeURIComponent(item.id) + "/" + action, "POST", "board-delegation",
    { revision: item.revision, note, deliverable: action === "deliver" ? note : undefined }, 30_000);

export const createDevicePairing = () => postSync<{ code: string; expiresAt: number; url: string }>("/api/sync/pair");
export const removeSyncDevice = (id: string) => postSync<{ devices: SyncDevice[] }>(`/api/sync/devices/${encodeURIComponent(id)}/remove`);
