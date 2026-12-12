import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Check, Mic, Monitor, Moon, Settings2, Sun, X } from "lucide-react";
import { dictation, dictationError, type DictationStatus } from "../dictation";
import { accents, type Accent, type useAppearance } from "../useAppearance";
import { ANDROID } from "../boardTransport";
import type { NotificationStatus } from "../sessionNotifications";
import { defaultNoticePreferences, type NoticePreferences } from "../../../agent-board-desktop/sessionNotices.mjs";
import {
  DEFAULT_SESSION_PREFERENCES, MAX_HISTORY_DAYS, MAX_TIMELINE_KIB, MIN_TIMELINE_KIB,
  validHistoryDays, validTimelineLength, validUserMessageLimit, type SessionPreferences,
} from "../sessionPreferences";

const dictationNotes: Record<DictationStatus["provider"], { available: string; unavailable: string }> = {
  windows: { available: "使用 Windows 11 语音键入，需要联网。", unavailable: "当前设备无法启动 Windows 11 语音键入。" },
  myna: { available: "使用当前桌面的 Myna，点麦克风开始或结束听写。", unavailable: "未检测到正在运行的 Myna 或本地离线听写引擎。" },
  local: { available: "使用本机离线识别。点击麦克风开始录音，再点一次转写到草稿。单次录音最多 60 秒。", unavailable: "本机离线听写引擎暂不可用。" },
  unsupported: { available: "", unavailable: "当前平台未提供可调用的系统听写。" },
};

function AppearanceSettings({ theme, mode, setMode, accent, setAccent, saveFailed }: ReturnType<typeof useAppearance>) {
  return <div className="api-form appearance-settings">
    <strong>显示模式</strong>
    <div className="appearance-options" role="group" aria-label="显示模式">
      {([["light", "浅色", Sun], ["dark", "深色", Moon], ["system", "跟随系统", Monitor]] as const).map(([key, label, Icon]) =>
        <button key={key} type="button" aria-pressed={mode === key} onClick={() => setMode(key)}>
          <Icon size={17} aria-hidden />{label}
        </button>)}
    </div>
    <strong>强调色</strong>
    <div className="appearance-options" role="group" aria-label="强调色">
      {(Object.keys(accents) as Accent[]).map(key =>
        <button key={key} type="button" aria-pressed={accent === key} onClick={() => setAccent(key)}>
          <span className="swatch" data-accent={key} aria-hidden>{accent === key && <Check size={13} strokeWidth={3} />}</span>
          {accents[key]}
        </button>)}
    </div>
    <p className="api-note" role="status">{saveFailed ? "当前无法保存外观设置，刷新后可能恢复默认。" :
      `当前为${theme === "dark" ? "深色" : "浅色"}模式，外观设置仅保存在此客户端。`}</p>
  </div>;
}

