import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { Archive, Check, CircleHelp, ArrowDown, ArrowUp, ArrowUpRight, ChevronRight, Ellipsis, FileText, ImageIcon, MessageSquareText, Mic, Plus, Square, Workflow, X } from "lucide-react";
import { capabilityReason, localCodex, outgoingHandoffs } from "../logic/delegation";
import { LeaderTeams } from "./TeamProjects";
import { HandoffLink, SessionHandoffs, type HandoffContext } from "./SessionHandoffs";
import { archiveSessionImage, cancelQueuedMessage, checkSessionReceipt, MessageRequestError, readEarlierMessages, selectSessionModel, selectSessionServiceTier, sendSessionMessage, steerQueuedMessage, useSessionMessages } from "../api";
import { loadBoardImage } from "../boardTransport";
import { useSessionDraft } from "../sessionDraft";
import { dictation, dictationError, type DictationStatus } from "../dictation";
import { duration, TOOL_META } from "../format";
import type { ConversationEntry, MessageAction, SessionMessage, Task } from "../types";
import { CONVERSATION_PAGE_USERS, type UserMessageLimit } from "../sessionPreferences";
import { StatusPill, ToolMark } from "./ui";
import { ChatPicture } from "./ChatPicture";
import { ChatText } from "./ChatText";
import { ChatWindow, ModelControls } from "./ChatWindow";
import { receiptLabel } from "../logic/workspace";
import { LiveApproval } from "./ApprovalCard";
import { SessionQuestion } from "./SessionQuestion";
import { attachmentAccept, draftMessage, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_DRAFT_LENGTH, readDraftAttachment, type DraftAttachment } from "./chatDraft";

const timeLabel = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const LOCAL_RECEIPTS = 20;
type OutgoingRequest = Parameters<typeof sendSessionMessage>[1];
type QueueMenu = { id: string; left: number; top: number; opener?: HTMLButtonElement };

function ChatImagePreview({ url, alt, children }: { url: string; alt: string; children: ReactNode }) {
  const node = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const local = url.startsWith("/api/");
  useEffect(() => {
    if (!local || !node.current) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    function load() {
      void loadBoardImage(url,controller.signal,attempt > 0).then(blob => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      }).catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error && cause.name === "Error"
          ? cause.message : "图片传输失败，请检查网络");
      });
    }
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(list => {
      if (list.some(entry => entry.isIntersecting)) { observer?.disconnect(); load(); }
    }, { rootMargin:"360px" });
    if (observer) observer.observe(node.current); else load();
    return () => { observer?.disconnect(); controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [local, url, attempt]);
  const image = local ? src : url;
  return <span ref={node} className="chat-image-preview">
    {error ? <button type="button" className="chat-image-placeholder" onClick={() => {
      setError(""); setSrc(""); setAttempt(value => value+1);
    }}><ImageIcon size={15} />{error} · 重试</button> :
      image ? <ChatPicture src={image} alt={alt} onError={() => setError("图片解码失败")}>{children}</ChatPicture> :
        <span className="chat-image-placeholder"><ImageIcon size={15} />正在读取图片…</span>}
  </span>;
}

type ArchiveImage = (url: string) => Promise<void>;

function ChatImage({ url, alt, saved, onSave }: { url: string; alt: string; saved: boolean; onSave?: ArchiveImage }) {
  const [explaining, setExplaining] = useState(false);
  const [archived, setArchived] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    if (!onSave || saving) return;
    setSaving(true);
    setError("");
    try { await onSave(url); setArchived(true); }
    catch (cause) { setError(cause instanceof MessageRequestError ? cause.message : "暂时无法确认图片已保存，请稍后再试。"); }
    finally { setSaving(false); }
  }
  return <div className="chat-image">
    <ChatImagePreview key={url} url={url} alt={alt}>
      {(saved || archived || onSave) && <>
        {saved || archived ? <small className="photo-kept"><Check size={15}/>会话电脑已留存</small> :
          <button type="button" className="photo-archive" title="将图片副本保存在本会话所在的电脑" disabled={saving} onClick={() => void save()}>
            <Archive size={16}/>{saving ? "留存中…" : "在会话电脑留存"}
          </button>}
        <button type="button" title="留存和下载的区别" aria-label="留存和下载的区别" aria-expanded={explaining}
          onClick={()=>setExplaining(!explaining)}><CircleHelp size={15}/></button>
      </>}
    </ChatImagePreview>
    {explaining && <small className="photo-help">留存会在这条会话所在的电脑保存图片副本，方便以后从原消息查看。点下载图标可将图片存到当前设备。</small>}
    {error && !(saved || archived) && <small role="alert">{error}</small>}
  </div>;
}

function MessageContents({ text, role, images, savedImages, files, onArchiveImage }: Pick<ConversationEntry, "text" | "role" | "images" | "savedImages" | "files">
  & { onArchiveImage?: ArchiveImage }) {
  return <>
    {!!files?.length && <div className="chat-file-list" aria-label="文件附件">
      {files.map((file, index) => file.text === undefined
        ? <span key={index} className="chat-file-name"><FileText size={15} />{file.name}</span>
        : <details key={index} className="chat-file">
            <summary className="chat-file-name"><FileText size={15} />{file.name}<ChevronRight size={13} className="chat-disclosure-arrow" /></summary>
            <pre>{file.text}</pre>
          </details>)}
    </div>}
    {!!images?.length && <div className="chat-images">
      {images.map((url, index) => {
        if (!url) return <span key={index} className="chat-image-placeholder"><ImageIcon size={15} />图片附件</span>;
        const alt = `图片附件 ${index + 1}`;
        return <ChatImage key={url.startsWith("/api/") ? url : index} url={url} alt={alt} saved={savedImages?.includes(index) ?? false}
          onSave={url.startsWith("/api/v2/tasks/") ? onArchiveImage : undefined} />;
      })}
    </div>}
    <ChatText text={text} preserveLines={role === "user"} />
  </>;
}

