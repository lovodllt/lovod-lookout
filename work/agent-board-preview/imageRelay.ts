import type { BoardReply } from './syncProtocol.ts';

// Each part decodes to at most 96 KiB. Wait for the hub before writing another
// part so that snapshots, pongs and chat replies can pass even on a slow uplink.
const chunk = 128 * 1024;
const max = Math.ceil(8 * 1024 * 1024 / 3) * 4;
const image = /^image\/(png|jpeg|gif|webp)$/i;
type Part = { type: 'image-part'; id: string; offset: number; size: number; mime: string; data: string };

export function imageSender(send: (part: Part) => void) {
  const transfers = new Map<string,{ reply:BoardReply; offset:number; timer:ReturnType<typeof setTimeout> }>();
  function clear(id:string) {
    clearTimeout(transfers.get(id)?.timer);
    transfers.delete(id);
  }
  function next(id:string, offset:number) {
    const active = transfers.get(id);
    if (!active || offset !== active.offset) return;
    const { body, type } = active.reply;
    const data = body.slice(offset,offset + chunk);
    active.offset += data.length;
    if (active.offset === body.length) clear(id);
    else active.timer.refresh();
    send({ type:'image-part', id, offset, size:body.length, mime:type, data });
  }
  return {
    start(id:string, reply:BoardReply) {
      if (!image.test(reply.type) || reply.status !== 200 || reply.body.length <= chunk || reply.body.length > max) return false;
      if (transfers.size >= 4 || transfers.has(id)) return 'busy';
      const timer = setTimeout(()=>clear(id),25_000).unref();
      transfers.set(id,{reply,offset:0,timer});
      next(id,0);
      return true;
    },
    next,
    close() { for (const id of transfers.keys()) clear(id); },
  };
}

export function imageReceiver() {
  const pieces:string[] = [];
  let size = 0, offset = 0, mime = '';
  return (part: Part): BoardReply | number | undefined => {
    if (!Number.isSafeInteger(part.size) || part.size <= 0 || part.size > max ||
      typeof part.mime !== 'string' || !image.test(part.mime) || part.offset !== offset ||
      (offset && (part.size !== size || part.mime !== mime)) ||
      typeof part.data !== 'string' || part.data.length !== Math.min(chunk,part.size-offset)
      || !/^[a-zA-Z0-9+/]+={0,2}$/.test(part.data)) return;
    size = part.size;
    mime = part.mime;
    pieces.push(part.data);
    offset += part.data.length;
    return offset === size ? { status:200, type:mime, body:pieces.join('') } : offset;
  };
}
