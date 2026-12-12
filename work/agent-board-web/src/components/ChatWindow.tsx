import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { ChevronDown, X, Zap } from "lucide-react";
import type { SessionModel, ToolId } from "../types";
import { ToolMark } from "./ui";

export function ChatWindow({ open, tool, title, meta, actions, children, onClose, onCancel, closeDisabled }: {
  actions?: ReactNode;
  open: boolean; tool: ToolId; title: string; meta?: ReactNode; children: ReactNode;
  onClose: () => void; onCancel?: (event: SyntheticEvent<HTMLDialogElement>) => void; closeDisabled?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (open && panel && !panel.open) panel.showModal();
    if (!open && panel?.open) panel.close();
  }, [open]);

  return <dialog className="chat-window" ref={dialog} aria-labelledby={titleId} onCancel={event => {
    if (onCancel) { onCancel(event); return; }
    event.preventDefault();
    if (!closeDisabled) onClose();
  }} onClose={event => { if (!event.currentTarget.open) onClose(); }}>
    {open && <div className="chat-shell">
      <header className="chat-header">
        <ToolMark tool={tool} size={36} />
        <div className="chat-heading">
          <h2 id={titleId} title={title}>{title}</h2>
          {meta && <div>{meta}</div>}
        </div>
        {actions}
        <button type="button" className="icon-btn chat-close" aria-label="关闭会话窗口" disabled={closeDisabled} onClick={onClose}><X size={19} /></button>
      </header>
      {children}
    </div>}
  </dialog>;
}

const effortLabels: Record<string, string> = { none: "无", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" };
const effortName = (effort: string) => effortLabels[effort] ?? effort;
const speedLabels = new Map([["default", "标准"], ["priority", "快速"], ["ultrafast", "极速"]]);

export function ChatSelect({ label, hideLabel, value, disabled, onChange, children }: {
  label: string; hideLabel?: boolean; value: string; disabled?: boolean; onChange: (value: string) => void; children: ReactNode;
}) {
  return <label className="chat-config-field">
    {!hideLabel && <span>{label}</span>}
    <span className="chat-config-select">
      <select aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>{children}</select>
      <ChevronDown size={13} aria-hidden="true" />
    </span>
  </label>;
}

export function ModelControls({ models, model, effort, serviceTier, onServiceTier, disabled, readOnly, onModel, onEffort, defaults, emptyLabel, recent, note }: {
  models: SessionModel[]; model: string; effort: string; disabled?: boolean; defaults?: boolean; emptyLabel?: string;
  serviceTier?: string; onServiceTier?: (tier: string) => void;
  recent?: boolean; readOnly?: boolean; note?: string;
  onModel: (model: string) => void; onEffort: (effort: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const optionsId = useId();
  const selected = models.find(item => item.id === model);
  const efforts = selected?.efforts ?? [];
  const modelName = selected?.name ?? (model || emptyLabel || "选择模型");
  const strength = effort && effortName(effort);
  const tiers = selected?.serviceTiers ?? [];
  const speedName = (id: string) => speedLabels.get(id) ?? tiers.find(tier => tier.id === id)?.name ?? id;
  const showSpeed = serviceTier !== undefined;
  const speed = showSpeed ? speedName(serviceTier) : undefined;
  const controlsLabel = showSpeed ? "模型、思考强度和速度" : "模型和思考强度";
  useEffect(() => {
    if (!open) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  return <div className="chat-model-picker" ref={picker} onBlur={event => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (!open || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    trigger.current?.focus();
  }}>
    <button type="button" className="chat-model-trigger" ref={trigger} aria-label={controlsLabel}
      aria-expanded={open} aria-controls={open ? optionsId : undefined} disabled={disabled || (!readOnly && !models.length && !showSpeed)}
      title={[recent && "最近使用", modelName, strength, speed].filter(Boolean).join(" · ")} onClick={() => setOpen(value => !value)}>
      <span>{modelName}</span>
      {strength && <span className="chat-model-strength">{strength}</span>}
      {(serviceTier === "priority" || serviceTier === "ultrafast") && <Zap size={13} aria-hidden="true" />}
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    {open && <div className="chat-model-options" id={optionsId} role="group" aria-label={controlsLabel + "设置"}>
      <ChatSelect label="模型" value={model} disabled={disabled || readOnly || !models.length} onChange={onModel}>
        {(defaults || !model) && <option value="">{emptyLabel ?? "默认模型"}</option>}
        {model && !selected && <option value={model}>{model}</option>}
        {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </ChatSelect>
      <ChatSelect label="思考强度" value={effort} disabled={disabled || readOnly || !efforts.length} onChange={onEffort}>
        <option value="" disabled={!defaults && efforts.length > 0}>
          {emptyLabel ?? (selected?.defaultEffort ? `默认（${effortName(selected.defaultEffort)}）` : "默认")}
        </option>
        {effort && !efforts.includes(effort) && <option value={effort} disabled>{effortName(effort)}</option>}
        {efforts.map(item => <option key={item} value={item}>{effortName(item)}</option>)}
      </ChatSelect>
      {showSpeed && <ChatSelect label="速度" value={serviceTier} disabled={disabled || !onServiceTier || (!tiers.length && serviceTier === "default")}
        onChange={tier => onServiceTier?.(tier)}>
        <option value="default">标准</option>
        {serviceTier !== "default" && !tiers.some(tier => tier.id === serviceTier) && <option value={serviceTier} disabled>{speed}</option>}
        {tiers.map(tier => <option key={tier.id} value={tier.id}>{speedName(tier.id)}</option>)}
      </ChatSelect>}
      {recent && <span className="chat-model-caption">最近使用</span>}
      {note && <span className="chat-model-caption">{note}</span>}
    </div>}
  </div>;
}
