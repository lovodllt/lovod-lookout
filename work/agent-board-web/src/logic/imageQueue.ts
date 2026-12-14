export class ImageFailure extends Error {
  readonly retryable: boolean;
  constructor(status: number) {
    const messages: Record<number,string> = {
      403: "原设备不允许读取这张图片", 404: "未找到图片，请检查原文件或会话目录",
      413: "图片超过 8 MiB 限制", 415: "图片格式不支持或数据损坏",
      503: "原设备暂时离线", 504: "图片传输超时",
    };
    super(messages[status] || "图片暂时无法加载");
    this.retryable = status === 0 || status === 408 || status === 429 || status >= 500;
  }
}

// Lazy loading alone can fetch a whole wall of images at once. Keep the socket available for chat.
export function imageQueue(read: (url: string) => Promise<Blob>, retryMs = 750) {
  const pending = new Map<string, Promise<Blob>>();
  const cache = new Map<string, { data: Blob; until: number }>();
  const wait: (() => void)[] = [];
  let size = 0;
  let active = 0;
  async function download(url: string, signal: AbortSignal) {
    if (active >= 2) await new Promise<void>(resolve => wait.push(resolve));
    else active++;
    try {
      signal.throwIfAborted();
      for (let attempt = 0; ; attempt++) {
        try { return await read(url); }
        catch (e) {
          if (attempt || (e instanceof ImageFailure && !e.retryable)) throw e;
          await new Promise(resolve => setTimeout(resolve,retryMs));
          signal.throwIfAborted();
        }
      }
    } finally {
      const next = wait.shift();
      if (next) next(); else active--;
    }
  }
  function remove(url: string) {
    size -= cache.get(url)?.data.size ?? 0;
    cache.delete(url);
  }
  return async function load(url: string, signal: AbortSignal, reload = false) {
    signal.throwIfAborted();
    const entry = cache.get(url);
    if (entry && !reload && entry.until > Date.now()) return entry.data;
    if (entry) remove(url);
    const loading = pending.get(url);
    if (loading) {
      try { return await loading; }
      catch (error) {
        if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
        signal.throwIfAborted();
        return load(url,signal,reload);
      }
    }
    const request = download(url,signal).then(data => {
      cache.set(url,{ data, until: Date.now() + 120_000 });
      size += data.size;
      while (size > 24 * 1024 * 1024 || cache.size > 64) remove(cache.keys().next().value!);
      return data;
    }).finally(() => pending.delete(url));
    pending.set(url,request);
    return request;
  };
}