export function SessionSettings({ appearance, preferences, voiceInput, voiceStatusError, onVoiceToggle, onSave, onClose,
  notifications, notificationsError, onNotificationChange }: {
  appearance: ReturnType<typeof useAppearance>;
  preferences: SessionPreferences; onSave: (value: SessionPreferences) => void; onClose: () => void;
  voiceInput?: DictationStatus; voiceStatusError: boolean; onVoiceToggle: (enabled: boolean) => Promise<void>;
  notifications?: NotificationStatus; notificationsError: boolean;
  onNotificationChange: (value: NoticePreferences, requestPermission: boolean) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [days, setDays] = useState(String(preferences.historyDays));
  const [all, setAll] = useState(preferences.userMessageLimit === "all");
  const [count, setCount] = useState(String(preferences.userMessageLimit === "all"
    ? DEFAULT_SESSION_PREFERENCES.userMessageLimit : preferences.userMessageLimit));
  const [timeline, setTimeline] = useState(String(preferences.timelineKiB));
  const [error, setError] = useState("");
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [voiceError, setVoiceError] = useState("");
  const [section, setSection] = useState<"session" | "notifications" | "appearance">("session");
  const [noticeSaving, setNoticeSaving] = useState(false);
  const [noticeError, setNoticeError] = useState("");
  const notice = notifications?.preferences ?? defaultNoticePreferences;

  useEffect(() => {
    const panel = dialog.current;
    if (panel && !panel.open) panel.showModal();
  }, []);

  async function toggleVoice(enabled: boolean) {
    setVoiceSaving(true);
    setVoiceError("");
    try { await onVoiceToggle(enabled); }
    catch (error) { setVoiceError(dictationError(error, "无法更改麦克风设置。")); }
    finally { setVoiceSaving(false); }
  }

  async function toggleNotice(key: keyof NoticePreferences, checked: boolean) {
    setNoticeSaving(true);
    setNoticeError("");
    try { await onNotificationChange({ ...notice, [key]: checked }, key === "enabled" && checked); }
    catch (error) { setNoticeError(error instanceof Error ? error.message : "无法保存提醒设置。"); }
    finally { setNoticeSaving(false); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const historyDays = Number(days);
    const userMessageLimit = all ? "all" : Number(count);
    const timelineKiB = Number(timeline);
    if (!validHistoryDays(historyDays) || !validUserMessageLimit(userMessageLimit) || !validTimelineLength(timelineKiB)) return;
    try { onSave({ historyDays, userMessageLimit, timelineKiB }); }
    catch { setError("无法在当前客户端保存设置。"); }
  }

  return <dialog ref={dialog} className="api-dialog session-settings" aria-labelledby={id} onClose={onClose}>
    <div className="api-dialog-head">
      <span className="toolmark tm-all" aria-hidden="true"><Settings2 size={16} /></span>
      <h2 id={id}>设置</h2>
      <button type="button" className="icon-btn" onClick={() => dialog.current?.close()} aria-label="关闭设置"><X size={17} /></button>
    </div>
    <div className="settings-sections" role="group" aria-label="设置分类">
      <button type="button" aria-pressed={section === "session"} onClick={() => setSection("session")}>会话</button>
      <button type="button" aria-pressed={section === "notifications"} onClick={() => setSection("notifications")}>提醒</button>
      <button type="button" aria-pressed={section === "appearance"} onClick={() => setSection("appearance")}>外观</button>
    </div>
    {section === "appearance" && <AppearanceSettings {...appearance} />}
    {section === "session" && <form className="api-form" onSubmit={save}>
      {dictation && <>
        <label className="session-voice-toggle">
          <Mic size={16} aria-hidden="true" />
          <span>启用麦克风输入</span>
          <input type="checkbox" aria-describedby={`${id}-voice-note`} checked={voiceInput?.enabled ?? false}
            disabled={voiceSaving || voiceStatusError || (!voiceInput?.available && !voiceInput?.enabled)}
            onChange={event => void toggleVoice(event.target.checked)} />
        </label>
        <p id={`${id}-voice-note`} className="api-note">{voiceStatusError ? "无法读取系统语音识别状态，请重新打开会话设置。"
          : voiceInput ? dictationNotes[voiceInput.provider][voiceInput.available ? "available" : "unavailable"]
          : "正在读取本机的听写支持…"}</p>
        {voiceError && <p className="api-result" role="alert">{voiceError}</p>}
      </>}
      <label className="api-field">
        <span>会话保留时间（天）</span>
        <input type="number" inputMode="numeric" min={1} max={MAX_HISTORY_DAYS} step={1} required value={days}
          onChange={e => setDays(e.target.value)} />
      </label>
      <p className="api-note">工作中和待处理的会话始终显示。</p>
      <label className="api-field">
        <span>会话消息上限</span>
        <select value={all ? "all" : "count"} onChange={e => setAll(e.target.value === "all")}>
          <option value="count">指定条数</option>
          <option value="all">全部</option>
        </select>
      </label>
      {!all && <label className="api-field">
        <span>最近用户消息数</span>
        <input type="number" inputMode="numeric" min={1} max={Number.MAX_SAFE_INTEGER} step={1} required value={count}
          onChange={e => setCount(e.target.value)} />
      </label>}
      <p className="api-note">按你发出的消息计数，保留对应的 AI 回复和附件。</p>
      <label className="api-field">
        <span>执行记录总长度（KiB）</span>
        <input type="number" inputMode="numeric" min={MIN_TIMELINE_KIB} max={MAX_TIMELINE_KIB} step={1} required
          value={timeline} onChange={e => setTimeline(e.target.value)} />
      </label>
      <p className="api-note">包括命令和输出，达到上限后保留最新的记录。</p>
      {error && <p className="api-result" role="alert">{error}</p>}
      <div className="api-actions"><button type="submit" className="api-primary">保存设置</button></div>
    </form>}
    {section === "notifications" && <div className="api-form notice-settings">
      <label className="notice-setting-row">
        <span>启用系统提醒</span>
        <input type="checkbox" role="switch" checked={notice.enabled} disabled={!notifications?.available || notificationsError || noticeSaving}
          onChange={event => void toggleNotice("enabled", event.target.checked)} />
      </label>
      <fieldset disabled={!notice.enabled || !notifications?.available || notificationsError || noticeSaving} aria-label="提醒类型">
        <label className="notice-setting-row">
          <span>提问时提醒</span>
          <input type="checkbox" role="switch" checked={notice.question} onChange={event => void toggleNotice("question", event.target.checked)} />
        </label>
        <label className="notice-setting-row">
          <span>本轮完成时提醒</span>
          <input type="checkbox" role="switch" checked={notice.completed} onChange={event => void toggleNotice("completed", event.target.checked)} />
        </label>
      </fieldset>
      <p className="api-note">{notificationsError ? "无法读取提醒设置，请重新打开设置。"
        : !notifications ? "正在读取提醒设置…"
        : !notifications.available ? "当前客户端不支持系统通知。"
        : ANDROID ? "前台只刷新。后台监听时约每 10 秒检查，状态栏会显示运行图标。监听停止后由安卓定期检查。"
        : "看板在前台时只刷新。切到其他窗口或缩到托盘后，待回答的问题和本轮完成会标在应用图标上。"}</p>
      {notifications?.permissionBlocked && <p className="api-result" role="alert">系统通知已关闭，请在安卓系统设置中允许通知。</p>}
      {noticeError && <p className="api-result" role="alert">{noticeError}</p>}
    </div>}
  </dialog>;
}
