import { realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeIo } from '../agent-lookout/src/collector/files/readOnlyIo.ts';

export type ChatImageKey = { message: string; index: number; markdown: boolean };

export function chatImageKey(message: unknown, index: unknown, source: unknown): ChatImageKey | undefined {
  if (typeof message !== 'string' || !message.length || message.length > 512
    || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 9999
    || (source !== undefined && source !== 'markdown')) return;
  return { message, index, markdown: source === 'markdown' };
}

export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_DATA_URL_LIMIT = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 40;
const imagePrefix = /^data:image\/(png|jpeg|gif|webp);base64,/i;
const imageTypes = new Map([['.png', 'png'], ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.gif', 'gif'], ['.webp', 'webp']]);

// A stored file reference stays in the collector. The HTTP endpoint only accepts a message and an index.
export function historyImage(value: unknown) {
  if (typeof value !== 'string') return null;
  if (/^data:/i.test(value)) return imageDataUrl(value);
  if (value.length > 4096) return null;
  let path=value;
  if (/^file:/i.test(path)) {
    try {
      const url = new URL(path);
      if (url.host || url.search || url.hash) return null;
      path=fileURLToPath(url);
    } catch { return null; }
  }
  if (!imageTypes.has(extname(path).toLowerCase()) || /^[\\/]{2}/.test(path) || /[\x00-\x1f]/.test(path)
      || (!isAbsolute(path) && (path.includes(':') || path.split(/[\\/]/).includes('..')))) return null;
  return path;
}

export function generatedImage(value: unknown) {
  if (typeof value !== 'string' || value.length > IMAGE_DATA_URL_LIMIT) return null;
  if (imageDataUrl(value)) return value;
  const format = imageFormat(Buffer.from(value.slice(0,24),'base64'));
  return format ? imageDataUrl('data:image/'+format+';base64,'+value) : null;
}

export function markdownImagePaths(text: string) {
  const inlinePaths = new Set<string>();
  const otherPaths = new Set<string>();
  const relativePaths = new Set<string>();
  // Skip code spans and fenced examples, which the chat renderer does not treat as image links.
  const inline = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|(`+)[^\n]*?\1|(!?)\[(?:\\.|[^\]\\\n])*\]\([ \t]*(?:<([^>\n]+)>|((?:\\[() ]|\\(?![() ])|\([^()\n]*\)|[^()\\\s]|[ \t]+(?=[^ \t"')]))+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/g;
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
    if (process.platform === 'win32' && /^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
    if (/^[\\/]{2}/.test(path) || /[\x00-\x1f]/.test(path) || !imageTypes.has(extname(path).toLowerCase())) continue;
    if (!isAbsolute(path)) {
      if (!path.includes(':') && !path.split(/[\\/]/).includes('..')) relativePaths.add(path);
      continue;
    }
    (match[2] && !fileUrl ? inlinePaths : otherPaths).add(path);
  }
  // Keep the original inline indexes stable for older boards.
  return [...new Set([...inlinePaths, ...otherPaths, ...relativePaths])];
}

function contains(root: string, file: string) {
  const rel = relative(root,file);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

type ImageContext = { userAttachment?: boolean; codex?: {home:string; id:string}; assistant?: boolean; workspaces?: (string | null)[] };
type ImageResult = { status: 200; data: string } | { status: 403 | 404 | 413 | 415; data?: undefined };

// Some collectors report only the account home (or no cwd). Only an assistant's indexed
// artifact can use a known project, never a path supplied to the image endpoint.
async function published(file: string, home: string, ctx: ImageContext) {
  if (!ctx.assistant || file.split(sep).some(part => part.startsWith('.'))) return false;
  for (const dir of new Set(ctx.workspaces)) {
    if (!dir || !isAbsolute(dir) || !contains(dir,file)) continue;
    const folder = await realpath(dir).catch(() => undefined);
    if (folder && folder !== home && folder !== parse(folder).root && !contains(folder,home) && contains(folder,file)) return true;
  }
  if (!contains(home,file)) return false;
  let folder = dirname(file);
  while (folder !== home && folder !== dirname(folder)) {
    const project = dirname(folder);
    if (project === home) break;
    if (/^(?:outputs?|results?|artifacts?|build)$/i.test(folder.slice(project.length + 1))) {
      const git = await stat(join(project,'.git')).catch(() => undefined);
      if (git?.isDirectory() || (await stat(join(project,'AGENTS.md')).catch(() => undefined))?.isFile()) return true;
    }
    folder = project;
  }
  return false;
}

// Only explicit user attachment records may originate in the normal image, desktop
// and download folders. A Markdown link never grants this access.
function personalAttachment(file:string,home:string,ctx:ImageContext) {
  if (!ctx.userAttachment || ctx.assistant || !contains(home,file)) return false;
  const parts=relative(home,file).split(sep);
  return /^(Pictures|Downloads|Desktop|图片|下载|桌面)$/i.test(parts[0]) && !parts.some(p=>p.startsWith('.'));
}

// A Codex thread can reference its own generated images even when the project root differs.
function threadArtifact(file:string,ctx:ImageContext) {
  const client=ctx.codex;
  if (!ctx.assistant || !client || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(client.id)) return false;
  const parts=relative(client.home,file).split(sep);
  return parts[0]==='generated_images' && parts[1]===client.id ||
    parts[0]==='visualizations' && /^\d{4}$/.test(parts[1]) && /^\d\d$/.test(parts[2]) &&
    /^\d\d$/.test(parts[3]) && parts[4]===client.id;
}

export async function resolveMarkdownImage(path: string, workspace: string | null, ctx: ImageContext = {}): Promise<ImageResult> {
  if (!imageTypes.has(extname(path).toLowerCase()) || /^[\\/]{2}/.test(path) || /[\x00-\x1f]/.test(path)) return { status:403 };
  try {
    const home = await realpath(homedir()).catch(() => resolve(homedir()));
    const cwd = workspace && isAbsolute(workspace) ? await realpath(workspace).catch(() => undefined) : undefined;
    const project = cwd && cwd !== home && cwd !== parse(cwd).root ? cwd : undefined;
    if (!isAbsolute(path) && (!project || path.split(/[\\/]/).includes('..') || path.includes(':'))) return { status:403 };
    const input = resolve(project || home,path);
    const actual = await realpath(input);
    const roots = [tmpdir(), ...(process.platform === 'win32' ? [] : ['/mnt/data'])];
    const temp = await Promise.all(roots.map(root => realpath(root).catch(() => undefined)));
    if (!temp.some(root => root && contains(root,actual)) && !(project && contains(project,actual))) {
      if (relative(input,actual) !== '' || (!threadArtifact(actual,ctx) && !personalAttachment(actual,home,ctx) &&
          (project || (workspace && cwd !== home) || !await published(actual,home,ctx)))) return { status:403 };
    }
    const file = await nodeIo.openRegular(actual);
    try {
      if (file.info.size > MAX_IMAGE_BYTES) return { status:413 };
      if (!file.info.size) return { status:415 };
      const bytes = Buffer.from(await file.read(0, file.info.size));
      if (bytes.length !== file.info.size) return { status:404 };
      const format = imageFormat(bytes);
      if (!format) return { status:415 };
      return { status:200, data:'data:image/' + format + ';base64,' + bytes.toString('base64') };
    } finally { await file.close(); }
  } catch (e) { return { status: (e as NodeJS.ErrnoException).code === 'EACCES' ? 403 : 404 }; }
}

export async function readMarkdownImage(path: string, workspace: string | null) {
  return (await resolveMarkdownImage(path,workspace)).data;
}

function imageFormat(body: Buffer) {
  if (body.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return 'png';
  if (body.subarray(0,3).equals(Buffer.from('ffd8ff','hex'))) return 'jpeg';
  if (/^GIF8[79]a$/.test(body.toString('ascii',0,6))) return 'gif';
  if (body.toString('ascii',0,4) === 'RIFF' && body.toString('ascii',8,12) === 'WEBP') return 'webp';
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
  const valid = imageFormat(body) === format;
  if (valid && body.length <= MAX_IMAGE_BYTES) return { body, type: 'image/' + format };
}
