export const snapshotTimesHeader = 'x-lookout-snapshot-times';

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
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return { snapshot: await response.json(), etag: response.headers.get('etag') ?? undefined };
}
