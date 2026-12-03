import { useEffect } from "react";
import { Capacitor, registerPlugin } from "@capacitor/core";
import {
  defaultNoticePreferences, noticePreferences, type NoticePreferences,
} from "../../agent-board-desktop/sessionNotices.mjs";
import { ANDROID, savedSyncAddress } from "./boardTransport";
import type { Snapshot } from "./types";

export type NotificationStatus = {
  available: boolean;
  preferences?: NoticePreferences;
  permissionBlocked?: boolean;
};

declare global {
  interface Window {
    lookoutNotices?: {
      read(): Promise<NotificationStatus>;
      save(value: NoticePreferences): Promise<NotificationStatus>;
      onOpen(listener: (taskId: string) => void): () => void;
    };
  }
}

const nativeNotices = registerPlugin<{
  status(): Promise<{ granted: boolean }>;
  request(): Promise<{ granted: boolean }>;
  configure(options: NoticePreferences & { origin: string }): Promise<void>;
  observe(options: { origin: string; generatedAt: number; tasks: unknown[] }): Promise<void>;
}>("LookoutNotifications");
const preferenceKey = "lookout-notification-preferences";
const androidNotices = ANDROID && Capacitor.isPluginAvailable("LookoutNotifications");

export async function readNotifications(): Promise<NotificationStatus> {
  if (window.lookoutNotices) return window.lookoutNotices.read();
  if (!androidNotices) return { available: false };
  let preferences = defaultNoticePreferences;
  try { preferences = noticePreferences(JSON.parse(localStorage.getItem(preferenceKey) ?? "null")); }
  catch { /* Recover with defaults if storage is unreadable. */ }
  await nativeNotices.configure({ ...preferences, origin: savedSyncAddress() });
  return { available: true, preferences, permissionBlocked: preferences.enabled && !(await nativeNotices.status()).granted };
}

export async function saveNotifications(preferences: NoticePreferences, requestPermission: boolean): Promise<NotificationStatus> {
  if (window.lookoutNotices) return window.lookoutNotices.save(preferences);
  if (!androidNotices) throw new Error("当前客户端不支持系统通知。");
  if (requestPermission && !(await nativeNotices.request()).granted) {
    throw new Error("请在安卓系统设置中允许 LOVOD-Lookout 发送通知。");
  }
  await nativeNotices.configure({ ...preferences, origin: savedSyncAddress() });
  localStorage.setItem(preferenceKey, JSON.stringify(preferences));
  return { available: true, preferences, permissionBlocked: preferences.enabled && !(await nativeNotices.status()).granted };
}

export function useAndroidNotices(snapshot: Snapshot | undefined, status: NotificationStatus | undefined) {
  useEffect(() => {
    if (!androidNotices || !snapshot || !status?.preferences?.enabled || status.permissionBlocked) return;
    const tasks = snapshot.tasks.map(({ id, title, deviceId, deviceOnline, questionKey, statusSince, waiting, turn, turnOutcome, messageAt }) => ({
      id, title, deviceId, deviceOnline, questionKey, statusSince, waiting: waiting && { reason: waiting.reason }, turnOutcome, messageAt,
      turn: turn && { endedAt: turn.endedAt },
    }));
    void nativeNotices.observe({ origin: savedSyncAddress(), generatedAt: snapshot.generatedAt, tasks }).catch(() => {});
  }, [snapshot, status]);
}
