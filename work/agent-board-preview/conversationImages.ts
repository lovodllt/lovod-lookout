import { realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { extname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeIo } from '../agent-lookout/src/collector/files/readOnlyIo.ts';

export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_DATA_URL_LIMIT = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 40;
const imagePrefix = /^data:image\/(png|jpeg|gif|webp);base64,/i;
const imageTypes = new Map([['.png', 'png'], ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.gif', 'gif'], ['.webp', 'webp']]);

export function markdownImagePaths(text: string) {
  const inlinePaths = new Set<string>();
  const otherPaths = new Set<string>();
  // Skip code spans and fenced examples, which the chat renderer does not treat as image links.
  const inline = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|(`+)[^\n]*?\1|(!?)\[(?:\\.|[^\]\\\n])*\]\([ \t]*(?:<([^>\n]+)>|((?:\\[() ]|[^()\s])+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/g;
  for (const match of text.matchAll(inline)) {
    const target = match[3] ?? match[4];
    if (!target) continue;
    let path = target.replace(/^sandbox:/i, '').replace(/\\([() ])/g, '$1');
    const fileUrl = /^file:/i.test(path);
    if (fileUrl) {
      try {
        const url = new URL(path);
        if (url.host || url.search || url.hash) continue;
        path = fileURLToPath(url);
      } catch { continue; }
    } else {
      try { path = decodeURIComponent(path); } catch { /* Preserve literal percent signs in filenames. */ }
    }
    if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || /[\x00-\x1f]/.test(path) || !imageTypes.has(extname(path).toLowerCase())) continue;
    (match[2] && !fileUrl ? inlinePaths : otherPaths).add(path);
  }
  // Existing archives use the original inline-image indexes as part of their keys.
  return [...new Set([...inlinePaths, ...otherPaths])];
}

export async function readMarkdownImage(path: string, workspace: string | null) {
  const type = imageTypes.get(extname(path).toLowerCase());
  if (!type) return;
  try {
    const actual = await realpath(path);
    const allowed = [tmpdir()];
    if (process.platform !== 'win32') allowed.push('/mnt/data');
    if (workspace && isAbsolute(workspace)) {
      const home = await realpath(homedir()).catch(() => resolve(homedir()));
      const folder = await realpath(workspace).catch(() => undefined);
      if (folder && folder !== home && folder !== parse(folder).root) allowed.push(folder);
    }
    const roots = await Promise.all(allowed.map(root => realpath(root).catch(() => undefined)));
    if (!roots.some(root => {
      if (!root) return false;
      const rel = relative(root, actual);
      return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
    })) return;
    const file = await nodeIo.openRegular(actual);
    try {
      if (!file.info.size || file.info.size > MAX_IMAGE_BYTES) return;
      const bytes = await file.read(0, file.info.size);
      if (bytes.length !== file.info.size) return;
      return `data:image/${type};base64,${Buffer.from(bytes).toString('base64')}`;
    } finally { await file.close(); }
  } catch { return; }
}

export function imageDataUrl(value: unknown) {
  return typeof value === 'string' && value.length <= IMAGE_DATA_URL_LIMIT && imagePrefix.test(value)
    && /^[A-Za-z0-9+/]+={0,2}$/.test(value.slice(value.indexOf(',') + 1)) ? value : null;
}

export function decodeImage(url: string) {
  const prefix = imagePrefix.exec(url);
  if (!prefix) return;
  const format = prefix[1].toLowerCase();
  const body = Buffer.from(url.slice(prefix[0].length), 'base64');
  const valid = format === 'png' ? body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    : format === 'jpeg' ? body.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
      : format === 'gif' ? /^GIF8[79]a$/.test(body.toString('ascii', 0, 6))
        : body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP';
  if (valid && body.length <= MAX_IMAGE_BYTES) return { body, type: 'image/' + format };
}
