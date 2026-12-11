import { createHash } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import { redactTelemetry } from './redaction.ts';
import type { FileChange, Step, StepKind, Waiting } from './types.ts';

type Wire = Record<string, any>;
export const obj = (value: unknown): Wire => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Wire : {};
export const arr = (value: unknown): any[] => Array.isArray(value) ? value : [];
export const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
export const cut = (value: string, size: number) => Array.from(value.slice(0, size * 2)).slice(0, size).join('');
export function messageDigest(text: string, images: string[] = []) {
  const hash = createHash('sha256').update(text.replace(/\r\n?/g, '\n').trim());
  for (const image of images) hash.update('\0').update(image);
  return hash.digest('hex');
}
export function time(value: unknown): number | undefined {
  const at = num(value) ?? (typeof value === 'string' && value ? Date.parse(value) : NaN);
  return Number.isFinite(at) && at >= 0 ? Math.floor(at > 0 && at < 1e11 && typeof value === 'number' ? at * 1000 : at) : undefined;
}
export function clockMs(value: unknown) { const result = num(value); return result !== undefined ? Math.floor(result) : undefined; }
export function argsOf(value: unknown): Wire {
  if (typeof value !== 'string') return obj(value);
  try { return obj(JSON.parse(value)); } catch { return {}; }
}
export function content(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(content).filter(Boolean).join('\n');
  const block = obj(value);
  if (block.thought === true) return '';
  if (block.type && !/^(text|input_text|output_text|tool_result)$/i.test(block.type)) return '';
  return typeof block.text === 'string' ? block.text : block.content ? content(block.content) : '';
}
function plain(value: string) {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|$)/g, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0B-\x1F\x7F]/g, '');
}
export function stripContext(value: string) {
  const request = /<USER_REQUEST>\s*([\s\S]*?)<\/USER_REQUEST>/i.exec(value)?.[1];
  const body = request ?? value;
  const attachmentRequest = /(?:^|\n)## My request:\s*([\s\S]*)/i.exec(body)?.[1];
  return (attachmentRequest ?? body).replace(/<(INSTRUCTIONS|recommended_plugins|environment_context|environment_info|user_info|system-reminder|user-prompt-submit-hook|system_instruction|attachment|attached_files|workspace_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/^(?:# AGENTS\.md instructions|\[Image[^\]]*\]|\[attachment[^\]]*\])\s*$/gim, '')
    .replace(/<\/?image\b[^>]*>/gi, '').replace(/^\s*<user_query>\s*|\s*<\/user_query>\s*$/gi, '').trim();
}
export function display(value: unknown, size = 160, multiline = false): string | undefined {
  if (typeof value !== 'string') return;
  const text = redactTelemetry(plain(value));
  return cut((multiline ? text : text.replace(/\s+/g, ' ')).trim(), size) || undefined;
}
export const sentence = (value: unknown, size = 100) => display(typeof value === 'string' ? value.split(/\n|(?<=[。！？!?])\s*|(?<=\.)\s+/u).find(line => line.trim())?.replace(/^\s*(?:#{1,6}\s+|[-*]\s+)|\*\*|`/g, '') : undefined, size);
export function outputTail(text: string, failed = false): string | undefined {
  const lines = redactTelemetry(plain(text)).trimEnd().split('\n');
  const last = lines.slice(-40);
  const error = failed ? lines.slice(0, -40).reverse().find(line => /(?:\bfatal\b|\berror\b|traceback|exception|\bfailed\b|错误|失败)/i.test(line)) : undefined;
  if (error && !last.some(line => /(?:error|traceback|exception|failed|错误|失败)/i.test(line))) last.splice(0, 2, cut(error, 480), '…');
  let result = last.join('\n').trim();
  const bytes = Buffer.from(result);
  if (bytes.length > 4096) {
    const prefix = error ? cut(error, 160) + '\n…\n' : '';
    const suffix = bytes.subarray(bytes.length - (4096 - Buffer.byteLength(prefix))).toString('utf8').replace(/^�+/, '');
    result = prefix + suffix.split('\n').slice(prefix ? -38 : -40).join('\n');
  }
  return result || undefined;
}
export const duration = (value: unknown): number | undefined => num(value) ?? (num(obj(value).secs) !== undefined ? Math.round(obj(value).secs * 1000 + (num(obj(value).nanos) ?? 0) / 1e6) : undefined);
export const durationLabel = (ms: number) => ms >= 60_000 ? `${+(ms / 60_000).toFixed(1)} 分` : ms >= 1000 ? `${+(ms / 1000).toFixed(1)} 秒` : `${Math.round(ms)} 毫秒`;
export const fileLabel = (value: string) => value.replace(/\/$/, '').split('/').at(-1) || value;
const quoted = (value: string) => `"${value.replace(/^['"]|['"]$/g, '')}"`;
const fileLike = (value: string) => /(?:^\.\.?\/|\/|\.[\w-]{1,9}$)/.test(value) && !/^[-\d,]+$/.test(value);
const compactPaths = (paths: string[]) => paths.slice(0, 3).map(fileLabel).join('、') + (paths.length > 3 ? ` 等 ${paths.length} 个文件` : '');
const literal = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/y;
export function commandText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const strings = value.filter((item): item is string => typeof item === 'string');
    if (strings.length > 2 && /(?:^|\/)(?:bash|sh|zsh|fish|pwsh)$/.test(strings[0]) && /^-[a-z]*c$/i.test(strings[1])) return strings[2];
    return strings.length ? strings.map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ') : undefined;
  }
  return typeof value === 'string' ? value : undefined;
}
type Action = { kind: StepKind; title: string; command?: string; cwd?: string; paths?: string[]; diff?: Step['diff']; changes?: FileChange[]; waiting?: Waiting; pollId?: string; operation?: string };
function semanticOp(path: string, value: unknown): FileChange {
  const change = obj(value);
  const type = String(obj(change.kind).type ?? change.kind ?? change.type ?? change.op ?? Object.keys(change)[0] ?? '').toLowerCase();
  return { path, op: ['add', 'create'].includes(type) ? 'add' : ['delete', 'remove'].includes(type) ? 'delete' : ['update', 'modify', 'edit'].includes(type) ? 'modify' : 'unknown' };
}
export function editAction(value: unknown, path?: string, op?: FileChange['op']): Action {
  const changes = new Map<string, FileChange>();
  let patch = '';
  if (typeof value === 'string') {
    patch = value;
    for (const match of value.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)) changes.set(match[2].trim(), semanticOp(match[2].trim(), { kind: match[1] }));
    for (const match of value.matchAll(/^\*\*\* Move to: (.+)$/gm)) changes.set(match[1].trim(), { path: match[1].trim(), op: 'add' });
  } else {
    const entries = Array.isArray(value) ? value.map(entry => [entry?.path, entry]) : Object.entries(obj(value));
    for (const [file, change] of entries) if (typeof file === 'string' && file) {
      changes.set(file, semanticOp(file, change));
      const record = obj(change);
      const movedTo = display(record.move_path ?? obj(record.kind).move_path ?? record.update?.move_path, 900);
      if (movedTo) { changes.set(file, { path: file, op: 'delete' }); changes.set(movedTo, { path: movedTo, op: 'add' }); }
      const text = record.content ?? record[changes.get(file)?.op ?? '']?.content;
      const symbol = changes.get(file)?.op === 'add' ? '+' : changes.get(file)?.op === 'delete' ? '-' : undefined;
      const coded = typeof text === 'string' && symbol ? text.replace(/\n$/, '').split('\n').map(line => symbol + line).join('\n') : undefined;
      for (const diff of [record.diff, record.unified_diff, record.update?.unified_diff, coded]) {
        if (typeof diff === 'string') { patch += '\n' + diff; break; }
      }
    }
  }
  if (path && !changes.has(path)) changes.set(path, { path, op: op ?? 'modify' });
  const paths = [...changes.keys()];
  const added = (patch.match(/^\+(?!\+\+)/gm) ?? []).length;
  const removed = (patch.match(/^-(?!--)/gm) ?? []).length;
  const verb = changes.size && [...changes.values()].every(change => change.op === 'add') ? '新增' : changes.size && [...changes.values()].every(change => change.op === 'delete') ? '删除' : '修改';
  return { kind: 'edit', title: paths.length ? `${verb} ${compactPaths(paths)}` : '应用文件补丁', paths: paths.length ? paths : undefined, diff: added || removed ? { added, removed } : undefined, changes: [...changes.values()] };
}

// Read the first useful operation without evaluating shell input. Keep quoted
// separators inside their argument, including values in NAME="a b; c".
function primaryCommand(command: string) {
  // A pasted message in a heredoc is data, not another shell command.
  const source = command.replace(/\\\r?\n/g, ' ')
    .replace(/^[ \t]*\w+=\$\(cat[ \t]+<<-?[ \t]*['"]?(\w+)['"]?[ \t]*\n[\s\S]*?(?:^\t*\1[ \t]*\n[ \t]*\)|(?![\s\S]))/gm, '');
  const words = source.match(/#[^\n]*|&&|[;|\n]|(?:\\.|\$\([^()\n]*\)|"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'\\;|&])+/g) ?? [];
  let fallback: string[] = [];
  let args: string[] = [];
  for (const word of [...words, '\n']) {
    if (word.startsWith('#')) continue;
    if (!/^(?:&&|[;|\n])$/.test(word)) {
      args.push(word.replace(/^(['"])(.*)\1$/s, '$2'));
      continue;
    }
    let background = false;
    let i = 0;
    while (i < args.length) {
      const name = basename(args[i]);
      if (/^[A-Za-z_]\w*=/.test(args[i])) { i++; continue; }
      if (!/^(?:env|nohup|setsid|timeout|npx)$/.test(name)) break;
      if (name === 'nohup' || name === 'setsid') background = true;
      i++;
      while (args[i]?.startsWith('-')) {
        const option = args[i++];
        if (/^(?:-[skCu]|--signal|--kill-after|--chdir|--unset)$/.test(option)) i++;
        if (option === '--') break;
      }
      if (name === 'timeout' && /^\d+(?:\.\d+)?[smhd]?$/.test(args[i])) i++;
    }
    const tokens = args.slice(i);
    args = [];
    if (!tokens.length) continue;
    tokens[0] = basename(tokens[0]);
    if (['set', 'export'].includes(tokens[0])) continue;
    if (!['cd', 'sleep'].includes(tokens[0])) return { tokens, background };
    fallback = tokens;
  }
  return { tokens: fallback, background: false };
}

function requestTarget(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (/^(?:-[uHbdFoT]|--(?:user|proxy-user|header|cookie|data(?:-\w+)?|form|output|upload-file))$/.test(token)) { i++; continue; }
    const explicit = /^https?:\/\//i.test(token);
    if (!explicit && !/^(?:localhost|127(?:\.\d+){3}|\[::1\]|[\w.-]+\.\w+:\d+)(?:[:/]|$)/i.test(token)) continue;
    try {
      const url = new URL(explicit ? token : 'http://' + token);
      return (explicit ? url.origin : url.host) + (url.pathname === '/' ? '' : url.pathname);
    } catch { /* Ignore malformed arguments. */ }
  }
}

export function describeCommand(raw: string, cwd?: string): Action {
  const safe = raw.replace(/((?:^|[\s;])(?:\w+_)?(?:TOKEN|SECRET)=)(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi, '$1[已隐藏]');
  let command = display(safe, 2000, true);
  const { tokens, background } = primaryCommand(command ?? '');
  if (/^(?:npm|pnpm|yarn)$/.test(tokens[0]) && /^(?:--prefix|--dir|--cwd)$/.test(tokens[1])) tokens.splice(1, 2);
  const [program, ...rest] = tokens;
  const primary = tokens.join(' ');
  if (program === 'curl') command = command?.replace(/((?:^|\s)(?:-u\s*|--(?:proxy-)?user(?:\s+|=)))(?:"[^"]*"|'[^']*'|\S+)/g, '$1[已隐藏]');
  const paths = rest.filter(token => !token.startsWith('-') && fileLike(token)).slice(0, 8);
  const fields = { command, cwd: cwd && (isAbsolute(cwd) || cwd.startsWith('~/')) ? cwd : undefined, operation: program || undefined };
  if (!program) return { ...fields, kind: 'command', title: '设置运行环境' };
  if (program === 'cd') return { ...fields, kind: 'command', title: `切换目录 ${rest.at(-1) ?? '~'}` };
  if (program === 'tsc') return { ...fields, kind: 'command', title: '类型检查 tsc' };
  if (program === 'vite' && (!rest.length || /^(?:dev|serve|preview|--host|--port)$/.test(rest[0]))) {
    return { ...fields, kind: 'command', title: rest[0] === 'preview' ? '预览 Vite 构建' : '启动 Vite 开发服务' };
  }
  if (background && program === 'node' && /\bserver\.[cm]?[jt]s\b/.test(primary)) return { ...fields, kind: 'command', title: `后台启动服务：${fileLabel(rest.find(token => /server\.[cm]?[jt]s$/.test(token)) ?? 'Node')}` };
  if (program === 'sleep') return { ...fields, kind: 'wait', title: '等待' };
  if (program === 'apply_patch' && /^\*\*\* (?:Add|Update|Delete) File:/m.test(raw)) return { ...fields, ...editAction(raw) };
  if (['pytest', 'py.test'].includes(program) || /^(?:python\S*\s+-m\s+(?:pytest|unittest)|(?:npm|pnpm|yarn|bun|go|cargo|uv)\s+(?:run\s+)?test\b|(?:node|deno)\s+(?:--[^\s]+\s+)*--test\b|(?:jest|vitest|ctest|make\s+test)\b)/.test(primary)) {
    const runner = program.startsWith('python') && rest[0] === '-m' ? rest[1] : /^(npm|pnpm|yarn|bun|go|cargo|uv|make)$/.test(program) ? `${program} test` : program;
    const targets = paths.join(' ');
    return { ...fields, kind: 'command', title: `跑测试 ${runner}${targets ? ' ' + targets : ''}`, paths: paths.length ? paths : undefined };
  }
  if (['rg', 'grep', 'egrep', 'ag'].includes(program)) {
    const searchArgs: string[] = [];
    for (let index = 0; index < rest.length; index++) {
      const token = rest[index];
      if (/^(?:--?glob|-g|-A|-B|-C|-m|--max-count|-t|-T|--type|--type-not)$/.test(token)) index++;
      else if (!token.startsWith('-')) searchArgs.push(token);
    }
    return { ...fields, kind: 'read', title: searchArgs.length ? `搜索代码 ${quoted(searchArgs[0])}` : `列出匹配文件${paths.length ? '：' + compactPaths(paths) : ''}`, paths: searchArgs.slice(1).filter(fileLike) };
  }
  if (['cat', 'sed', 'head', 'tail', 'less', 'nl', 'wc', 'stat', 'file', 'readlink', 'realpath', 'sha256sum'].includes(program)) {
    const target = paths.at(-1) ?? (program === 'sed' ? undefined : rest.filter(item => !item.startsWith('-') && !/^\d+$/.test(item)).at(-1));
    const action = program === 'sha256sum' ? '校验' : program === 'wc' ? '统计' : program === 'tail' ? '查看 tail' : '查看';
    return { ...fields, kind: 'read', title: target ? `${action} ${fileLabel(target)}` : `${action}管道输入（${program}）`, paths: target ? [target] : undefined };
  }
  if (['ls', 'find', 'tree', 'du'].includes(program)) return { ...fields, kind: 'read', title: `${program === 'find' ? '查找文件' : program === 'du' ? '统计目录大小' : '列出目录'}：${rest.find(token => !token.startsWith('-')) ?? '.'}` };
  if (/^(?:(?:npm|pnpm|yarn|bun)\s+(?:ci|install|add)\b|(?:pip\S*|uv\s+pip)\s+install\b|(?:uv\s+sync|apt(?:-get)?\s+install)\b)/.test(primary)) return { ...fields, kind: 'command', title: `安装依赖 ${program} ${rest[0] ?? 'install'}` };
  if (program === 'git') {
    const sub = rest.find((token, index) => !token.startsWith('-') && rest[index - 1] !== '-C') ?? '';
    const git: Record<string, string> = { status: '检查 Git 工作区', diff: '查看 Git 改动', log: '查看 Git 提交历史', show: '查看 Git 对象', clone: '克隆 Git 仓库', fetch: '获取 Git 更新', pull: '拉取 Git 更新', push: '推送 Git 变更', branch: '检查 Git 分支', rev: '检查 Git 引用' };
    return { ...fields, kind: ['status', 'diff', 'log', 'show', 'branch', 'rev-parse'].includes(sub) ? 'read' : 'command', title: (git[sub] ?? (sub === 'rev-parse' ? git.rev : `运行 Git 子命令 ${sub}`)) + (paths.length ? '：' + compactPaths(paths) : '') };
  }
  if (['curl', 'wget'].includes(program)) {
    return { ...fields, kind: 'command', title: `请求接口 ${requestTarget(rest) ?? program}` };
  }
  if (program === 'ss' || program === 'lsof') return { ...fields, kind: 'read', title: `检查监听与连接${rest.join(' ').match(/(?:sport\s*=\s*:\s*|TCP:)(\d+)/i)?.[1] ? `：端口 ${rest.join(' ').match(/(?:sport\s*=\s*:\s*|TCP:)(\d+)/i)?.[1]}` : ''}` };
  if (program === 'ps' || program === 'top' || program === 'pgrep') return { ...fields, kind: 'read', title: `检查运行进程（${program}）` };
  if (['mkdir', 'cp', 'mv', 'rm', 'touch'].includes(program) && rest.some(token => !token.startsWith('-'))) {
    const action = { mkdir: '创建目录', cp: '复制文件', mv: '移动文件', rm: '清理路径', touch: '创建或更新时间戳' }[program];
    return { ...fields, kind: 'command', title: `${action}：${rest.filter(token => !token.startsWith('-')).slice(-2).map(fileLabel).join('、')}` };
  }
  if (/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|vite\s+build|(?:go|cargo)\s+build|cmake|make|ninja)(?:\s|$)/.test(primary)) return { ...fields, kind: 'command', title: `构建项目（${program}）` };
  if (/^(?:python[\d.]*|node|bash|sh|perl|ruby|awk|\$\w+)$/.test(program)) {
    const script = rest.find(token => /\.(?:py|mjs|cjs|ts|js|sh|rb|pl)$/.test(token));
    const visibleLine = raw.split('\n').slice(1).find(line => /^\s*(?:#(?![!#])\s*\S|(?:def|function|class)\s+\w)/.test(line));
    return { ...fields, kind: 'command', title: `运行脚本：${script ? fileLabel(script) : display(visibleLine?.replace(/^\s*#\s*/, ''), 48) ?? `${program} ${primary.includes('<<') ? '内联脚本' : '脚本'}`}` };
  }
  return { ...fields, kind: 'command', title: `运行程序：${program}${paths.length ? ' · ' + compactPaths(paths) : ''}` };
}

export function describeTool(name: string, payload: unknown): Action {
  const args = argsOf(payload);
  const short = name.split(/[./:]/).at(-1) ?? name;
  const normal = short.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`).replace(/^_/, '').toLowerCase();
  const path = display(args.file_path ?? args.filePath ?? args.Path ?? args.path ?? args.AbsolutePath ?? args.TargetFile ?? args.TargetFilePath ?? args.target_file ?? args.dir_path, 900);
  const command = commandText(args.cmd ?? args.command ?? args.CommandLine ?? args.command_line);
  const cwd = display(args.workdir ?? args.cwd ?? args.Cwd ?? args.DirectoryPath, 900);
  const query = display(args.query ?? args.Query ?? args.pattern ?? args.search_query?.[0]?.q ?? args.queries?.[0]?.q ?? args.queries?.[0] ?? args.SearchTerm ?? args.QueryText, 140);
  if (/^write_stdin$|^command_status$|^poll_command$/.test(normal)) return { kind: 'wait', title: '查看后台命令输出', pollId: String(args.session_id ?? args.CommandId ?? args.command_id ?? '') || undefined };
  if (/^(sleep|wait_seconds|delay)$/.test(normal)) return { kind: 'wait', title: '等待' };
  if (/^(?:exec_command|bash|shell|shell_command|run_shell_command|run_command|terminal|terminal_exec|execute_command|shell_exec)$/.test(normal) && command) return describeCommand(command, cwd);
  if (/apply_patch|^patch$/.test(normal)) return editAction(typeof payload === 'string' && !Object.keys(args).length ? payload : args.patch ?? args.input ?? args.changes, path);
  if (/^(edit|multi_edit|write|write_to_file|str_replace_editor|replace|edit_file|write_file|replace_file_content|multi_replace_file_content|delete_file|create_file|update_file)$/.test(normal)) return editAction(undefined, path, normal.startsWith('delete') ? 'delete' : normal.startsWith('create') ? 'add' : /^(?:write|write_file|write_to_file)$/.test(normal) ? 'unknown' : 'modify');
  if (/^(read|read_file|view_file|view_file_outline|list_directory|ls|glob|grep|grep_search|search_file_content|find_by_name)$/.test(normal)) {
    return { kind: 'read', title: query ? `搜索代码 ${quoted(query)}` : path ? `${/list|^ls$/.test(normal) ? '列出目录' : '查看'} ${fileLabel(path)}` : `查找文件：${display(args.glob_pattern ?? args.glob ?? args.Pattern, 90) ?? short}`, paths: path ? [path] : undefined };
  }
  if (/search_web|web_search|^web$|^web__run$|^google_web_search$|^search$/.test(normal) && (query || /web/.test(normal))) return { kind: 'search', title: query ? `检索：${quoted(query)}` : `检索网页：${display(args.url, 100) ?? short}` };
  if (/^(?:spawn_agent|task|agent|start_task|delegate_to_agent|launch_subagent|wait_agent|wait_agents|close_agent|send_input|manage_task|followup_task|resume_agent)$/.test(normal)) {
    const target = sentence(args.description ?? args.message ?? args.task ?? args.prompt ?? args.goal ?? args.TaskId ?? args.target ?? arr(args.targets)[0], 100);
    const verb = /wait/.test(normal) ? '等待子 Agent' : /close/.test(normal) ? '关闭子 Agent' : /send|followup/.test(normal) ? '通知子 Agent' : normal === 'manage_task' ? `管理子任务（${display(args.Action, 30) ?? '更新'}）` : '启动子 Agent';
    return { kind: 'agent', title: `${verb}：${target ?? short}`, operation: verb === '启动子 Agent' ? 'spawn' : normal };
  }
  if (/update_plan|todo_write|update_steps|todowrite|write_todos/.test(normal)) return { kind: 'plan', title: '更新任务计划' };
  if (/request_user_input|ask_question|ask_user_question|askuserquestion|request_approval|permission_request/.test(normal)) {
    const reason = /approval|permission/.test(normal) ? 'permission' : 'question';
    const text = display(arr(args.questions).map(question => typeof question === 'string' ? question : question?.question ?? question?.title ?? question?.header ?? '').filter(Boolean).join('；') || args.question || args.reason || (command ? describeCommand(command).title : undefined), 240);
    return { kind: 'approval', title: `${reason === 'question' ? '等你回答' : '等你批准'}${text ? '：' + text : ''}`, waiting: { reason, text } };
  }
  const subject = display(args.title ?? args.toolSummary ?? args.description ?? args.name ?? args.url ?? args.target ?? args.Action ?? args.task, 95);
  if (normal === 'schedule') return { kind: 'tool', title: `安排计划任务${subject ? '：' + subject : ''}` };
  if (/^(?:exec|run_code|execute_script)$/.test(normal)) return { kind: 'tool', title: `运行脚本：${subject ?? scriptLead(typeof payload === 'string' && !Object.keys(args).length ? payload : args.code ?? args.script ?? args.input) ?? short}` };
  return { kind: 'tool', title: `${short}${subject ? '：' + subject : path ? '：' + fileLabel(path) : query ? '：' + query : ''}`, paths: path ? [path] : undefined };
}

export function scriptLead(source: unknown) {
  return typeof source === 'string' ? display(source.split('\n').find(line => line.trim() && !/^\s*(?:\/\/|@exec)/.test(line)), 72) : undefined;
}

export function standaloneScriptPatch(source: string): Action | undefined {
  const body = source.replace(/^\s*\/\/\s*@exec:[^\n]*\n/, '');
  const call = /^\s*(?:(?:const|let)\s+([\w$]+)\s*=\s*|(text\s*\(\s*))?await\s+(?:tools|tool)\.apply_patch\(\s*/.exec(body);
  if (!call) return;
  literal.lastIndex = call[0].length;
  const argument = literal.exec(body)?.[0];
  if (!argument) return;
  const tail = body.slice(literal.lastIndex).replace(/\s/g, '');
  const expected = call[2] ? '))' : ')';
  if (tail !== expected && tail !== expected + ';' && !(call[1] && tail === `);text(${call[1]});`)) return;
  let patch: string | undefined;
  try {
    if (argument.startsWith('"')) patch = JSON.parse(argument);
    else if (argument.startsWith('`') && !argument.includes('${') && !argument.includes('\\')) patch = argument.slice(1, -1);
  } catch { return; }
  if (!patch?.trimStart().startsWith('*** Begin Patch')) return;
  const action = editAction(patch);
  if (action.changes?.length) return action;
}

export function scriptActions(source: string): Action[] {
  const result: Action[] = [];
  const block = source.slice(0, 128_000);
  const tokens = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|\b(?:tools|tool)\.([\w]+)\s*\(/g;
  for (const match of block.matchAll(tokens)) {
    if (!match[2]) continue;
    if (result.length >= 24) break;
    const start = match.index! + match[0].length;
    let balance = 1;
    let end = start;
    for (; end < block.length && balance; end++) {
      if (['"', "'", '`'].includes(block[end])) {
        literal.lastIndex = end;
        if (literal.exec(block)) end = literal.lastIndex - 1;
      } else if (block[end] === '(') balance++;
      else if (block[end] === ')') balance--;
    }
    const following = block.slice(start, Math.min(end, start + 16_000));
    const inner: Wire = {};
    for (const parameter of following.matchAll(/\b(cmd|command|workdir|query|q|title|task|message|description|path|duration_ms|session_id|seconds|url|file_path|pattern|target|summary|prompt)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\d+(?:\.\d+)?)/g)) {
      if (inner[parameter[1]] !== undefined) continue;
      try { inner[parameter[1]] = JSON.parse(parameter[2]); } catch { inner[parameter[1]] = parameter[2].slice(1, -1); }
    }
    if (inner.q && !inner.query) inner.query = inner.q;
    if (/exec_command|^bash$|run_command/.test(match[2]) && !inner.command && !inner.cmd) {
      result.push({ kind: 'tool', title: `运行脚本命令：${scriptLead(following) ?? match[2]}` });
    } else result.push(describeTool(match[2], inner));
  }
  return result;
}

export function commandResult(value: unknown, expectTestCounts = false) {
  const data = obj(value);
  const structured = obj(data.structuredContent ?? data.structured_content ?? data.result);
  const raw = typeof value === 'string' || Array.isArray(value) ? content(value) : content(data.output ?? data.aggregated_output ?? data.formatted_output ?? data.content ?? data.text ?? structured.output) || [data.stdout ?? structured.stdout, data.stderr ?? structured.stderr].filter(part => typeof part === 'string' && part).join('\n');
  const exitCode = num(data.exit_code ?? data.exitCode ?? data.ExitCode ?? structured.exitCode ?? structured.exit_code) ?? (() => {
    const code = raw.slice(0, 1600).match(/^(?:Process|Command) exited with code\s+(-?\d+)|^Exit code:\s*(-?\d+)/im);
    return code ? Number(code[1] ?? code[2]) : undefined;
  })();
  const sessionId = raw.slice(0, 1600).match(/Process running with session ID\s+(\d+)|Background command ID:\s*([\w.-]+)|Command ID:\s*([\w.-]+)/i);
  const seconds = raw.slice(0, 1600).match(/Wall time:\s*([\d.]+)\s*seconds?/i);
  const backendId = data.session_id ?? data.commandId ?? structured.sessionId ?? (sessionId?.[1] ?? sessionId?.[2] ?? sessionId?.[3]);
  const measured = duration(data.duration_ms ?? data.durationMs ?? data.duration ?? structured.durationMs) ?? (seconds ? Math.round(Number(seconds[1]) * 1000) : undefined);
  const tail = raw.replace(/^[\s\S]{0,1800}?^(?:Final output|Command output|Output):\s*\n/im, '');
  const fails = expectTestCounts ? [...tail.matchAll(/\b(\d+)\s+failed\b|Tests:\s*(\d+)\s+failed\b|FAILURES!!!.*?Failures:\s*(\d+)|FAILED \([^\n]*?(?:failures|errors)=(\d+)/gi)] : [];
  const failureCount = fails.length ? Math.max(...fails.map(match => Number(match[1] ?? match[2] ?? match[3] ?? match[4]))) : undefined;
  const failed = (exitCode !== undefined && exitCode !== 0) || data.isError === true || data.is_error === true || data.success === false || /^(failed|failure|error|cancelled|canceled|aborted|denied|rejected|errored|timed_out)$/i.test(String(data.status ?? '')) || (exitCode === undefined && (failureCount ?? 0) > 0);
  return { exitCode, output: outputTail(tail, failed), durationMs: measured, failed, failureCount, backendId: backendId === undefined ? undefined : String(backendId), background: backendId !== undefined && exitCode === undefined && !failed };
}
