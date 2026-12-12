import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { limitedBytes, SyncError, type BoardRequest, type BoardReply } from './syncProtocol.ts';
import type { Task } from './types.ts';

type Status = 'pending' | 'accepted' | 'working' | 'delivered' | 'verified' | 'rejected' | 'cancelled';
type Delivery = 'sending' | 'queued' | 'processing' | 'completed' | 'unconfirmed' | 'interrupted' | 'rejected' | 'deleted';
type Endpoint = Pick<Task, 'id' | 'tool' | 'title' | 'surface' | 'status'> & {
  deviceName?: string; deviceOnline?: boolean; deviceDataStale?: boolean; deviceReconnecting?: boolean;
};
type Entry = {
  id: string; title: string; instruction: string; acceptanceCriteria?: string;
  fromTaskId?: string; fromTool?: string; fromTitle?: string;
  toTaskId: string; toTool: string; toTitle: string; toDevice?: string;
  status: Status; createdAt: number; updatedAt: number; revision: number;
  receiptId?: string; delivery?: Delivery; deliverable?: string; reviewNote?: string; deliveredAt?: number;
  events: { status: Status; at: number; note: string }[];
};
type Transfer = (device: string, request: BoardRequest) => Promise<BoardReply>;
type Context = { tasks: Endpoint[]; transfer: Transfer; local?: boolean };
type Payload = Record<string, unknown>;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const conflict = () => new SyncError(409, '协作单已变化，请刷新后再操作。');
const required = (value: unknown, max: number) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new SyncError(400, '请检查必填信息和文本长度。');
  return value.trim();
};
const optional = (value: unknown, max: number) => value == null || value === '' ? undefined : required(value, max);
function message(row: Entry) {
  const title = row.instruction.split('\n', 1)[0] === row.title ? '【协作任务】' : `【协作任务】${row.title}`;
  return [title, row.instruction,
    row.acceptanceCriteria && '验收标准\n' + row.acceptanceCriteria,
    row.reviewNote && '修改意见\n' + row.reviewNote, '请简报结论、验证证据和未解决的问题。'].filter(Boolean).join('\n\n');
}