function ChatBubble({ text, role, at, images, savedImages, files, tool, receipt, onQueueMenu, onArchiveImage }: Omit<ConversationEntry, "id"> & {
  tool: Task["tool"]; receipt?: SessionMessage; onQueueMenu?: (event: MouseEvent<HTMLElement>) => void; onArchiveImage?: ArchiveImage;
}) {
  const date = new Date(at);
  return (
    <li className={`chat-row chat-${role}`}>
      {role === "assistant" && <ToolMark tool={tool} size={24} />}
      <div className="chat-bubble" onContextMenu={onQueueMenu}>
        <div className="chat-meta">
          <b>{role === "user" ? "你" : TOOL_META[tool].name}</b>
          <time dateTime={date.toISOString()} title={date.toLocaleString("zh-CN")}>{timeLabel.format(date)}</time>
        </div>
        <MessageContents text={text} role={role} images={images} files={files} savedImages={savedImages} onArchiveImage={onArchiveImage} />
        {receipt && (
          <div className="chat-receipt" aria-live="polite">
            <div className="chat-receipt-line">
              <span className={`receipt-${receipt.state}`}>{receiptLabel(receipt)}</span>
              {onQueueMenu && <button type="button" className="chat-queue-actions" aria-haspopup="menu"
                aria-label="排队消息操作" onClick={onQueueMenu}><Ellipsis size={16} aria-hidden="true" /></button>}
            </div>
            {receipt.detail && receipt.state !== "processing" && receipt.state !== "completed" && <small>{receipt.detail}</small>}
          </div>
        )}
      </div>
    </li>
  );
}

type ChatRow = { entry: ConversationEntry; receipt?: SessionMessage };

function presentationRows(rows: ChatRow[]) {
  const output: (ChatRow | { notes: ConversationEntry[]; elapsedMs?: number })[] = [];
  let notes: ConversationEntry[] = [];
  for (const row of rows) {
    const { entry } = row;
    if (notes.length && (entry.phase !== "commentary" || entry.turnId !== notes[0].turnId)) {
      output.push({ notes, elapsedMs: entry.phase === "final" && entry.turnId === notes[0].turnId ? entry.elapsedMs : undefined });
      notes = [];
    }
    if (entry.role === "assistant" && entry.phase === "commentary") notes.push(entry);
    else output.push(row);
  }
  if (notes.length) output.push({ notes });
  return output;
}

function AssistantProcess({ notes, elapsedMs, onArchiveImage }: { notes: ConversationEntry[]; elapsedMs?: number; onArchiveImage?: ArchiveImage }) {
  const [expanded, setExpanded] = useState(false);
  return <li className="chat-process">
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <span>{elapsedMs !== undefined && elapsedMs > 0 ? `用时 ${duration(elapsedMs)}` : `工作过程（${notes.length} 条）`}</span>
        <ChevronRight size={14} className="chat-disclosure-arrow" />
      </summary>
      {expanded && <ol>
        {notes.map(note => <li key={note.id}><MessageContents {...note} onArchiveImage={onArchiveImage} /></li>)}
      </ol>}
    </details>
  </li>;
}

function mergeConversation(earlier: ConversationEntry[], latest: ConversationEntry[]) {
  return [...new Map([...earlier, ...latest].map(entry => [entry.id, entry])).values()];
}

