import { useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

/** 统一的模态框外壳：与 API 接入、设置、设备管理共用 .api-dialog 样式。 */
export function Modal({ title, icon, onClose, children, className = "", wide }: {
  title: string; icon?: ReactNode; onClose: () => void; children: ReactNode; className?: string; wide?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (panel && !panel.open) panel.showModal();
  }, []);
  return (
    <dialog ref={dialog} className={`api-dialog${wide ? " modal-wide" : ""} ${className}`} aria-label={title}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <header className="api-dialog-head">
        {icon && <span className="toolmark tm-all">{icon}</span>}
        <h2>{title}</h2>
        <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}><X size={17} /></button>
      </header>
      {children}
    </dialog>
  );
}
