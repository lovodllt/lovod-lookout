import assert from 'node:assert/strict';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import type { OpenFile } from '../agent-lookout/src/collector/files/readOnlyIo.ts';
import { parseAntigravity, parseCodex, parseDsh } from './activities.ts';
import { conversationPage, readConversationLog } from './conversationHistory.ts';

const epoch = 1796000000000;
const row = (index: number, type: string, payload: object) => JSON.stringify({ timestamp: new Date(epoch + index).toISOString(), ordinal: index, type, payload });
const wire = Array.from({ length: 7 }, (_, i) => [
  row(i * 4, 'event_msg', { type: 'task_started', turn_id: 'turn-' + i }),
  row(i * 4 + 1, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'user-' + i }] }),
  row(i * 4 + 2, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'assistant-' + i }] }),
  row(i * 4 + 3, 'event_msg', { type: 'task_complete', turn_id: 'turn-' + i }),
]).flat().join('\n');

test('custom user limits and pages keep entire user and assistant groups', () => {
  assert.equal(parseCodex(wire).conversation?.filter(row => row.role === 'user').length, 5);
  assert.equal(parseCodex(wire, false, 2).conversation?.filter(row => row.role === 'user').length, 2);
  const all = parseCodex(wire, false, null).conversation!;
  const latest = conversationPage(all, 3)!;
  assert.deepEqual(latest.conversation.map(row => row.text), ['user-4', 'assistant-4', 'user-5', 'assistant-5', 'user-6', 'assistant-6']);
  const earlier = conversationPage(all, 4, latest.previousCursor)!;
  assert.deepEqual([...earlier.conversation, ...latest.conversation], all);
  assert.equal(earlier.previousCursor, undefined);
  assert.equal(conversationPage(all, 3, 'missing'), undefined);
});

test('a transcript with only assistant messages can be read and paged', () => {
  const transcript = ['first', 'second', 'last'].map((content, i) => JSON.stringify({
    type: 'PLANNER_RESPONSE', status: 'DONE', step_index: i, created_at: new Date(epoch + i).toISOString(), content,
  })).join('\n');
  const entries = parseAntigravity(transcript).conversation!;
  const latest = conversationPage(entries, 2)!;
  assert.deepEqual(latest.conversation.map(entry => entry.text), ['second', 'last']);
  const earlier = conversationPage(entries, 2, latest.previousCursor)!;
  assert.deepEqual(earlier.conversation.map(entry => entry.text), ['first']);
  assert.equal(earlier.previousCursor, undefined);
});

function memoryFile(data: Buffer): OpenFile {
  return { info: { size: data.length } as OpenFile['info'], read: async (offset, length) => data.subarray(offset, offset + length), close: async () => {} };
}

test('projected full history skips large tool outputs while retaining matching conversation rows', async () => {
  const noisy = wire.split('\n');
  noisy.splice(9, 0, row(9, 'response_item', { type: 'function_call_output', output: 'ignored'.repeat(90_000) }));
  const projected = await readConversationLog(memoryFile(Buffer.from(noisy.join('\n') + '\n')), 'codex', false);
  assert.equal(projected.clipped, false);
  assert.doesNotMatch(projected.text, /ignored/);
  assert.deepEqual(parseCodex(projected.text, false, null).conversation, parseCodex(wire, false, null).conversation);
});

test('full DSH history reads multiple compressed frames', async () => {
  const record = (type: string, index: number, data: object) => JSON.stringify({ type, seq: index, time: epoch + index, data }) + '\n';
  const bytes = Buffer.concat([
    zstdCompressSync(record('turn/start', 0, { turn: 1 }) + record('user/message', 1, { content: '第一条' })),
    zstdCompressSync(record('assistant/message', 2, { content: '答复' }) + record('turn/end', 3, { turn: 1 })),
  ]);
  const projected = await readConversationLog(memoryFile(bytes), 'deepseek-harness', true);
  assert.deepEqual(parseDsh(projected.text, false, null).conversation?.map(item => item.text), ['第一条', '答复']);
  const smallReads = { ...memoryFile(bytes), read: async (offset: number) => bytes.subarray(offset, offset + 13) };
  assert.deepEqual(await readConversationLog(smallReads, 'deepseek-harness', true), projected);
});
