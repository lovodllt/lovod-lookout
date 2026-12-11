import type { SessionMeta, Task } from "../types";

export const MAX_TAGS = 8;
export const MAX_TAG_LENGTH = 16;
export const MAX_ALIAS_LENGTH = 80;

/** 标签统一去掉 # 前缀和多余空白，大小写不敏感去重。 */
export function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, "").replace(/\s+/g, " ").trim().slice(0, MAX_TAG_LENGTH);
}

export function normalizeTags(tags: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const tag = normalizeTag(raw);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** 把用户输入的“a, b #c”拆成标签。 */
export function parseTags(input: string): string[] {
  return normalizeTags(input.split(/[,，\s]+/));
}

/** 清理一次补丁：空字符串别名表示清除，空标签数组表示清除。 */
export function cleanMeta(meta: SessionMeta): SessionMeta {
  const out: SessionMeta = {};
  if (meta.pinned) out.pinned = true;
  if (meta.archived) out.archived = true;
  const alias = meta.alias?.trim().slice(0, MAX_ALIAS_LENGTH);
  if (alias) out.alias = alias;
  const tags = normalizeTags(meta.tags);
  if (tags.length) out.tags = tags;
  if (meta.updatedAt) out.updatedAt = meta.updatedAt;
  return out;
}

export function isEmptyMeta(meta: SessionMeta | undefined) {
  return !meta || (!meta.pinned && !meta.archived && !meta.alias && !meta.tags?.length);
}

/**
 * 合并后端下发的 meta 与本机覆盖。本机覆盖较新（updatedAt 更大）时优先，
 * 否则以后端为准，这样多台设备之间最终一致。
 */
export function mergeMeta(remote: SessionMeta | undefined, local: SessionMeta | undefined): SessionMeta {
  if (!local) return cleanMeta(remote ?? {});
  if (!remote) return cleanMeta(local);
  return (local.updatedAt ?? 0) >= (remote.updatedAt ?? 0) ? cleanMeta(local) : cleanMeta(remote);
}

export function applyMetaPatch(current: SessionMeta, patch: Partial<SessionMeta>, now: number): SessionMeta {
  return cleanMeta({ ...current, ...patch, updatedAt: now });
}

export function displayTitle(task: Pick<Task, "title">, meta?: SessionMeta) {
  return meta?.alias || task.title;
}

/** 标签颜色：按名字稳定映射到 8 个色相，深浅主题共用。 */
export function tagHue(tag: string): number {
  let hash = 0;
  for (const char of tag.toLowerCase()) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return [212, 262, 330, 20, 42, 150, 186, 0][hash % 8];
}

/** 搜索词中的 #tag 单独提取，其余作为文本搜索。 */
export function splitQuery(query: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const text = query.replace(/#([^\s#,，]+)/g, (_, tag: string) => { tags.push(tag.toLowerCase()); return " "; })
    .replace(/\s+/g, " ").trim().toLowerCase();
  return { text, tags };
}

export function matchesTags(meta: SessionMeta | undefined, tags: readonly string[]) {
  if (!tags.length) return true;
  const own = (meta?.tags ?? []).map(tag => tag.toLowerCase());
  return tags.every(tag => own.some(item => item.startsWith(tag)));
}
