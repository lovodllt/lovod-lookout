import { useEffect, useState } from "react";
import { ANDROID, savedSyncAddress } from "./boardTransport";

type Draft = { text: string; requestId?: string };
const emptyDraft: Draft = { text: "" };

declare global {
  interface Window {
    lookoutDrafts?: { read(id: string): Promise<Draft>; save(id: string, value: Draft): Promise<void> };
  }
}

export function useSessionDraft(id: string) {
  const desktop = window.lookoutDrafts;
  const key = "lookout-draft:" + JSON.stringify([ANDROID ? savedSyncAddress() : location.origin, id]);
  const [value, setValue] = useState<Draft>(() => {
    if (desktop) return emptyDraft;
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "null");
      return saved && typeof saved.text === "string" ? saved : emptyDraft;
    } catch { return emptyDraft; }
  });
  const [ready, setReady] = useState(!desktop);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void desktop.read(id).then(saved => { if (active) setValue(saved); },
      () => { if (active) setFailed(true); }).finally(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, [desktop, id]);

  async function save(next: Draft) {
    setValue(next);
    try {
      if (desktop) await desktop.save(id, next);
      else if (next.text || next.requestId) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      setFailed(false);
    } catch { setFailed(true); }
  }
  return { value, ready, failed, save };
}
