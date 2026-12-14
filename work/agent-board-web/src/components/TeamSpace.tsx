import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, Eye, FileText, FolderOpen, RefreshCw, Upload, X } from "lucide-react";
import { DEMO, downloadShared, getWorkspace, uploadShared } from "../api";
import { ANDROID } from "../boardTransport";
import type { TeamProject, TeamScope, WorkspaceInfo } from "../../../agent-board-preview/teamTypes";

function CopyValue({label,value}:{label:string;value:string}) {
  const [status,setStatus]=useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(value); setStatus("已复制"); }
    catch { setStatus("请长按或选中复制"); }
    setTimeout(()=>setStatus(""),1800);
  }
  return <button type="button" aria-label={label} title={label} onClick={copy}>
    {status==="已复制" ? <Check size={16}/> : <Copy size={16}/>}
    {status && <small role="status">{status}</small>}
  </button>;
}

type Preview = {name:string; text?:string; image?:string};
const readable=/\.(txt|md|csv|log|json)$/i;
const image=/\.(png|jpe?g|webp)$/i;
export function TeamSpace({project:p}:{project:TeamProject & {scope:TeamScope}}) {
  const [data,setData]=useState<WorkspaceInfo>();
  const [preview,setPreview]=useState<Preview>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [file,setFile]=useState<File>();
  const input=useRef<HTMLInputElement>(null);
  const path=p.workspace!;
  const members=[p.leader,...p.members];
  const maxBytes=data?.maxBytes ?? 4*1024*1024;
  async function action(fn:()=>Promise<void>) {
    setBusy(true); setError("");
    try { await fn(); }
    catch(e) { setError(e instanceof Error ? e.message : "共享操作失败，请重试。"); }
    finally { setBusy(false); }
  }
  const refresh=async()=>setData(await getWorkspace(p.scope,p.id));
  useEffect(()=>{ if (!DEMO) void action(refresh); },[p.id,p.scope]);
  async function open(name:string,download=false) {
    const {base64,sha256}=await downloadShared(p.scope,p.id,name);
    const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));
    if (crypto.subtle) {
      const hash=await crypto.subtle.digest("SHA-256",bytes);
      if (Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,"0")).join("")!==sha256)
        throw new Error("文件校验失败，请刷新后重试。");
    }
    if (download) {
      const link=document.createElement("a");
      link.href=URL.createObjectURL(new Blob([bytes],{type:"application/octet-stream"}));
      link.download=name;
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    } else if (readable.test(name)) setPreview({name,text:new TextDecoder().decode(bytes)});
    else if (image.test(name)) {
      const type=name.split(".").pop()!.toLowerCase().replace(/^jpg$/,"jpeg");
      setPreview({name,image:"data:image/"+type+";base64,"+base64});
    }
  }
  return <section className="team-space" aria-label="共享项目">
    <div className="space-path">
      <FolderOpen size={19}/><div><strong>{DEMO ? "演示目录" : "托管端项目目录"}</strong>
        <code>{path}</code></div>
      <CopyValue label="复制项目路径" value={path}/>
    </div>
    <details><summary>本轮记录与成员通讯录 · {members.length} 人</summary>
      <div className="space-contact"><div><code>runs/{p.id}/</code></div>
        <CopyValue label="复制本轮路径" value={data?.run ?? path+"/runs/"+p.id}/></div>
      <small>本轮目标和交付见 PROJECT.md，成员、进度和回执分别保存在 members.json、status.json 和 results.jsonl。</small>
      {members.map(m=><div className="space-contact" key={m.key}>
        <div><strong>{m.key} · {m.title}</strong><code>{m.id}</code>
          <small>{m.device} · {m.key==="L" ? "领导者，分工和汇总" : p.currentTasks?.[m.key] || p.assignments[m.key] || "待命"}</small></div>
        <CopyValue label={"复制 "+m.key+" 会话 ID"} value={m.id}/>
      </div>)}
    </details>
    <div className="space-files">
      <strong>共享文件 {data && "· "+data.files.length}</strong>
      {!DEMO && <>
        <input type="file" hidden ref={input} accept=".md,.txt,.csv,.json,.log,.png,.jpg,.jpeg,.webp,.pdf" onChange={e=>{
          setFile(e.target.files?.[0]); e.target.value=""; setError("");
        }}/>
        <button disabled={busy} type="button" title="刷新文件" aria-label="刷新文件" onClick={()=>void action(refresh)}><RefreshCw size={16}/></button>
        <button disabled={busy} type="button" title="选择文件" aria-label="选择文件" onClick={()=>input.current?.click()}><Upload size={17}/></button>
      </>}
    </div>
    <small>{DEMO ? "演示模式不会创建目录或传输文件。" : "放入 shared/ 的文本、图片和 PDF 可跨设备读取。单个文件最大 4 MiB，不覆盖同名文件。"}</small>
    {file && <div className="space-files">
      <span>{file.name}{file.size>maxBytes && " · 超过大小限制"}</span>
      <button type="button" disabled={busy || file.size>maxBytes} onClick={()=>void action(async()=>{
        await uploadShared(p.scope,p.id,file); setFile(undefined); await refresh();
      })}>确认上传</button>
      <button type="button" disabled={busy} aria-label="取消上传" onClick={()=>setFile(undefined)}><X size={16}/></button>
    </div>}
    {busy && <small role="status">正在同步…</small>}
    {error && <p role="alert" className="c-failed">{error}</p>}
    {data?.files.map(f=><div key={f.name} className="space-files">
      <FileText size={17}/><span>{f.name} <small>{Math.ceil(f.bytes/1024)} KB</small></span>
      {f.bytes>maxBytes ? <small>请在托管端查看</small> : <>
        {(readable.test(f.name)||image.test(f.name)) && <button type="button" title="预览" aria-label={"预览 "+f.name} disabled={busy}
          onClick={()=>void action(()=>open(f.name))}><Eye size={17}/></button>}
        {!ANDROID ? <button type="button" title="下载" aria-label={"下载 "+f.name} disabled={busy}
          onClick={()=>void action(()=>open(f.name,true))}><Download size={17}/></button> : /\.pdf$/i.test(f.name) && <small>请在电脑下载</small>}
      </>}
    </div>)}
    {preview && <div className="space-preview">
      <div className="space-files"><strong>{preview.name}</strong>
        {preview.text!==undefined && <CopyValue label="复制全文" value={preview.text}/>}
        <button type="button" aria-label="关闭预览" onClick={()=>setPreview(undefined)}><X size={16}/></button></div>
      {preview.image ? <img src={preview.image} alt={preview.name}/> : <pre>{preview.text}</pre>}
    </div>}
  </section>;
}