export function createDelegations(statePath?: string) {
  const file = process.env.BOARD_DELEGATIONS_DB || join(statePath ? dirname(statePath)
    : fileURLToPath(new URL('../../logs/', import.meta.url)), 'delegations.sqlite');
  let db: DatabaseSync | undefined;
  function store() {
    if (db) return db;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, 'a', 0o600));
    const opened = new DatabaseSync(file);
    try {
      opened.exec(`PRAGMA busy_timeout = 800;
        CREATE TABLE IF NOT EXISTS delegations(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL);`);
    } catch (e) { opened.close(); throw e; }
    return db = opened;
  }

  function load(id: string, local?: boolean): Entry | undefined {
    const row = store().prepare('SELECT data FROM delegations WHERE id=?').get(id);
    if (!row) return;
    const item = JSON.parse(String(row.data)) as Entry;
    if (local && (!item.toTaskId.startsWith('local|') || (item.fromTaskId && !item.fromTaskId.startsWith('local|')))) return;
    return item;
  }

  function save(item: Entry, status: Status, note: string, patch: Partial<Entry> = {}) {
    const at = Math.max(Date.now(), item.updatedAt + 1);
    const next: Entry = { ...item, ...patch, status, updatedAt: at, revision: item.revision + 1,
      events: [...item.events.slice(-29), { status, at, note }] };
    const changes = store().prepare('UPDATE delegations SET data=?, revision=?, updated=? WHERE id=? AND revision=?')
      .run(JSON.stringify(next), next.revision, at, item.id, item.revision).changes;
    if (changes !== 1) throw conflict();
    return next;
  }

  function create(body: Payload, ctx: Context) {
    const id = required(body.requestId, 36);
    if (!uuid.test(id) || body.dispatch) throw new SyncError(400, '请先保存协作单，核对后单独发送。');
    const toTaskId = required(body.toTaskId, 500);
    const fromTaskId = optional(body.fromTaskId, 500);
    const title = required(body.title, 80);
    const instruction = required(body.instruction, 5500);
    const acceptanceCriteria = optional(body.acceptanceCriteria, 1200);
    const existing = load(id, ctx.local);
    if (existing) {
      if (existing.toTaskId !== toTaskId || existing.fromTaskId !== fromTaskId || existing.title !== title
        || existing.instruction !== instruction || existing.acceptanceCriteria !== acceptanceCriteria) throw conflict();
      return existing;
    }
    const from = ctx.tasks.find(t => t.id === fromTaskId);
    const to = ctx.tasks.find(t => t.id === toTaskId);
    if (!from || !to || to.id === from.id) throw new SyncError(400, '请选择不同的领导者和成员会话。');
    if (from.deviceOnline === false || from.deviceDataStale || from.deviceReconnecting) {
      throw new SyncError(409, '领导者设备暂不可用，请重新选择。');
    }
    const now = Date.now();
    const item: Entry = { id, title, instruction, acceptanceCriteria, fromTaskId, fromTitle: from.title, fromTool: from.tool,
      toTaskId, toTitle: to.title, toTool: to.tool, toDevice: to.deviceName, status: 'pending', revision: 1,
      createdAt: now, updatedAt: now, events: [{ at: now, status: 'pending', note: '已保存，尚未发送' }] };
    if (!store().prepare('INSERT OR IGNORE INTO delegations VALUES (?,?,?,?)').run(id, 1, now, JSON.stringify(item)).changes) throw conflict();
    return item;
  }

  async function update(id: string, action: string, body: Payload, ctx: Context) {
    const item = load(id, ctx.local);
    if (!item) throw new SyncError(404, '未找到协作单。');
    if (item.revision !== body.revision || item.status === 'verified' || item.status === 'cancelled') throw conflict();
    const draft = item.status === 'pending' || item.status === 'rejected';
    const review = item.status === 'delivered';
    if (action === 'cancel') return save(item, 'cancelled', '已停止跟踪，原会话不受影响');
    if (action === 'deliver' && !review) {
      const deliverable = required(body.deliverable, 2400);
      return save(item, 'delivered', '手动登记交付', { deliverable, deliveredAt: Date.now() });
    }
    if (action === 'verify' && review) return save(item, 'verified', '已验收');
    if (action === 'reject' && review) {
      const reviewNote = required(body.note, 900);
      return save(item, 'rejected', '退回修改，尚未重发', { reviewNote, delivery: undefined, receiptId: undefined });
    }
    if (!(action === 'dispatch' && draft && !item.receiptId) && !(action === 'check' && item.receiptId && !review)) throw conflict();
    const target = ctx.tasks.find(t => t.id === item.toTaskId);
    if (!target || target.tool !== item.toTool || target.deviceOnline === false || target.deviceReconnecting || target.deviceDataStale)
      throw new SyncError(409, '目标会话已离线或数据过期，请先检查设备。');
    const separator = target.id.indexOf('|');
    if (separator < 1) throw new SyncError(400, '缺少目标设备。');
    const device = target.id.slice(0, separator);
    const path = '/api/v2/tasks/' + encodeURIComponent(target.id.slice(separator + 1)) + '/messages';
    const exchange = async (query: string, data?: Payload) => {
      const result = await ctx.transfer(device, { method: data ? 'POST' : 'GET', path: path + query, body: data ? JSON.stringify(data) : undefined });
      if (result.status !== 200) throw new SyncError(502, '目标会话没有返回有效回执。');
      return JSON.parse(Buffer.from(result.body, 'base64').toString('utf8'));
    };
    const state = await exchange('?limit=1');
    let current = item;
    let receipt;
    if (action === 'dispatch') {
      if (state.mode !== 'queue' && state.mode !== 'resume') throw new SyncError(409, '目标会话当前不支持直接投递，可复制指令手动转交。');
      const receiptId = randomUUID();
      // Commit the request ID before any write to the upstream client. Only the CAS winner can send.
      current = save(item, 'accepted', '开始投递', { delivery: 'sending', receiptId, deliverable: undefined, deliveredAt: undefined });
      try { receipt = await exchange('', { requestId: receiptId, text: message(item), mode: state.mode }); }
      catch { /* A lost reply is not evidence that delivery failed. */ }
    } else {
      receipt = state.messages?.find((r: Payload) => r.id === item.receiptId);
      if (!receipt) receipt = (await exchange('?receipt=' + item.receiptId)).receipt;
    }
    const linked = receipt?.id === current.receiptId;
    const delivery: Delivery = linked && ['sending','queued','processing','completed','interrupted','rejected','deleted','unconfirmed'].includes(receipt.state)
      ? receipt.state : 'unconfirmed';
    if (delivery === 'completed') {
      const entries = Array.isArray(state.conversation) ? state.conversation : [];
      const input = receipt.conversationMessageId && entries.find((m: Payload) => m.role === 'user' && m.id === receipt.conversationMessageId);
      const output = input?.turnId && entries.findLast((m: Payload) => m.turnId === input.turnId && m.role === 'assistant' && m.phase === 'final');
      const text = typeof output?.text === 'string' ? output.text.slice(0, 2400) : undefined;
      return save(current, 'delivered', '该指令对应的回合已结束', { delivery, deliveredAt: Date.now(),
        deliverable: text || '原客户端已确认本轮完成，请打开目标会话核对结果。' });
    }
    if (['rejected','interrupted','deleted'].includes(delivery)) {
      return save(current, 'pending', delivery === 'interrupted' ? '执行中止' : '客户端拒绝或撤销了消息', { delivery, receiptId: undefined });
    }
    const status = delivery === 'processing' && receipt?.deliveryConfirmed === true ? 'working' : 'accepted';
    if (delivery === current.delivery && status === current.status) return current;
    return save(current, status, status === 'working' ? '原客户端已确认收到' :
      delivery === 'queued' ? '已排队' : '等待原客户端确认', { delivery });
  }

  async function handle(request: IncomingMessage, url: URL, origin: string, ctx: Context) {
    const path = /^\/api\/v2\/delegations(?:\/([a-f\d-]+)\/(dispatch|check|deliver|verify|reject|cancel))?$/.exec(url.pathname);
    if (!path || url.search) throw new SyncError(404, '没有此协作接口。');
    const view = (item: Entry) => ({ ...item, message: message(item) });
    if (request.method === 'GET' && !path[1]) {
      const condition = ctx.local ? `WHERE substr(json_extract(data,'$.toTaskId'),1,6)='local|' AND
        coalesce(substr(json_extract(data,'$.fromTaskId'),1,6),'local|')='local|'` : '';
      const rows = store().prepare(`SELECT data FROM delegations ${condition}
        ORDER BY json_extract(data,'$.status') IN ('verified','cancelled'), updated DESC LIMIT 200`).all();
      return { items: rows.map(r => view(JSON.parse(String(r.data)))) };
    }
    if (request.method !== 'POST' || request.headers.origin !== origin || request.headers['x-agent-lookout-action'] !== 'board-delegation'
      || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')
      || !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new SyncError(403, '请在看板内操作。');
    const bytes = await limitedBytes(request.iterator({ destroyOnReturn: false }), 32768);
    let body;
    try { body = JSON.parse(bytes.toString('utf8')); } catch { throw new SyncError(400, '无效请求。'); }
    if (!body || Array.isArray(body) || typeof body !== 'object') throw new SyncError(400, '无效请求。');
    return view(path[1] ? await update(path[1], path[2], body, ctx) : create(body, ctx));
  }
  return { handle, close: () => db?.close() };
}
