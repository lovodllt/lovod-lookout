import { imageQueue, ImageFailure } from "./logic/imageQueue";
import { Capacitor, CapacitorHttp } from "@capacitor/core";

export const ANDROID = Capacitor.getPlatform() === "android";
const storageKey = "lookout-sync-origin";

export function parseSyncAddress(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new Error("请输入完整的 HTTPS 同步地址。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("请输入看板首页的 HTTPS 地址。");
  }
  return url.origin;
}

export function savedSyncAddress() {
  try { return parseSyncAddress(localStorage.getItem(storageKey) ?? ""); }
  catch { return ""; }
}

export function saveSyncAddress(origin: string) {
  localStorage.setItem(storageKey, origin);
}

function targetApi(path: string, origin: string) {
  if (!origin) throw new Error("请先连接同步看板。");
  const url = new URL(path, origin);
  if (!path.startsWith("/api/") || url.origin !== origin || !url.pathname.startsWith("/api/") || url.hash) {
    throw new Error("无效的看板接口地址。");
  }
  return url.href;
}

export async function boardFetch(path: string, init: RequestInit = {}, origin?: string): Promise<Response> {
  if (!ANDROID) return fetch(path, init);
  const base = origin ?? savedSyncAddress();
  const url = targetApi(path, base);
  const method = init.method ?? "GET";
  const headers = Object.fromEntries(new Headers(init.headers));
  // Android's HTTP client uses the same authenticated gateway and write contract as the web app.
  if (method === "POST" || method === "PATCH") headers.Origin = base;
  const data = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  init.signal?.throwIfAborted();
  const result = await CapacitorHttp.request({
    url, method, headers, data, disableRedirects: true, connectTimeout: 5000, readTimeout: 15_000, responseType: "text",
  });
  init.signal?.throwIfAborted();
  const body = [204, 205, 304].includes(result.status) ? null
    : typeof result.data === "string" ? result.data : JSON.stringify(result.data);
  return new Response(body, { status: result.status, headers: result.headers });
}

const fetchImage = imageQueue(async url => {
  const valid = /^image\/(?:png|jpe?g|gif|webp)(?:;|$)/i;
  if (!ANDROID) {
    const reply = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect:"error" });
    if (!reply.ok) throw new ImageFailure(reply.status);
    if (!valid.test(reply.headers.get("content-type") ?? "")) throw new ImageFailure(415);
    return reply.blob();
  }
  const reply = await CapacitorHttp.get({
    url, responseType:"blob", disableRedirects:true, connectTimeout:5000, readTimeout:120_000,
  });
  if (reply.status !== 200) throw new ImageFailure(reply.status);
  const mime = new Headers(reply.headers).get("content-type") ?? "";
  if (!valid.test(mime) || typeof reply.data !== "string") throw new ImageFailure(415);
  const bytes = atob(reply.data.replace(/\s/g, ""));
  return new Blob([Uint8Array.from(bytes, c => c.charCodeAt(0))], { type:mime });
});

export function loadBoardImage(path: string, signal: AbortSignal, reload: boolean) {
  return fetchImage(targetApi(path, ANDROID ? savedSyncAddress() : location.origin), signal, reload);
}

export function boardDownloadUrl(path: string) {
  return ANDROID ? targetApi(path, savedSyncAddress()) : path;
}