export function SessionIntervention({ task, connected, readOnly, messageLimit, voiceInput, openInitially = false, handoffs, onDelegate }: {
  handoffs?: HandoffContext; onDelegate?: () => void;
  task: Task; connected: boolean; readOnly: boolean; messageLimit: UserMessageLimit; voiceInput?: DictationStatus; openInitially?: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLOListElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const pickerSettledAt = useRef(0);
  const attaching = useRef(false);
  const composing = useRef(false);
  const follow = useRef(true);
  const voiceRequest = useRef<AbortController>(undefined);
  const localVoiceActive = useRef(false);
  const desktopDictationUsed = useRef(false);
  const [open, setOpen] = useState(openInitially);
  const [showHandoffs, setShowHandoffs] = useState(false);
  const outgoing = handoffs ? outgoingHandoffs(handoffs.collab.items, task) : [];
  const resultLink = outgoing.length > 0 && <HandoffLink items={outgoing} show={() => setShowHandoffs(true)} />;
  const [showLatest, setShowLatest] = useState(false);
  const { value: savedDraft, ready: draftReady, failed: draftSaveFailed, save: saveDraft } = useSessionDraft(task.id);
  const draft = savedDraft.text;
  const [startingDictation, setStartingDictation] = useState(false);
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [speedReceipt, setSpeedReceipt] = useState<{ tier: string; at: number }>();
  const [changingModel, setChangingModel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [received, setReceived] = useState<SessionMessage[]>([]);
  const [answered, setAnswered] = useState(() => new Set<string>());
  const [queueUpdates, setQueueUpdates] = useState(() => new Map<string, { fromQueue?: string; receipt: SessionMessage; at: number }>());
  const [queueMenu, setQueueMenu] = useState<QueueMenu>();
  const queueActionInFlight = useRef(false);
  const queueMenuRef = useRef<HTMLDivElement>(null);
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [error, setError] = useState("");
  const [archive, setArchive] = useState<{ rows: ConversationEntry[]; cursor?: string; clipped?: boolean }>();
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierError, setEarlierError] = useState("");
  const earlierRequest = useRef<AbortController>(undefined);
  const scrollAnchor = useRef<{ top: number; height: number }>(undefined);
  const pending = useRef<OutgoingRequest>(undefined);
  const [receiptChecking, setReceiptChecking] = useState(false);
  const [verifiedMissing, setVerifiedMissing] = useState("");
  const sending = useRef(false);
  const antigravityCli = task.tool === "gemini" && task.surface === "Antigravity CLI";
  const canDraft = !readOnly && (antigravityCli || localCodex(task));
  const canConnect = connected && canDraft;
  const pageLimit = messageLimit === "all" ? CONVERSATION_PAGE_USERS : Math.min(CONVERSATION_PAGE_USERS, messageLimit);
  const history = useSessionMessages(open ? task.id : null, pageLimit, task.status === "working" || task.status === "needs-you");
  const onArchiveImage = !readOnly && connected && !history.error && history.data?.canArchiveImages
    ? (url: string) => archiveSessionImage(task.id, url) : undefined;
  const messages = history.data?.messages ?? [];
  const latestConversation = history.data?.conversation;
  const conversation = archive ? mergeConversation(archive.rows, latestConversation ?? []) : latestConversation ?? [];
  const cursor = archive ? archive.cursor : history.data?.previousCursor;
  const clipped = archive ? archive.clipped : history.data?.conversationClipped;
  const historyUsers = conversation.filter(entry => entry.role === "user").length;
  const remaining = messageLimit === "all" ? CONVERSATION_PAGE_USERS
    : messageLimit - (historyUsers || conversation.length);
  const canLoadEarlier = !!cursor && remaining > 0;
  const conversationIds = new Set(conversation.map(item => item.id));
  const receipts = [...messages.map(item => {
    const local = received.find(message => item.id === message.id);
    const update = queueUpdates.get(item.id);
    const latest = update && (update.receipt.state === "deleted" || (history.at ?? 0) <= update.at)
      && item.state === "queued" && item.queueId === update.fromQueue
      ? update.receipt : item;
    return { ...latest, text: local?.text ?? latest.text, images: local?.images ?? latest.images, files: local?.files ?? latest.files };
  }),
    ...received.filter(local => !messages.some(item => item.id === local.id))]
    .sort((a, b) => a.at - b.at);
  const attached = new Map<string, SessionMessage>();
  const waiting: SessionMessage[] = [];
  for (const receipt of receipts) {
    if (receipt.conversationMessageId && conversationIds.has(receipt.conversationMessageId)) {
      attached.set(receipt.conversationMessageId, receipt);
    } else if (["queued", "steered", "sending", "unconfirmed"].includes(receipt.state)
      || (!receipt.conversationMessageId && (antigravityCli || received.some(item => item.id === receipt.id))
        && ["processing", "rejected", "interrupted", "completed"].includes(receipt.state))) {
      waiting.push(receipt);
    }
  }
  const ordered = [
    ...conversation.map(entry => ({ entry, receipt: attached.get(entry.id) })),
    ...waiting.map(receipt => ({ entry: { ...receipt, role: "user" as const }, receipt })),
  ].sort((left, right) => left.entry.at - right.entry.at);
  const userIndices = ordered.flatMap(({ entry }, index) => entry.role === "user" ? [index] : []);
  const userStart = (messageLimit === "all" ? userIndices[0] : userIndices.at(-messageLimit) ?? userIndices[0]) ?? 0;
  const visible = ordered.filter((row, index) => index >= userStart || row.receipt?.state === "queued");
  const pendingRequest = pending.current;
  const pendingId = pendingRequest?.requestId ?? savedDraft.requestId;
  const foundPending = pendingId && messages.find(item => item.id === pendingId);
  const canRetry = !!pendingId && verifiedMissing === pendingId;
  const draftLocked = !!pendingId && (!canRetry || !!pendingRequest);
  const controls = history.data?.controls;
  const reported = history.data?.modelDetails ?? (controls?.model || controls?.effort
    ? { model: controls.model, effort: controls.effort, source: "current" as const } : undefined);
  const nativePrompts = controls?.prompts ?? [];
  const asyncPrompts = history.data?.asyncPrompts;
  const prompt = nativePrompts.find(item => !answered.has(item.id)) ?? asyncPrompts?.find(item => !answered.has(item.id));
  const awaitingNative = controls?.waitingOnQuestion && (!nativePrompts.length || nativePrompts.some(item => !answered.has(item.id)));
  const waitingForQuestion = !!prompt || !!awaitingNative
    || (asyncPrompts === undefined && !answered.has(task.questionKey ?? "") && (task.waiting?.reason === "question" || !!task.questionKey));
  const replyFirst = task.tool === "codex" && waitingForQuestion;
  const mode = canConnect && !history.error ? history.data?.mode : undefined;
  const steerTurnId = canConnect && !history.error && !waitingForQuestion ? controls?.steerTurnId : undefined;
  const queueReceipt = queueMenu && receipts.find(item => item.id === queueMenu.id && item.state === "queued");
  function canCancel(receipt: SessionMessage) {
    return canConnect && !history.error && receipt.state === "queued" && history.data?.canCancelQueued?.includes(receipt.id);
  }
  function canPromote(receipt: SessionMessage) {
    return !!steerTurnId && receipt.state === "queued" && history.data?.canSteerQueued?.includes(receipt.id);
  }
  const menuOpen = !!(queueReceipt && (canCancel(queueReceipt) || canPromote(queueReceipt)));
  const primaryAction = replyFirst ? undefined : pending.current?.mode ?? mode ?? (steerTurnId ? "steer" : undefined);
  const chosenModel = model || reported?.model || "";
  const chosenEffort = model ? effort : reported?.effort ?? "";
  const reportedTier = controls?.serviceTier ?? history.data?.modelDetails?.serviceTier;
  const serviceTier = reportedTier !== undefined && speedReceipt && (history.at ?? 0) <= speedReceipt.at
    ? speedReceipt.tier : reportedTier;
  const canEditModel = canConnect && !!controls?.canChangeModel;
  const modelNote = canEditModel ? controls?.modelOnSend ? "发送下一条消息时生效。" : undefined
    : !connected ? "设备当前未连接。" : controls?.modelOnSend && task.tool === "codex"
      ? "当前未连接到负责这条会话的 Codex 实例。请在原客户端修改。" : "请在原 AI 客户端修改。";
  const modelControls = <ModelControls models={controls?.models ?? []}
    model={canEditModel ? chosenModel : reported?.model ?? ""} effort={canEditModel ? chosenEffort : reported?.effort ?? ""}
    serviceTier={serviceTier} onServiceTier={canConnect && !history.error && controls?.serviceTier !== undefined
      ? tier => void changeServiceTier(tier) : undefined}
    readOnly={!canEditModel} note={history.loading ? undefined : modelNote}
    defaults={controls?.modelOnSend && !reported?.model} recent={reported?.source === "recent" && (!canEditModel || !model)}
    emptyLabel={canEditModel && model ? "未选择" : "未读取到"}
    disabled={(canEditModel || controls?.serviceTier !== undefined) && (busy || draftLocked || changingModel || Boolean(history.error))}
    onModel={value => void changePreferences(value, controls?.models.find(item => item.id === value)?.efforts?.includes(chosenEffort) ? chosenEffort : undefined)}
    onEffort={value => void changePreferences(chosenModel, value || undefined)} />;
  const pendingModel = controls?.modelOnSend && model !== controls.model ? model : "";
  const pendingEffort = controls?.modelOnSend && effort !== controls.effort ? effort : "";
  const canAttachImages = history.data?.canAttachImages ?? false;
  const canAttachFiles = history.data?.canAttachFiles ?? false;
  const outgoingText = draftMessage(draft, attachments);
  const outgoingImages = attachments.flatMap(file => file.kind === "image" ? [file.dataUrl] : []);
  const outgoingFiles = attachments.flatMap(file => file.kind === "file" ? [{ name: file.name, data: file.data }] : []);
  const textTooLong = outgoingText.length > MAX_DRAFT_LENGTH;
  const imagesUnavailable = outgoingImages.length > 0 && !canAttachImages;
  const filesUnavailable = outgoingFiles.length > 0 && !canAttachFiles;
  const submitLabel = readingFiles ? "读取附件中" : busy ? "发送中" : foundPending ? "已找到发送记录" : pendingId ? canRetry ? "重试发送" : "等待核对"
    : primaryAction === "steer" ? "引导本轮" : "发送";
  const composerIssue = (error && !foundPending ? error : undefined)
    ?? (!connected ? task.deviceReconnecting ? "设备正在重连，草稿可保留。" : "会话所在设备暂不可达，草稿可保留。" : undefined)
    ?? (history.error ? "暂时无法读取会话的操作能力，连接恢复后可发送。" : undefined)
    ?? (draftSaveFailed ? "本机草稿存储暂不可用。" : undefined)
    ?? (replyFirst && !prompt ? "请在原 Codex 会话中回复当前问题。" : undefined)
    ?? (textTooLong ? "指令和文本附件合计最多 8000 个字符。" : undefined)
    ?? (imagesUnavailable ? "当前无法发送图片，请移除附件或重连 Codex 服务。" : undefined)
    ?? (filesUnavailable ? "当前会话无法接收文档，请重连或移除对应附件。" : undefined)
    ?? (!mode && !steerTurnId && canDraft ? capabilityReason(task, history.data?.reason) : undefined);
  const composerPlaceholder = mode || steerTurnId ? "给当前会话发消息…" : canDraft ? "先写草稿…" : history.data?.reason ?? "正在读取会话…";
  const localDictation = voiceInput?.provider === "local";
  const canSend = canConnect && !history.error && !(localDictation && (recordingVoice || startingDictation))
    && (!!outgoingText || outgoingImages.length > 0 || outgoingFiles.length > 0)
    && !textTooLong && !busy && !changingModel && !readingFiles && !foundPending && !imagesUnavailable && !filesUnavailable
    && draftReady && (!pendingId || canRetry);
  const canSubmit = canSend && !!primaryAction && ((!pendingModel && !pendingEffort) || !!controls?.canChangeModel || primaryAction === "steer");
  const showSteer = !!steerTurnId && !!mode && !pendingId;
  const canDictate = canDraft && draftReady && !draftLocked && !!voiceInput?.enabled && voiceInput.available;
  const voiceLabel = !voiceInput?.available ? "本机听写暂不可用" : !voiceInput.enabled ? "请在会话设置中启用麦克风输入"
    : localDictation ? (startingDictation ? "正在处理听写" : recordingVoice ? "结束并转写" : "开始听写") : "系统听写";

  useEffect(() => {
    if (busy || receiptChecking || !foundPending || pendingId !== foundPending.id) return;
    pending.current = undefined;
    setVerifiedMissing("");
    if (foundPending.state === "rejected") {
      void saveDraft({ text: draft });
      setError(foundPending.detail ?? "发送失败，草稿已保留。");
    } else {
      void saveDraft({ text: "" });
      setAttachments([]);
      setError("");
    }
  }, [foundPending, busy, pendingId, receiptChecking]);

  useEffect(() => {
    if (openInitially) setOpen(true);
  }, [openInitially]);

  useEffect(() => {
    if (!queueMenu) return;
    if (!open || !menuOpen) { setQueueMenu(undefined); return; }
    const close = () => setQueueMenu(undefined);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !queueMenuRef.current?.contains(event.target)) close();
    };
    queueMenuRef.current?.querySelector("button")?.focus({ preventScroll: true });
    window.addEventListener("pointerdown", outside);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menuOpen, open, queueMenu]);

  useEffect(() => {
    if (!controls?.modelOnSend && !changingModel && model && model === controls?.model && (!effort || effort === controls?.effort)) {
      setModel("");
      setEffort("");
    }
  }, [controls?.model, controls?.effort, controls?.modelOnSend, changingModel, model, effort]);

  useEffect(() => {
    if (!open) desktopDictationUsed.current = false;
    if (!open || !canDictate) return;
    const cancel = () => {
      voiceRequest.current?.abort();
      voiceRequest.current = undefined;
      setStartingDictation(false);
      if (localVoiceActive.current) {
        localVoiceActive.current = false;
        setRecordingVoice(false);
        void dictation?.cancel().catch(() => {});
      }
    };
    const onVisibility = () => { if (document.hidden) cancel(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      cancel();
    };
  }, [open, canDictate]);

  useEffect(() => {
    if (!recordingVoice) return;
    const timeout = window.setTimeout(() => {
      localVoiceActive.current = false;
      setRecordingVoice(false);
      void dictation?.cancel().catch(() => {});
      setError("已达到录音时长上限，请重新录制。");
    }, 60_000);
    return () => window.clearTimeout(timeout);
  }, [recordingVoice]);

  function scrollToLatest() {
    const list = scroller.current;
    if (list) list.scrollTop = list.scrollHeight;
    follow.current = true;
    setShowLatest(false);
  }

  useEffect(() => () => earlierRequest.current?.abort(), [open, messageLimit]);

  useEffect(() => {
    const first = latestConversation?.[0];
    if (!first || !latestConversation) return;
    setArchive(previous => previous && {
      ...previous,
      rows: mergeConversation(previous.rows.filter(entry => entry.at < first.at), latestConversation),
    });
  }, [latestConversation]);

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    const list = scroller.current;
    if (!anchor || !list) return;
    list.scrollTop = anchor.top + list.scrollHeight - anchor.height;
    scrollAnchor.current = undefined;
  }, [archive]);

  async function loadEarlier() {
    if (!cursor || remaining <= 0 || earlierRequest.current) return;
    const controller = new AbortController();
    earlierRequest.current = controller;
    setLoadingEarlier(true);
    setEarlierError("");
    try {
      const page = await readEarlierMessages(task.id, cursor, Math.min(CONVERSATION_PAGE_USERS, remaining), controller.signal);
      if (controller.signal.aborted) return;
      const list = scroller.current;
      if (list) scrollAnchor.current = { top: list.scrollTop, height: list.scrollHeight };
      follow.current = false;
      setArchive({ rows: mergeConversation(page.conversation ?? [], conversation), cursor: page.previousCursor, clipped: page.conversationClipped });
    } catch {
      if (!controller.signal.aborted) setEarlierError("暂时无法加载更早的消息。");
    } finally {
      if (earlierRequest.current === controller) {
        earlierRequest.current = undefined;
        setLoadingEarlier(false);
      }
    }
  }

  useLayoutEffect(() => {
    if (open && follow.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [open, history.data, received]);

  useLayoutEffect(() => {
    if (!open || !log.current) return;
    const resize = new ResizeObserver(() => {
      if (follow.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    });
    resize.observe(log.current);
    return () => resize.disconnect();
  }, [open]);

  useLayoutEffect(() => {
    const input = textarea.current;
    if (!open || !input) return;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight + 2}px`;
  }, [open, draft]);

  function updateDraft(value: string) {
    if (draftLocked || !draftReady) return;
    void saveDraft({ text: value, requestId: pendingId });
    setError("");
  }

  async function startDictation() {
    const input = textarea.current;
    if (!dictation || !input || !voiceInput || !canDictate || busy || voiceRequest.current) return;

    const request = new AbortController();
    voiceRequest.current = request;
    localVoiceActive.current = localDictation;
    setStartingDictation(true);
    setRecordingVoice(false);
    setError("");
    // System voice commands can press Enter. Require the send button after starting dictation.
    desktopDictationUsed.current = true;
    input.focus();
    try {
      const result = await dictation.start(voiceInput.provider);
      if (request.signal.aborted || !localDictation) return;
      localVoiceActive.current = result?.recording === true;
      setRecordingVoice(localVoiceActive.current);
      if (result?.text) {
        const { selectionStart, selectionEnd, value } = input;
        updateDraft((value.slice(0, selectionStart) + result.text + value.slice(selectionEnd)).slice(0, MAX_DRAFT_LENGTH));
      }
    } catch (error) {
      if (!request.signal.aborted) {
        localVoiceActive.current = false;
        setRecordingVoice(false);
        if (localDictation) void dictation.cancel().catch(() => {});
        setError(dictationError(error, "无法完成听写。"));
      }
    } finally {
      if (voiceRequest.current === request) {
        voiceRequest.current = undefined;
        setStartingDictation(false);
      }
    }
  }

  async function changePreferences(value: string, strength?: string) {
    if (draftLocked) return;
    setModel(value);
    setEffort(strength ?? "");
    setError("");
    if (!controls?.canChangeModel || controls.modelOnSend || !value) return;
    setChangingModel(true);
    try {
      const result = await selectSessionModel(task.id, value, strength);
      setEffort(result.effort ?? "");
    } catch (err) {
      setModel("");
      setEffort("");
      setError(err instanceof Error ? err.message : "无法修改模型设置。");
    } finally {
      setChangingModel(false);
    }
  }

  async function changeServiceTier(tier: string) {
    setChangingModel(true);
    setError("");
    try {
      const result = await selectSessionServiceTier(task.id, tier);
      setSpeedReceipt({ tier: result.serviceTier, at: Date.now() });
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法修改速度。");
    } finally {
      setChangingModel(false);
    }
  }

  async function addFiles(files: File[]) {
    if (!mode || busy || attaching.current || files.length === 0 || draftLocked) return;
    attaching.current = true;
    setReadingFiles(true);
    setError("");
    const next = [...attachments];
    try {
      for (const file of files) {
        if (next.length >= MAX_ATTACHMENTS) throw new Error("一次最多添加 3 个附件。");
        const attachment = await readDraftAttachment(file, canAttachImages, canAttachFiles);
        const binaryBytes = [...next, attachment].reduce((bytes, entry) => bytes + (entry.kind === "text" ? 0 : entry.size), 0);
        if (binaryBytes > MAX_ATTACHMENT_BYTES) throw new Error("附件总大小最多 8 MiB。");
        next.push(attachment);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法读取所选附件。");
    } finally {
      if (next.length !== attachments.length) {
        pending.current = undefined;
        setAttachments(next);
      }
      attaching.current = false;
      setReadingFiles(false);
      textarea.current?.focus();
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (primaryAction) await sendDraft(primaryAction);
  }

  function showQueueMenu(event: MouseEvent<HTMLElement>, receipt: SessionMessage) {
    event.preventDefault();
    if (queueActionInFlight.current) return;
    const target = event.currentTarget;
    const opener = target instanceof HTMLButtonElement ? target : target.querySelector<HTMLButtonElement>(".chat-queue-actions") ?? undefined;
    const bounds = (opener ?? target).getBoundingClientRect();
    setQueueMenu({ id: receipt.id, opener,
      left: Math.max(6, Math.min(event.clientX || bounds.left, window.innerWidth - 164)),
      top: Math.max(6, Math.min(event.clientY || bounds.bottom, window.innerHeight - 84)),
    });
  }

  async function updateQueuedMessage(receipt: SessionMessage, action: "cancel" | "steer") {
    if (queueActionInFlight.current || (action === "cancel" ? !canCancel(receipt) : !steerTurnId || !canPromote(receipt))) return;
    queueActionInFlight.current = true;
    setQueueMenu(undefined);
    setError("");
    try {
      const result = action === "cancel" ? await cancelQueuedMessage(task.id, receipt.id)
        : await steerQueuedMessage(task.id, receipt.id, steerTurnId!);
      setQueueUpdates(current => new Map(current).set(receipt.id, { fromQueue: receipt.queueId, receipt: result, at: Date.now() }));
      setReceived(current => result.state === "deleted" ? current.filter(item => item.id !== receipt.id)
        : current.map(item => item.id === receipt.id ? { ...item, state: result.state, detail: result.detail } : item));
      if (result.state === "queued" || result.state === "unconfirmed") {
        setError(result.detail ?? (action === "cancel" ? "暂时无法确认是否已取消。" : "暂时无法确认本轮引导。"));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "未收到队列操作回执，请查看会话。");
    } finally {
      queueActionInFlight.current = false;
    }
  }

  async function sendDraft(action: MessageAction) {
    if (sending.current || !(action === primaryAction ? canSubmit : action === "steer" && showSteer && canSend)) return;
    if (action === "steer" ? !steerTurnId && pending.current?.mode !== "steer" : !mode) return;
    const body = pending.current ?? {
      requestId: pendingId ?? crypto.randomUUID(), text: outgoingText, mode: action, images: outgoingImages,
      files: outgoingFiles.length ? outgoingFiles : undefined,
      model: action === "steer" ? undefined : pendingModel || undefined,
      effort: action === "steer" ? undefined : pendingEffort || undefined,
      expectedTurnId: action === "steer" ? steerTurnId : undefined,
    };
    const files = attachments.flatMap(file => file.kind === "image" ? [] : [{ name: file.name, text: file.kind === "text" ? file.text : undefined }]);
    const optimistic: SessionMessage = { id: body.requestId, text: draft.trim(), images: body.images, files, at: Date.now(), state: "sending" };
    sending.current = true;
    setVerifiedMissing("");
    setBusy(true);
    setError("");
    scrollToLatest();
    setReceived(old => [...old.filter(item => item.id !== body.requestId), optimistic].slice(-LOCAL_RECEIPTS));
    try {
      await saveDraft({ text: draft, requestId: body.requestId });
      const result = await sendSessionMessage(task.id, body);
      pending.current = undefined;
      setReceived(old => [...old.filter(item => item.id !== result.id), { ...optimistic, ...result, text: optimistic.text, images: optimistic.images, files }].slice(-LOCAL_RECEIPTS));
      if (result.state !== "rejected") {
        void saveDraft({ text: "" });
        setAttachments([]);
      } else {
        void saveDraft({ text: draft });
        setError(result.detail ?? "发送失败，草稿已保留。");
      }
    } catch (err) {
      if (err instanceof MessageRequestError) {
        pending.current = undefined;
        void saveDraft({ text: draft });
        setReceived(old => old.filter(item => item.id !== body.requestId));
        setError(err.message);
      } else {
        pending.current = body;
        setReceived(old => old.map(item => item.id === body.requestId ? { ...item, state: "unconfirmed" } : item));
        setError("未收到回执，请先核对送达情况。");
      }
    } finally {
      sending.current = false;
      setBusy(false);
      textarea.current?.focus();
    }
  }

  async function verifyDelivery() {
    if (!pendingId || receiptChecking || sending.current || !canConnect) return;
    setReceiptChecking(true);
    try {
      const result = await checkSessionReceipt(task.id, pendingId);
      if (!result) {
        setVerifiedMissing(pendingId);
        setError("暂未找到回执。可以用同一个请求重试。");
        return;
      }
      pending.current = undefined;
      setVerifiedMissing("");
      setReceived(old => {
        const item = old.find(message => message.id === result.id);
        return [...old.filter(message => message.id !== result.id), item
          ? { ...result, text: item.text, images: item.images, files: item.files } : result].slice(-LOCAL_RECEIPTS);
      });
      if (result.state !== "rejected") {
        void saveDraft({ text: "" });
        setAttachments([]);
        setError("");
      } else {
        void saveDraft({ text: draft });
        setError(result.detail ?? "发送失败，草稿已保留。");
      }
    } catch (cause) {
      setError(cause instanceof MessageRequestError ? cause.message : "暂时无法核对回执，请稍后再试。");
    } finally {
      setReceiptChecking(false);
    }
  }

  return (
    <>
      <button type="button" className="card chat-entry" aria-haspopup="dialog" onClick={() => {
        follow.current = true;
        setShowLatest(false);
        setArchive(undefined);
        setEarlierError("");
        setOpen(true);
      }}>
        <MessageSquareText size={16} />
        <span>会话窗口</span>
        {canConnect && <small>支持发送指令</small>}
        <ArrowUpRight size={15} className="chat-entry-arrow" aria-hidden="true" />
      </button>
      {resultLink}
      <ChatWindow open={open} tool={task.tool} title={task.meta?.alias || task.title} onClose={() => setOpen(false)}
        actions={onDelegate && <button type="button" className="icon-btn" title="从此会话派单" aria-label="从聊天窗口派单"
          onClick={onDelegate}><Workflow size={17} /></button>}
        meta={<><StatusPill status={waitingForQuestion ? "needs-you" : task.status} /><span>{TOOL_META[task.tool].name} · {task.surface}</span></>}
        onCancel={event => {
          if (event.target !== event.currentTarget) {
            if (event.target === filePicker.current) pickerSettledAt.current = Date.now();
            return;
          }
          event.preventDefault();
          if (Date.now() - pickerSettledAt.current > 300) setOpen(false);
        }}>
        <div className="chat-history">
          {handoffs && <LeaderTeams leader={task} collab={handoffs.collab} tasks={handoffs.tasks} draft={draft}
            open={t=>{ if (t.id !== task.id) { setOpen(false); handoffs.openTask(t); } }} />}
          <div className="chat-scroll" ref={scroller} tabIndex={0} aria-label="最近对话" onScroll={event => {
            const list = event.currentTarget;
            follow.current = list.scrollHeight - list.scrollTop - list.clientHeight <= 56;
            setShowLatest(!follow.current);
          }}>
            {canLoadEarlier && <div className="chat-earlier">
              <button type="button" className="sync-secondary" disabled={loadingEarlier} onClick={() => void loadEarlier()}>
                {loadingEarlier ? "正在加载…" : "加载更早消息"}
              </button>
              {earlierError && <p className="chat-log-caption" role="alert">{earlierError}</p>}
            </div>}
            {clipped && !canLoadEarlier && <p className="chat-log-caption">部分更早的消息无法从日志读取。</p>}
            {!visible.length && (
              <p className="chat-empty" role="status">
                {history.loading ? "正在读取最近对话…" : history.error || !history.data?.conversation ? "暂时无法读取对话。" : "日志中暂无可显示的对话。"}
              </p>
            )}
            {history.data?.controls?.approvals?.map(approval => <LiveApproval key={approval.id} task={task}
              approval={approval} now={Date.now()} enabled={connected && !readOnly && !history.error} />)}
            <ol className="chat-log" ref={log}>
              {presentationRows(visible).map(row => {
                if ("notes" in row) return <AssistantProcess key={`process:${row.notes[0].id}`} {...row} onArchiveImage={onArchiveImage} />;
                const receipt = row.receipt;
                const menu = receipt && (canPromote(receipt) || canCancel(receipt));
                return <ChatBubble key={row.entry.id} {...row.entry} tool={task.tool} receipt={receipt} onArchiveImage={onArchiveImage}
                  onQueueMenu={menu ? event => showQueueMenu(event, receipt) : undefined} />;
              })}
            </ol>
            {resultLink}
          </div>
          {showLatest && <button type="button" className="chat-jump" onClick={scrollToLatest}><ArrowDown size={14} />回到最新</button>}
        </div>
        <div className="chat-footer">
        {prompt && <SessionQuestion taskId={task.id} prompt={prompt} key={prompt.id} connected={canConnect && !history.error}
          onAnswered={id => setAnswered(current => new Set(current).add(id))} />}
        {canDraft ? (
          <form onSubmit={submit} className="chat-composer" onDragOver={event => {
            if (event.dataTransfer.types.includes("Files")) event.preventDefault();
          }} onDrop={event => {
            if (event.dataTransfer.files.length) {
              event.preventDefault();
              void addFiles(Array.from(event.dataTransfer.files));
            }
          }}>
            <div className="chat-composer-box">
              {!!attachments.length && <ul className="chat-draft-files" aria-label="待发送附件">
                {attachments.map(file => <li key={file.id}>
                  {file.kind === "image" ? <ChatPicture src={file.dataUrl} alt={file.name} compact/> : <FileText size={18} />}
                  <span title={file.name}>{file.name}</span>
                  <button type="button" aria-label={`移除 ${file.name}`} disabled={busy || readingFiles || draftLocked} onClick={() => {
                    pending.current = undefined;
                    setAttachments(current => current.filter(item => item.id !== file.id));
                    setError("");
                  }}><X size={15} /></button>
                </li>)}
              </ul>}
              <textarea ref={textarea} aria-label="给当前会话的指令" placeholder={composerPlaceholder} rows={1} maxLength={MAX_DRAFT_LENGTH}
                readOnly={busy || !draftReady || draftLocked} value={draft} onChange={event => updateDraft(event.target.value)}
                onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
                onPaste={event => {
                  const files = Array.from(event.clipboardData.files);
                  if (!files.length) return;
                  event.preventDefault();
                  const text = event.clipboardData.getData("text/plain");
                  if (text) {
                    const { selectionStart, selectionEnd } = event.currentTarget;
                    updateDraft((draft.slice(0, selectionStart) + text + draft.slice(selectionEnd)).slice(0, MAX_DRAFT_LENGTH));
                  }
                  void addFiles(files);
                }} onKeyDown={event => {
                  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing
                    || composing.current || event.keyCode === 229 || desktopDictationUsed.current) return;
                  event.preventDefault();
                  if (canSubmit && !event.repeat) event.currentTarget.form?.requestSubmit();
                }} />
              <div className="chat-composer-actions">
                <input ref={filePicker} hidden type="file" multiple accept={attachmentAccept(canAttachImages, canAttachFiles)}
                  onChange={event => {
                    pickerSettledAt.current = Date.now();
                    void addFiles(Array.from(event.currentTarget.files ?? []));
                    event.currentTarget.value = "";
                  }} />
                <div className="chat-composer-start">
                  <button type="button" className="chat-attach" aria-label="添加附件" title={canAttachFiles ? "添加文本、文档或图片" : canAttachImages ? "添加图片或文本文件" : "添加文本文件"}
                    disabled={!mode || busy || readingFiles || draftLocked} onClick={() => filePicker.current?.click()}><Plus size={18} aria-hidden="true" /></button>
                  {pendingId && !canRetry && <button type="button" className="chat-steer-action"
                    disabled={!canConnect || busy || receiptChecking} onClick={() => void verifyDelivery()}>{receiptChecking ? "正在核对…" : "核对送达"}</button>}
                  {showSteer && <button type="button" className="chat-steer-action"
                    disabled={!canSend} onClick={() => void sendDraft("steer")}>引导本轮</button>}
                </div>
                <div className="chat-composer-end">
                  {modelControls}
                  {dictation && voiceInput?.provider !== "unsupported" && <button type="button"
                    className={`chat-attach${recordingVoice ? " recording" : ""}`} aria-label={voiceLabel} title={voiceLabel}
                    aria-pressed={localDictation ? recordingVoice : undefined}
                    disabled={!canDictate || busy || startingDictation} onClick={() => void startDictation()}>
                    {recordingVoice ? <Square size={15} aria-hidden="true" /> : <Mic size={17} aria-hidden="true" />}
                  </button>}
                  <button type="submit" className="chat-send"
                    disabled={!canSubmit} aria-label={submitLabel} title={submitLabel}>
                    <ArrowUp size={17} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
            {composerIssue && <p className="chat-error" role="alert">{composerIssue}</p>}
          </form>
        ) : <footer className="chat-readonly chat-composer-actions">
          <span>{readOnly ? "当前入口只提供查看权限。" : history.data?.reason ?? (history.loading ? "正在读取会话的操作能力…" : "当前客户端仅提供会话记录。")}</span>
          <div className="chat-composer-end">{modelControls}</div>
        </footer>}
        </div>
        {queueMenu && queueReceipt && menuOpen && <div role="menu" aria-label="排队消息操作" ref={queueMenuRef}
          className="task-context-menu" style={{ left: queueMenu.left, top: queueMenu.top }} onKeyDown={event => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setQueueMenu(undefined);
              queueMenu.opener?.focus({ preventScroll: true });
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const buttons = [...event.currentTarget.querySelectorAll("button")];
              (buttons.find(button => button !== document.activeElement) ?? buttons[0])?.focus({ preventScroll: true });
            }
          }}>
          {canPromote(queueReceipt) && <button type="button" role="menuitem"
            onClick={() => void updateQueuedMessage(queueReceipt, "steer")}>立即引导</button>}
          {canCancel(queueReceipt) && <button type="button" role="menuitem"
            onClick={() => void updateQueuedMessage(queueReceipt, "cancel")}>取消排队</button>}
        </div>}
      </ChatWindow>
      {showHandoffs && handoffs && <SessionHandoffs context={handoffs} items={outgoing} draft={draft}
        onClose={() => setShowHandoffs(false)} onQuote={canDraft && draftReady && !pendingId && !busy && !recordingVoice && !startingDictation ?
          value => {
            updateDraft(value);
            follow.current = true;
            setShowHandoffs(false);
            setOpen(true);
            requestAnimationFrame(() => textarea.current?.focus());
          } : undefined} />}
    </>
  );
}
