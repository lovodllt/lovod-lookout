import { useEffect, useRef, useState } from "react";
import { Activity, MailCheck, ChevronRight, Laptop, Monitor, RefreshCw, Signal, WifiOff } from "lucide-react";
import { DEMO, latestReceipt } from "../api";
import { ago, clock, dayLabel } from "../format";
import { deviceState, fresh, receiptLabel, titleOf, type Diagnostics, type Sample } from "../logic/workspace";
import type { Snapshot, Task } from "../types";

type Props = { data?: Snapshot; diagnostics: Diagnostics; now: number; at?: number; error?: string; refresh: () => void; refreshing: boolean };
const latency = (ms: number) => ms === 0 ? "<1 ms" : ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";

function History({ samples }: { samples: Sample[] }) {
  const max = Math.max(30, ...samples.filter(s => !s.error).map(s => s.ms));
  return <div className="net-bars" aria-label={`最近 ${samples.length} 次刷新，从左到右由旧到新`}>
    {Array.from({ length: 30 - samples.length }, (_, i) => <i key={i} />)}
    {samples.map(item => <i key={item.at} className={item.error ? "broken" : "measured"}
      title={`${clock(item.at)}  ${item.error || `HTTP ${item.status} · ${latency(item.ms)}`}`}
      style={{ height: item.error ? "100%" : Math.round(12 + 88 * item.ms / max) + "%" }} />)}
  </div>;
}

export function DeviceSummary({ data, now, error, diagnostics, onOpen }: Props & { onOpen: () => void }) {
  const last = diagnostics.samples.at(-1);
  const devices = data?.devices ?? [];
  return <section className="desk-sheet desk-devices">
    <button type="button" className="desk-link" onClick={onOpen}><Signal size={16} />连接状态<ChevronRight size={16} /></button>
    {last && <div className="mini-latency"><span>{error ? "读取失败" : "刷新耗时"}</span>
      <b>{latency(last.ms)}</b><History samples={diagnostics.samples} /></div>}
    {DEMO && <p className="desk-note">演示设备，不测量网络耗时</p>}
    {devices.map(device => <div className="desk-device" key={device.id}>
      {device.local ? <Monitor size={15} /> : <Laptop size={15} />}<span>{device.name}</span>
      <small title={`上次通信 ${ago(device.lastSeen, now)}`} className={!error && deviceState(device) === "在线" ? "net-good" : "net-warn"}>
        {error ? "待确认" : deviceState(device)}</small>
    </div>)}
    {!devices.length && <p className="desk-note">当前入口没有设备明细</p>}
  </section>;
}

