import { useEffect, useRef, useState } from "react";
import { createDelegation, DEMO, updateDelegation, useDelegationList, useTeamList, type DelegationAction, type DelegationDraft } from "./api";
import type { BoardCapabilities } from "./types";
import type { TeamScope } from "../../agent-board-preview/teamTypes";
import { demoDelegations } from "./mock";
import type { ApprovalDecision, Delegation, DelegationStatus, Task } from "./types";

export type ApprovalState = { decision: ApprovalDecision; state: "sending" | "resolved" | "unconfirmed" | "failed"; detail?: string };
const demoKey = "lookout-collaboration-preview-v1";
function samples() {
  try {
    const items = JSON.parse(localStorage.getItem(demoKey) ?? "null");
    if (Array.isArray(items)) return items as Delegation[];
  } catch { /* Reset invalid preview data. */ }
  return demoDelegations();
}

export function useDelegations(enabled: boolean, active: boolean, capabilities?: BoardCapabilities) {
  const scopes: TeamScope[] = [];
  if (DEMO || capabilities?.teams) scopes.push("board");
  if (capabilities?.localTeams) scopes.push("desktop");
  const desktop = useTeamList("desktop", active && scopes.includes("desktop"));
  const board = useTeamList("board", active && scopes.includes("board"));
  const [manual, setManual] = useState(false);
  const teams = {
    scopes, manual, setManual,
    shared: (scope: TeamScope) => DEMO || (scope === "desktop" ? desktop : board).data?.sharedWorkspace === true,
    bindings: (scope: TeamScope) => DEMO || (scope === "desktop" ? desktop : board).data?.bindings === true,
    supports: (scope: TeamScope) => DEMO || (scope === "desktop" ? desktop : board).data?.coordination === 1,
    refresh() { desktop.retry(); board.retry(); },
    error: desktop.error || board.error, loading: desktop.loading || board.loading,
    projects: scopes.flatMap(scope => ((scope === "desktop" ? desktop : board).data?.projects ?? [])
      .map(p => ({ ...p, scope }))).sort((a,b) => b.updatedAt - a.updatedAt),
  };
  const remote = useDelegationList(enabled && active && !DEMO);
  const [items, setItems] = useState<Delegation[]>(() => DEMO ? samples() : []);
  const [storageError, setStorageError] = useState(false);
  const busy = useRef(new Set<string>());
  const [syncIssue, setSyncIssue] = useState("");
  useEffect(() => {
    if (DEMO) {
      try { localStorage.setItem(demoKey, JSON.stringify(items)); setStorageError(false); }
      catch { setStorageError(true); }
    }
  }, [items]);

  useEffect(() => {
    const data = remote.data;
    if (!data) return;
    setItems(previous => {
      const known = new Map(previous.map(d => [d.id, d]));
      return data.items.map(item => {
        const current = known.get(item.id);
        return current && current.revision > item.revision ? current : item;
      });
    });
  }, [remote.data]);

  function merge(row: Delegation) {
    setItems(current => current.some(item => item.id === row.id && item.revision > row.revision)
      ? current : [row, ...current.filter(item => item.id !== row.id)]);
    if (!DEMO) remote.retry();
  }
  async function create(input: DelegationDraft, from: Task, to: Task) {
    if (!enabled) throw new Error("协作接口暂时不可用。");
    if (!input.fromTaskId || input.fromTaskId === input.toTaskId) throw new Error("请选择不同的领导者和成员会话。");
    if (!DEMO) {
      const saved = await createDelegation(input);
      merge(saved);
      return saved;
    }
    const at = Date.now();
    const saved: Delegation = { ...input, id: input.requestId, fromTool: from.tool, fromTitle: from.title, toTool: to.tool, toTitle: to.title,
      toDevice: to.deviceName, status: "pending", createdAt: at, updatedAt: at, local: true, revision: 1,
      events: [{ at, status: "pending", note: "已保存演示协作单" }] };
    merge(saved);
    return saved;
  }
  async function act(item: Delegation, action: DelegationAction, note?: string) {
    if (!enabled || busy.current.has(item.id)) throw new Error("稍后重试，当前操作尚未完成。");
    busy.current.add(item.id);
    try {
      let updated: Delegation;
      if (!DEMO) {
        updated = await updateDelegation(item, action, note);
      } else {
        const at = Date.now();
        const statuses: Record<DelegationAction, DelegationStatus> = {
          dispatch: "working", check: "delivered", deliver: "delivered", reject: "rejected", verify: "verified", cancel: "cancelled",
        };
        const status = statuses[action];
        updated = { ...item, status, revision: item.revision + 1, updatedAt: at,
          reviewNote: action === "reject" ? note : item.reviewNote,
          deliverable: action === "deliver" ? note : action === "check" ? "模拟执行完成，等待验收。" : action === "dispatch" ? undefined : item.deliverable,
          events: [...item.events ?? [], { at, status, note: "本机演示" }] };
      }
      if (updated.revision !== item.revision) merge(updated);
      setSyncIssue("");
      return updated;
    } catch (e) {
      remote.retry();
      throw e;
    } finally { busy.current.delete(item.id); }
  }

  // Check one outstanding receipt per interval. No dispatch is ever triggered by polling.
  const next = useRef(0);
  const check = useRef(() => {});
  check.current = () => {
    const outstanding = items.filter(d => (d.status === "accepted" || d.status === "working") && d.receiptId);
    if (!outstanding.length || document.hidden || busy.current.size) return;
    const item = outstanding[next.current++ % outstanding.length];
    void act(item, "check").catch(() => setSyncIssue("部分回执暂未更新，可手动核对。"));
  };
  useEffect(() => {
    if (!enabled || !active || DEMO) return;
    const timer = window.setInterval(() => check.current(), 12_000);
    return () => window.clearInterval(timer);
  }, [enabled, active]);

  return { items, create, act, enabled, teams, loading: remote.loading, retry: remote.retry,
    error: remote.error || (storageError ? "演示操作只在本次打开期间有效。" : syncIssue) };
}
export type Collaboration = ReturnType<typeof useDelegations>;
