export type Point = { x: number; y: number };
export type View = Point & { scale: number };
export type Frame = { width: number; height: number; imageWidth: number; imageHeight: number };

const clamp = (n:number, bound:number) => bound ? Math.max(-bound, Math.min(bound,n)) : 0;
export function fit(frame:Frame) {
  return Math.min(frame.width / frame.imageWidth, frame.height / frame.imageHeight);
}

// Keep the source pixel under the pointer stationary while zooming, then constrain empty edges.
export function moveView(frame:Frame, view:View, scale:number, from:Point, to=from):View {
  const min=fit(frame);
  const next=Math.max(Math.min(1,min),Math.min(scale,Math.max(4,min*6)));
  const x=view.x+(to.x-from.x)+(from.x-view.x)*(1-next/view.scale);
  const y=view.y+(to.y-from.y)+(from.y-view.y)*(1-next/view.scale);
  return {
    scale:next,
    x:clamp(x,Math.max(0,(frame.imageWidth*next-frame.width)/2)),
    y:clamp(y,Math.max(0,(frame.imageHeight*next-frame.height)/2)),
  };
}

export function photoName(type:string, timestamp=Date.now()) {
  const format=/^image\/(png|jpe?g|webp|gif)(?:;|$)/i.exec(type)?.[1].toLowerCase();
  if (!format) throw new Error("仅支持 PNG、JPEG、WebP 和 GIF 图片。");
  return "Lookout-"+timestamp+"."+(format==="jpeg" ? "jpg" : format);
}
