import { useEffect, useRef, useState } from "react";
import { Copy, Download, Link2, Monitor, X } from "lucide-react";
import { createDevicePairing, readSyncInfo, removeSyncDevice } from "../api";
import { ANDROID, boardDownloadUrl } from "../boardTransport";
import { ago } from "../format";
import type { SyncDevice } from "../types";

export function SyncDevices({ devices, now, onClose }: { devices: SyncDevice[]; now: number; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [info, setInfo] = useState<{ url: string; bundle?: string }>();
  const [pair, setPair] = useState<{ code: string; expiresAt: number; url: string; existing: string[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
    const controller = new AbortController();
    readSyncInfo(controller.signal).then(setInfo, () => {
      if (!controller.signal.aborted) setError("暂时无法读取同步入口。");
    });
    return () => controller.abort();
  }, []);

  async function copy(value: string, key: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
    } catch { setError("无法使用剪贴板，可选中文字复制。"); }
  }

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    setCopied("");
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : "同步操作失败。"); }
    finally { setBusy(false); }
  }

  const activePair = pair && pair.expiresAt > now && devices.every(device => pair.existing.includes(device.id)) ? pair : undefined;
  const command = activePair ? `npm --prefix work/agent-board-preview ci\nnpm --prefix work/agent-board-preview run sync:agent -- ${activePair.url} ${activePair.code}` : "";
  return <dialog ref={dialog} className="api-dialog sync-device-dialog" aria-labelledby="sync-device-title" onClose={onClose}>
    <header className="api-dialog-head">
      <Monitor size={19} /><h2 id="sync-device-title">设备管理</h2>
      <button type="button" className="icon-btn" onClick={() => dialog.current?.close()} aria-label="关闭设备管理"><X size={18} /></button>
    </header>
    <div className="sync-device-content">
      {info?.url && <div className="sync-address">
        <div><strong>手机访问地址</strong><code>{info.url}</code></div>
        <button type="button" className="icon-btn" title={copied === "url" ? "已复制" : "复制地址"} aria-label="复制地址" onClick={() => void copy(info.url, "url")}><Copy size={15} /></button>
      </div>}
      <ul className="sync-devices">
        {devices.map(device => <li key={device.id}>
          <span className={`sync-led${device.online ? " on" : ""}`} aria-hidden="true" />
          <div><strong>{device.name}</strong><small>{device.online ? (device.stale ? "在线 · 数据待刷新" : "在线") : device.reconnecting ? "重连中" : "离线"}{device.local ? " · 同步主机" : ""}{!device.online && device.lastSeen ? ` · 最后在线 ${ago(device.lastSeen, now)}` : ""}</small></div>
          {!device.local && <button className="sync-unpair" type="button" disabled={busy} onClick={() => void run(() => removeSyncDevice(device.id))}>解除配对</button>}
        </li>)}
      </ul>
      <div className="sync-pair-actions">
        {info?.bundle && <a className="sync-secondary" href={boardDownloadUrl(info.bundle)}
          target={ANDROID ? "_blank" : undefined} rel={ANDROID ? "noreferrer" : undefined} download={!ANDROID}><Download size={15} />下载电脑端</a>}
        <button type="button" className="sync-primary" disabled={busy} onClick={() => void run(async () => {
          setPair({ ...await createDevicePairing(), existing: devices.map(device => device.id) });
        })}>
          <Link2 size={15} />{activePair ? "重新生成配对码" : "生成配对码"}
        </button>
      </div>
      {activePair && <section className="sync-pair-box">
        <div><strong>在另一台电脑上配对</strong><span>{Math.ceil((activePair.expiresAt - now) / 60000)} 分钟内有效</span></div>
        <p>另一台电脑加入同一 Tailscale 私网，安装 Node.js 22.15 或以上，在解压目录内运行下面两行。</p>
        <pre>{command}</pre>
        <button type="button" className="sync-secondary" onClick={() => void copy(command, "command")}>
          <Copy size={14} />{copied === "command" ? "已复制" : "复制配对命令"}
        </button>
      </section>}
      {error && <p role="alert" className="chat-error">{error}</p>}
    </div>
  </dialog>;
}
