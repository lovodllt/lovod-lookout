import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { registerPlugin } from "@capacitor/core";
import { Check, Download, Expand, LoaderCircle, Minus, Plus, Scan, X } from "lucide-react";
import { ANDROID } from "../boardTransport";
import { fit, moveView, photoName, type Frame, type Point, type View } from "../logic/photo";
import "./chatPicture.css";

const nativeImages = registerPlugin<{ save(options:{data:string;type:string}):Promise<{location?:string}> }>("LookoutImages");
async function savePicture(src:string) {
  let result:Response;
  try {
    result=await fetch(src,{referrerPolicy:"no-referrer",credentials:"omit",signal:AbortSignal.timeout(30000)});
    if (!result.ok) throw new Error();
  } catch {
    throw new Error(/^https?:/i.test(src) ? "外站不允许直接下载，请打开原图另存。" : "无法读取图片，请重新打开后再试。");
  }
  const blob=await result.blob();
  const name=photoName(blob.type);
  if (ANDROID) {
    if (blob.size>8*1024*1024) throw new Error("图片超过 8 MiB，请在电脑下载。");
    const data=await new Promise<string>((resolve,reject)=>{
      const reader=new FileReader();
      reader.onerror=()=>reject(new Error("图片读取失败"));
      reader.onload=()=>resolve(String(reader.result).split(",")[1]);
      reader.readAsDataURL(blob);
    });
    const saved=await nativeImages.save({data,type:blob.type.split(";")[0].toLowerCase()});
    return saved?.location || "";
  }
  const anchor=document.createElement("a");
  const url=URL.createObjectURL(blob);
  anchor.href=url;
  anchor.download=name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
  return "已发起下载";
}

