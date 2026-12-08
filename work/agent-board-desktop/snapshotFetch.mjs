export const snapshotTimesHeader = 'x-lookout-snapshot-times';

export class SyncResponseError extends Error {
  constructor(status) {
    super(status === 401 || status === 403 ? `同步入口拒绝访问（HTTP ${status}）。`
      : status ? `同步入口返回 HTTP ${status}。` : '同步入口已响应，但看板数据格式有误。');
  }
}

export function syncFailureMessage(error) {
  return error instanceof SyncResponseError ? error.message : '同步请求未完成，未能读取 HTTPS 响应。';
}

function refreshedSnapshot(response, previous) {
  try {
    const times = JSON.parse(response.headers.get(snapshotTimesHeader) ?? 'null');
    const devices = previous.devices ?? [];
    if (!Array.isArray(times) || times.length !== devices.length + 1 || !Number.isSafeInteger(times[0])
      || !times.slice(1).every(value => value === null || Number.isSafeInteger(value))) return;
    return {
      ...previous, generatedAt: times[0],
      devices: previous.devices?.map((device, index) => ({ ...device, lastSeen: times[index + 1] ?? undefined })),
    };
  } catch { return; }
}

export async function readSyncSnapshot(request, previous) {
  let response = await request(previous?.etag ? { 'If-None-Match': previous.etag } : {});
  if (response.status === 304 && previous?.etag) {
    const snapshot = refreshedSnapshot(response, previous.snapshot);
    if (snapshot) return { snapshot, etag: previous.etag };
    response = await request({});
  }
  if (!response.ok) throw new SyncResponseError(response.status);
  const snapshot = await response.json().catch(() => { throw new SyncResponseError(); });
  if (!Array.isArray(snapshot?.tasks) || !Array.isArray(snapshot?.tools)) throw new SyncResponseError();
  return { snapshot, etag: response.headers.get('etag') ?? undefined };
}
