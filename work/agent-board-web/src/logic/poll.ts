/** Keep only the last successful result, scoped to one mounted view and its exact query. */
export function detailReader<T>(request: (url: string, init: RequestInit) => Promise<Response>) {
  let cached: { url: string; etag: string; value: T } | undefined;
  return async (url: string, signal: AbortSignal) => {
    const previous = cached?.url === url ? cached : undefined;
    const response = await request(url, {
      signal, cache: "no-store", headers: previous ? { "If-None-Match": previous.etag } : {},
    });
    signal.throwIfAborted();
    if (response.status === 304 && previous) return previous.value;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json() as T;
    signal.throwIfAborted();
    const etag = response.headers.get("etag");
    cached = etag ? { url, etag, value } : undefined;
    return value;
  };
}

export function pollDelay(interval: number, failures: number) {
  return failures === 0 ? interval : Math.min(30_000, Math.max(interval, 3000) * 2 ** Math.min(failures - 1, 4));
}