function DownloadPicture({src}:{src:string}) {
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [error,setError]=useState("");
  useEffect(()=>{
    if (!notice) return;
    const timer=setTimeout(()=>setNotice(""),3000);
    return ()=>clearTimeout(timer);
  },[notice]);
  async function download() {
    setBusy(true); setNotice(""); setError("");
    try { setNotice(await savePicture(src)); }
    catch (e) { setError(e instanceof Error ? e.message : "下载失败，请重试。"); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" className="photo-download" aria-label="下载图片到本机" title="下载图片到本机" disabled={busy}
      onClick={event=>{event.preventDefault();event.stopPropagation();void download();}}>
      {busy ? <LoaderCircle size={18} className="photo-spin"/> : notice ? <Check size={18}/> : <Download size={18}/>}
    </button>
    {(notice || error) && <span className="photo-feedback" role={error?"alert":"status"}>
      {error || notice}
      {error && /^https?:/i.test(src) && <a href={src} target="_blank" rel="noreferrer">打开原图</a>}
    </span>}
  </>;
}

const center={x:0,y:0};
const midpoint=(a:Point,b:Point)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2});
const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y);
type Picture = {src:string;alt:string};
function PhotoViewer({src,alt,close}:Picture & {close:()=>void}) {
  const panel=useRef<HTMLDialogElement>(null);
  const stage=useRef<HTMLDivElement>(null);
  const image=useRef<HTMLImageElement>(null);
  const frame=useRef<Frame | undefined>(undefined);
  const pointers=useRef(new Map<number,Point>());
  const [view,setView]=useState<View>({...center,scale:1});
  const [size,setSize]=useState<Frame>();
  const tap=useRef<{at:number;point:Point} | undefined>(undefined);
  const start=useRef<Point | undefined>(undefined);
  function reset() {
    const el=stage.current, img=image.current;
    if (!el?.clientWidth || !el.clientHeight || !img?.naturalWidth) return;
    const next={width:el.clientWidth,height:el.clientHeight,imageWidth:img.naturalWidth,imageHeight:img.naturalHeight};
    frame.current=next;
    setSize(next);
    setView({...center,scale:fit(next)});
  }
  function zoom(factor:number,point=center) {
    const f=frame.current;
    if (f) setView(old=>moveView(f,old,old.scale*factor,point));
  }
  function local(e:{clientX:number;clientY:number}) {
    const bounds=stage.current!.getBoundingClientRect();
    return {x:e.clientX-bounds.left-bounds.width/2,y:e.clientY-bounds.top-bounds.height/2};
  }
  useLayoutEffect(()=>{
    const dialog=panel.current!, box=stage.current!;
    dialog.showModal();
    const observer=new ResizeObserver(reset);
    observer.observe(box);
    reset();
    const wheel=(event:WheelEvent)=>{
      event.preventDefault();
      zoom(Math.exp(-Math.min(260,Math.max(-260,event.deltaY))*0.0025),local(event));
    };
    box.addEventListener("wheel",wheel,{passive:false});
    return ()=>{
      box.removeEventListener("wheel",wheel);
      observer.disconnect();
      dialog.close();
    };
  },[]);
  function down(e:PointerEvent<HTMLDivElement>) {
    if (e.button!==0 || pointers.current.size>=2) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const point=local(e);
    pointers.current.set(e.pointerId,point);
    start.current=pointers.current.size===1 ? point : undefined;
    if (!start.current) tap.current=undefined;
  }
  function move(e:PointerEvent<HTMLDivElement>) {
    const f=frame.current;
    const points=pointers.current;
    const prev=points.get(e.pointerId);
    if (!f || !prev) return;
    const point=local(e);
    points.set(e.pointerId,point);
    if (start.current && distance(point,start.current)>5) start.current=undefined;
    const other=Array.from(points.entries()).find(([id])=>id!==e.pointerId)?.[1];
    if (!other) setView(v=>moveView(f,v,v.scale,prev,point));
    else {
      const ratio=distance(point,other)/Math.max(1,distance(prev,other));
      setView(v=>moveView(f,v,v.scale*ratio,midpoint(prev,other),midpoint(point,other)));
    }
  }
  function up(e:PointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(e.pointerId) || !start.current || !size) return;
    const point=local(e);
    start.current=undefined;
    if (Math.abs(point.x-view.x)>size.imageWidth*view.scale/2 || Math.abs(point.y-view.y)>size.imageHeight*view.scale/2) {
      close();return;
    }
    const at=performance.now();
    if (tap.current && at-tap.current.at<350 && distance(tap.current.point,point)<30) {
      if (view.scale>fit(size)*1.01) reset();
      else zoom(Math.max(2,1/view.scale),point);
      tap.current=undefined;
    } else tap.current={at,point};
  }
  const percent=Math.max(1,Math.round(view.scale*100));
  return createPortal(<dialog className="photo-viewer" ref={panel} aria-label="查看大图"
    onCancel={e=>{e.preventDefault();e.stopPropagation();close();}} onClose={e=>e.stopPropagation()}
    onClick={e=>e.stopPropagation()} onKeyDown={e=>{
      if (e.key==="+" || e.key==="=") zoom(1.4);
      else if (e.key==="-") zoom(1/1.4);
      else if (e.key==="0") reset();
      else return;
      e.preventDefault();e.stopPropagation();
    }}>
    <header><div><strong>{alt}</strong>{size && <small>{size.imageWidth} × {size.imageHeight}</small>}</div>
      <DownloadPicture src={src}/>
      <button type="button" aria-label="关闭大图" title="关闭大图 (Esc)" onClick={close}><X size={21}/></button>
    </header>
    <div className="photo-stage" ref={stage} onPointerDown={down} onPointerMove={move} onPointerUp={up}
      onPointerCancel={e=>{pointers.current.delete(e.pointerId);start.current=undefined;}}
      data-zoom={size && view.scale>fit(size)+0.001}>
      <img src={src} ref={image} alt={alt} referrerPolicy="no-referrer" draggable={false} onLoad={reset}
        style={{visibility:size?"visible":"hidden",transform:`translate(-50%,-50%) translate(${view.x}px,${view.y}px) scale(${view.scale})`}}/>
    </div>
    <footer>
      <button type="button" aria-label="缩小" title="缩小 (-)" disabled={!size || view.scale<=Math.min(1,fit(size))} onClick={()=>zoom(1/1.4)}><Minus size={20}/></button>
      <button type="button" className="photo-ratio" aria-label="查看原始尺寸" title="原始尺寸" onClick={()=>zoom(1/view.scale)}>{percent}%</button>
      <button type="button" aria-label="放大" title="放大 (+)" disabled={!size || view.scale>=Math.max(4,fit(size)*6)} onClick={()=>zoom(1.4)}><Plus size={20}/></button>
      <button type="button" aria-label="适应窗口" title="适应窗口 (0)" onClick={reset}><Scan size={19}/></button>
    </footer>
  </dialog>,document.body);
}

export function ChatPicture({src,alt,compact,children,onError}:Picture & {
  compact?:boolean;children?:ReactNode;onError?:()=>void;
}) {
  const [open,setOpen]=useState(false);
  const [failed,setFailed]=useState(false);
  return <>
    <button type="button" className="photo-thumb" aria-label={"放大查看 "+alt} title="单击查看大图"
      onClick={e=>{e.preventDefault();e.stopPropagation();setOpen(true);}} disabled={failed}>
      <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" onError={()=>{setFailed(true);onError?.();}}/>
      {!compact && <Expand size={16}/>}
    </button>
    {!compact && <span className="photo-actions">
      <DownloadPicture src={src}/>{children}
    </span>}
    {open && <PhotoViewer src={src} alt={alt} close={()=>setOpen(false)}/>}
  </>;
}
