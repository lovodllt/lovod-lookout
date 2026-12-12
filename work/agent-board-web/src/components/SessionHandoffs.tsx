import { useState } from "react";
import { ChevronRight, Quote, Workflow } from "lucide-react";
import { ago } from "../format";
import { appendHandoffResult, DELEGATION_LABEL, leaderDraft, qualifiedId } from "../logic/delegation";
import { titleOf } from "../logic/workspace";
import type { Collaboration } from "../store";
import type { Delegation, Task } from "../types";
import { MAX_DRAFT_LENGTH } from "./chatDraft";
import { DelegationCard } from "./DelegationView";
import { Modal } from "./Modal";

export type HandoffContext = { collab: Collaboration; tasks: Task[]; openTask: (task: Task) => void };

export function HandoffLink({ items, show }: { items: Delegation[]; show: () => void }) {
  const item = items[0];
  if (!item) return null;
  const reviews = items.filter(i => i.status === "delivered").length;
  const preview = item.status === "delivered" || item.status === "verified" ? item.deliverable : item.instruction;
  return <button type="button" className="handoff-link" onClick={show} aria-haspopup="dialog" aria-label="查看本会话的协作单">
    <Workflow size={16} />
    <span>
      <strong>{reviews ? "协作结果 · " + reviews + " 项待验收" : "协作单 · " + items.length + " 项"}
        <small>{item.delivery === "queued" && item.status === "accepted" ? "已排队" :
          reviews ? ago(item.updatedAt, Date.now()) : DELEGATION_LABEL[item.status]}</small>
      </strong>
      <span>{item.title} · {preview}</span>
    </span>
    <ChevronRight size={15} />
  </button>;
}

export function SessionHandoffs({ context, items, draft, onQuote, onClose }: {
  context: HandoffContext; items: Delegation[]; draft: string; onQuote?: (text: string) => void; onClose: () => void;
}) {
  const { tasks, collab, openTask } = context;
  const byKey = new Map(tasks.map(t => [qualifiedId(t), t]));
  const [checked, setChecked] = useState<Record<string, number>>({});
  const results = items.filter(i => i.deliverable && (i.status === "delivered" || i.status === "verified"));
  const selected = results.filter(i => checked[i.id] === i.revision);
  const combined = leaderDraft(draft, selected);
  const batch = !!onQuote && results.length > 1;
  return <Modal title="领导者 · 协作结果" icon={<Workflow size={16} />} className="handoff-dialog" onClose={onClose}>
    <div className="collaboration handoff-list">
      <p className="api-note">验收只更新协作状态。引用会把结果追加到输入框，由你确认后发送。</p>
      {batch && <div className="handoff-summary">
        <span className={combined.length > MAX_DRAFT_LENGTH ? "c-failed" : "api-note"}>已选 {selected.length} 项 · 草稿 {combined.length} / {MAX_DRAFT_LENGTH} 字</span>
        <button type="button" className="pick-next" disabled={combined === draft || combined.length > MAX_DRAFT_LENGTH}
          onClick={() => onQuote?.(combined)}><Quote size={14} />汇总到输入框</button>
      </div>}
      {!items.length && <p>当前没有跟踪中的协作单。</p>}
      {items.map(item => {
        const next = appendHandoffResult(draft, item);
        const over = next.length > MAX_DRAFT_LENGTH;
        return <section key={item.id}>
          <DelegationCard item={item} tasks={byKey} now={Date.now()} titleOf={titleOf}
            act={collab.act} enabled={collab.enabled} onOpen={id => {
              const target = tasks.find(t => t.id === id);
              if (target) { onClose(); openTask(target); }
            }} />
          {onQuote && results.includes(item) && <div className="handoff-actions">
            {batch && <label><input type="checkbox" checked={checked[item.id] === item.revision}
              onChange={event => setChecked({ ...checked, [item.id]: event.target.checked ? item.revision : -1 })} />加入汇总</label>}
            <button type="button" className="pick-link" disabled={next === draft || over} onClick={() => onQuote(next)}>
              <Quote size={14} />{over ? "草稿长度不足，请先整理输入框" : next === draft ? "已引用" : "引用到输入框"}
            </button>
          </div>}
        </section>;
      })}
    </div>
  </Modal>;
}
