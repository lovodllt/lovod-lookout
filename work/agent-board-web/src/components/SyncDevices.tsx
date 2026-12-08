import { useEffect, useRef, useState } from "react";
import { Copy, Download, Link2, Monitor, X } from "lucide-react";
import { createDevicePairing, readSyncInfo, removeSyncDevice, type SyncInfo } from "../api";
import { ANDROID, boardDownloadUrl, savedSyncAddress } from "../boardTransport";
import { syncFailureMessage } from "../../../agent-board-desktop/snapshotFetch.mjs";
import { ago, TOOL_META } from "../format";
import type { SyncDevice } from "../types";

declare const __LOOKOUT_BUILD__: string;

export function SyncDevices({ devices, now, hubBuild, syncIssue, onClose }: {
  devices: SyncDevice[]; now: number; hubBuild?: string; syncIssue?: string; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [info, setInfo] = useState<SyncInfo>();
  const [probeError, setProbeError] = useState("");
  const [pair, setPair] = useState<{ code: string; expiresAt: number; url: string; existing: string[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const probe = () => readSyncInfo(controller.signal).then(result => {
      if (!controller.signal.aborted) { setInfo(result); setProbeError(""); }
    }, cause => {
      if (!controller.signal.aborted) setProbeError(syncFailureMessage(cause));
    });
    void probe();
    const timer = window.setInterval(probe, 12_000);
    return () => { window.clearInterval(timer); controller.abort(); };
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

  const visibleDevices = devices.length ? devices : info?.devices ?? [];
  const address = info?.url ?? (ANDROID ? savedSyncAddress() : "");
  const issue = syncIssue || probeError;
  const canPair = !!info && !issue;
  const activePair = canPair && pair && pair.expiresAt > now && visibleDevices.every(device => pair.existing.includes(device.id)) ? pair : undefined;
  const command = activePair ? `npm --prefix work/agent-board-preview ci\nnpm --prefix work/agent-board-preview run sync:agent -- ${activePair.url} ${activePair.code}` : "";
  return <dialog ref={dialog} className="api-dialog sync-device-dialog" aria-labelledby="sync-device-title" onClose={onClose}>
    <header className="api-dialog-head">
      <Monitor size={19} /><h2 id="sync-device-title">设备管理</h2>
      <button type="button" className="icon-btn" onClick={() => dialog.current?.close()} aria-label="关闭设备管理"><X size={18} /></button>
    </header>
    <div className="sync-device-content">
      {address && <div className="sync-address">
        <div><strong>手机访问地址</strong><code>{address}</code></div>
        <button type="button" className="icon-btn" title={copied === "url" ? "已复制" : "复制地址"} aria-label="复制地址" onClick={() => void copy(address, "url")}><Copy size={15} /></button>
      </div>}
      <div className="sync-health">
        <strong>{issue ? "同步异常" : info ? "同步入口可达" : "正在检查同步入口"}</strong>
        {issue && <p role="status">{issue}</p>}
        <small>当前界面 {__LOOKOUT_BUILD__ || "未知"} · 同步主机 {hubBuild || info?.hubBuild || "未上报"}</small>
      </div>
      <ul className="sync-devices">
        {visibleDevices.map(device => <li key={device.id}>
          <span className={`sync-led${device.online ? " on" : ""}`} aria-hidden="true" />
          <div>
            <strong>{device.name}</strong>
            <small>{device.awaitingSnapshot ? "已连同步主机 · 等待采集数据" : device.syncReportOnline === false ? "本机采集正常 · 同步主机尚未收到上报"
              : device.online ? (device.stale ? "连接在线 · 采集数据未刷新" : "在线") : device.reconnecting ? "连接重试中" : "未连接同步主机"}
              {device.local ? " · 同步主机" : ""}{device.lastSeen ? ` · 最近上报 ${ago(device.lastSeen, now)}` : ""}</small>
            <small>采集器 {device.collectorBuild || "未上报"}{!device.local && ` · 连接器 ${device.connectorBuild || "未上报"}`}</small>
            {!!device.launchers?.length && <small>可新建会话 {device.launchers.map(tool => TOOL_META[tool]?.name ?? tool).join("、")}</small>}
          </div>
          {!device.local && <button className="sync-unpair" type="button" disabled={busy || !canPair} onClick={() => void run(() => removeSyncDevice(device.id))}>解除配对</button>}
        </li>)}
      </ul>
      <div className="sync-pair-actions">
        {info?.bundle && <a className="sync-secondary" href={boardDownloadUrl(info.bundle)}
          target={ANDROID ? "_blank" : undefined} rel={ANDROID ? "noreferrer" : undefined} download={!ANDROID}><Download size={15} />下载电脑端</a>}
        <button type="button" className="sync-primary" disabled={busy || !canPair} onClick={() => void run(async () => {
          setPair({ ...await createDevicePairing(), existing: visibleDevices.map(device => device.id) });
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
