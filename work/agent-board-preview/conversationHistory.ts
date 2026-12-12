import { createInterface } from 'node:readline';
import { Readable, type Transform } from 'node:stream';
import * as zlib from 'node:zlib';
import type { OpenFile } from '../agent-lookout/src/collector/files/readOnlyIo.ts';
import type { SourceId } from '../agent-lookout/src/core/sessions/session.ts';
import type { ConversationEntry } from './types.ts';

export const CONVERSATION_PAGE_USERS = 20;
const codexChatEvents = new Set([
  'user_message', 'agent_message', 'task_started', 'turn_started', 'task_complete', 'turn_complete',
  'turn_completed', 'turn_aborted', 'task_aborted', 'turn_failed', 'task_failed', 'thread_rolled_back',
]);
const dshChatEvents = new Set(['turn/start', 'turn/end', 'user/message', 'assistant/message']);

function carriesConversation(source: SourceId, line: string): boolean {
  if (source === 'gemini-cli') return Boolean(line.trim()); // Gemini's patch records can revise any earlier message.
  let row;
  try { row = JSON.parse(line); } catch { return false; }
  if (source === 'codex') {
    const type = row?.payload?.type;
    return row?.type === 'response_item' && type === 'message'
      || row?.type === 'event_msg' && (codexChatEvents.has(type)
        || type === 'item_completed' && ['UserMessage', 'AgentMessage'].includes(row.payload?.item?.type));
  }
  if (source === 'claude-code') {
    return !row?.isSidechain && (row?.type === 'assistant' || row?.type === 'system' && row.subtype === 'turn_duration'
      || row?.type === 'user' && !(Array.isArray(row.message?.content) && row.message.content.some((block: { type?: string }) => block?.type === 'tool_result')));
  }
  if (source === 'deepseek-harness') return dshChatEvents.has(row?.type);
  return ['USER_INPUT', 'PLANNER_RESPONSE', 'ERROR_MESSAGE'].includes(row?.type);
}

/** Visit each transcript line and report whether the stream ended in an incomplete frame. */
export async function scanLogLines(file: OpenFile, compressed: boolean, visit: (line: string) => void) {
  const size = file.info.size;
  const zip = zlib as typeof zlib & { createZstdDecompress?: () => Transform & { bytesWritten: number } };
  if (compressed && !zip.createZstdDecompress) return true;
  async function* bytes() {
    let offset = 0;
    let data: Buffer = Buffer.alloc(0);
    const read = async () => {
      data = Buffer.from(await file.read(offset, Math.min(256 * 1024, size - offset)));
      if (!data.length) throw new Error('Transcript changed during read');
      offset += data.length;
    };
    while (data.length || offset < size) {
      if (!data.length) await read();
      if (!compressed) { yield data; data = Buffer.alloc(0); continue; }
      // Node may stop decoding at the first frame in a chunk. Keep the unused suffix,
      // including a partial next frame, and feed it into a fresh decoder.
      const decoder = zip.createZstdDecompress!();
      let consumed = 0;
      const feed = async () => {
        try {
          while (data.length) {
            const start = decoder.bytesWritten;
            await new Promise<void>((resolve, reject) => decoder.write(data, error => error ? reject(error) : resolve()));
            const count = decoder.bytesWritten - start;
            consumed += count;
            data = data.subarray(count);
            if (data.length || offset >= size) break;
            await read();
          }
          decoder.end();
        } catch (error) { decoder.destroy(error as Error); }
      };
      const writing = feed();
      try { yield* decoder; }
      finally { decoder.destroy(); }
      await writing;
      if (!consumed) throw new Error('Could not decode transcript frame');
    }
  }
  const input = Readable.from(bytes());
  const lines = createInterface({ input, crlfDelay: Infinity });
  let clipped = false;
  try {
    for await (const line of lines) visit(line);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'Z_BUF_ERROR') throw error;
    clipped = true; // A still-writing compressed transcript can end partway through a frame.
  } finally {
    lines.close();
    input.destroy();
  }
  return clipped;
}

/** Read large transcripts by line and retain conversation events, without holding tool output in memory. */
export async function readConversationLog(file: OpenFile, source: SourceId, compressed: boolean) {
  const selected: string[] = [];
  const clipped = await scanLogLines(file, compressed, line => {
    if (carriesConversation(source, line)) selected.push(line);
  });
  return { text: selected.join('\n'), clipped };
}

export function conversationPage(rows: ConversationEntry[], limit: number, before?: string, clipped = false) {
  const pageRole = rows.some(row => row.role === 'user') ? 'user' : 'assistant';
  const end = before ? rows.findIndex(row => row.id === before && row.role === pageRole) : rows.length;
  if (end < 0) return undefined;
  let messages = 0;
  let start = end;
  for (let i = end - 1; i >= 0; i--) {
    if (rows[i].role !== pageRole) continue;
    start = i;
    if (++messages === limit) break;
  }
  const conversation = rows.slice(start, end);
  const previousCursor = start < end && (start > 0 || (clipped && !before)) ? conversation[0].id : undefined;
  return { conversation, previousCursor };
}