function ReceiptLookup({ tasks, now }: { tasks: Task[]; now: number }) {
  const [id, setId] = useState("");
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController>(undefined);
  const selected = tasks.find(task => task.id === id);
  useEffect(() => () => request.current?.abort(), []);
  async function check() {
    if (!selected || busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setResult("");
    try {
      const receipt = await latestReceipt(selected.id, controller.signal);
      if (!controller.signal.aborted) setResult(receipt
        ? `${dayLabel(receipt.at, now)} ${clock(receipt.at)}　${receiptLabel(receipt)}` : "该会话没有返回看板消息回执。");
    } catch {
      if (!controller.signal.aborted) setResult("无法读取回执，请检查原设备和会话是否可用。");
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <section className="desk-sheet">
    <h2>消息送达</h2>
    <p className="desk-note">只查询所选会话最近一条看板消息的回执。</p>
    <div className="desk-lookup">
      <select aria-label="选择回执会话" value={selected?.id ?? ""} disabled={busy} onChange={e => { setId(e.target.value); setResult(""); }}>
        <option value="">选择在线会话</option>
        {tasks.map(task => <option key={task.id} value={task.id}>{titleOf(task)}　{task.deviceName}</option>)}
      </select>
      <button className="desk-icon accent" aria-label="查询回执" title="查询回执" disabled={!selected || busy} onClick={check}>
        {busy ? <span className="spinner" /> : <MailCheck size={18} />}</button>
    </div>
    <p role="status" className="desk-note">{selected && result}</p>
  </section>;
}

export function NetworkHealth({ data, tasks, now, at, diagnostics, error, refresh, refreshing, manage }: Props & {
  tasks: Task[]; manage?: () => void;
}) {
  const { events, samples } = diagnostics;
  const latest = samples.at(-1);
  const ok = samples.filter(s => !s.error);
  const devices = data?.devices ?? [];
  const sync = data?.syncStatus;
  const issue = error || data?.syncIssue || (sync && sync !== "online" ? { offline: "远程同步离线", reconnecting: "远程同步正在重连", connecting: "正在连接远程同步" }[sync] : "");
  return <>
    <header className="desk-head">
      <div><h1>网络诊断</h1><p>{DEMO ? "演示设备，实际连接数据请在正式看板查看" : "记录本页打开期间的刷新和设备状态变化"}</p></div>
      {!DEMO && <button className="desk-icon accent" aria-label="立即检测" title="立即检测" disabled={refreshing} onClick={refresh}><RefreshCw className={refreshing ? "spinning" : ""} size={18} /></button>}
    </header>
    {issue && <div className="desk-notice"><WifiOff size={16} />{issue}　{error ? "设备状态来自上次快照。" : "请检查同步主机和远端连接。"}</div>}
    <div className="desk-columns">
      <div className="desk-stack">
        <section className="desk-sheet">
          <h2><Activity size={17} />看板接口<span className={error ? "net-warn" : "net-good"}>{DEMO ? "演示" : error ? "读取失败" : latest ? "可用" : "连接中"}</span></h2>
          {!DEMO && <>
            <div className="net-figures"><div>最近耗时<b>{latest ? latency(latest.ms) : "—"}</b></div>
              <div>成功平均耗时<b>{ok.length ? latency(Math.round(ok.reduce((sum, s) => sum + s.ms, 0) / ok.length)) : "—"}</b></div>
              <div>失败 / 请求<b>{samples.length - ok.length} / {samples.length}</b></div></div>
            <History samples={samples} />
            <div className="net-axis"><span>最近 {samples.length} 次刷新</span><span>{latest?.status ? "HTTP " + latest.status : "未收到响应"}{latest?.status === 304 && " · 复用快照"}</span></div>
            <p className="desk-note">耗时包含服务处理和数据读取。上次成功 {ago(at, now)}。</p>
          </>}
          {DEMO && <p className="desk-note">演示模式使用本地样例，不会发起检测。</p>}
        </section>
        <section className="desk-sheet">
          <h2>采集设备{manage && <button className="desk-icon" onClick={manage} title="管理设备" aria-label="管理设备"><Monitor size={17} /></button>}</h2>
          {!devices.length && <p className="desk-note">没有收到设备明细。</p>}
          {devices.map(d => <div className="net-device" key={d.id}>
            {d.local ? <Monitor size={19} /> : <Laptop size={19} />}
            <div><strong>{d.name}</strong><p>{d.local ? "同步主机" : "远程设备"} · {tasks.filter(t => t.deviceId === d.id).length} 个可见会话 · 上次通信 {ago(d.lastSeen, now)}</p>
              {d.collectorBuild && <p>采集器 {d.collectorBuild}</p>}
              {d.connectorBuild && <p>连接器 {d.connectorBuild}</p>}
              {!error && d.stale && <p>设备仍有心跳，采集数据未及时更新。</p>}
              {!error && !d.online && !d.awaitingSnapshot && <p>请检查设备上的连接器和到同步主机的网络。</p>}
            </div>
            <small className={!error && deviceState(d) === "在线" ? "net-good" : "net-warn"}>{error ? "待确认" : deviceState(d)}</small>
          </div>)}
          {data?.hubBuild && <p className="desk-note">同步主机 {data.hubBuild}</p>}
        </section>
      </div>
      <div className="desk-stack">
        {!DEMO && data && !data.readOnly && !error && <ReceiptLookup tasks={tasks.filter(t => fresh(t, devices))} now={now} />}
        <section className="desk-sheet"><h2>连接记录</h2>
          {events.length === 0 && <p className="desk-note">本页还没有连接状态变化。</p>}
          {events.map((event, i) => <div className="desk-device" key={i}>
            <time>{clock(event.at)}</time><span>{event.name}</span>
            <small className={event.state === "在线" ? "net-good" : "net-warn"}>{event.state === "在线" ? "已恢复" : event.state}</small>
          </div>)}
        </section>
      </div>
    </div>
  </>;
}
