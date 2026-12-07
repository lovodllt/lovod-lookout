type TimedSnapshot = { generatedAt: number; devices?: { lastSeen?: number }[] };
export type SyncSnapshotCache<T extends TimedSnapshot> = { snapshot: T; etag?: string };
export const snapshotTimesHeader: string;
export function readSyncSnapshot<T extends TimedSnapshot>(request: (headers: Record<string, string>) => Promise<Response>,
  previous?: SyncSnapshotCache<T>): Promise<SyncSnapshotCache<T>>;
