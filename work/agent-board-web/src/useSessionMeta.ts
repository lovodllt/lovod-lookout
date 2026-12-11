import { useMemo, useState } from "react";
import { DEMO, patchSessionMeta } from "./api";
import { applyMetaPatch, mergeMeta } from "./logic/meta";
import type { BoardCapabilities, SessionMeta, Task } from "./types";

const DEMO_META: Record<string, SessionMeta> = {
  "codex:demo-align": { pinned: true, tags: ["rgbd", "回归"], updatedAt: 1 },
  "claude:demo-approve": { tags: ["配置"], updatedAt: 1 },
  "gemini:demo-survey": { alias: "开源看板调研（第二轮）", tags: ["调研"], updatedAt: 1 },
};

const demoKey = "lookout-session-meta-demo";
export type MetaStore = ReturnType<typeof useSessionMeta>;

export function useSessionMeta(tasks?: Task[], capabilities?: BoardCapabilities) {
  const [saved, setSaved] = useState<Record<string, SessionMeta>>(() => {
    if (DEMO) {
      try { return JSON.parse(localStorage.getItem(demoKey) ?? "null") ?? DEMO_META; }
      catch { return DEMO_META; }
    }
    return {};
  });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const synced = !!capabilities?.sessionMeta && !DEMO;
  // Use the server clock from the PATCH receipt until the next snapshot catches up.
  const merged = useMemo(() => (tasks ?? []).map(task => {
    const receipt = saved[task.id];
    return receipt ? { ...task, meta: mergeMeta(task.meta, receipt) } : task;
  }), [tasks, saved]);
  const allTags = useMemo(() => Array.from(new Set(merged.flatMap(t => t.meta?.tags ?? []))), [merged]);

  async function update(task: Task, patch: Partial<SessionMeta>) {
    if (saving || !(synced || DEMO)) return false;
    setSaving(true);
    setError("");
    try {
      const next = DEMO ? applyMetaPatch(task.meta ?? {}, patch, Date.now()) : (await patchSessionMeta(task.id, patch)).meta;
      if (!next?.updatedAt) throw new Error("未收到保存回执。");
      const latest = { ...saved, [task.id]: next };
      if (DEMO) localStorage.setItem(demoKey, JSON.stringify(latest));
      setSaved(latest);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
      return false;
    } finally { setSaving(false); }
  }

  return { tasks: merged, allTags, synced, update, saving, error, clearError: () => setError("") };
}
