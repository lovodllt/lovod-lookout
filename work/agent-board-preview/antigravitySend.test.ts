import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startAntigravityMessage } from './antigravitySend.ts';

test('Antigravity forwards the prompt only after a matching native conversation handshake', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-'));
  const child = join(dir, 'fake-agy');
  const id = randomUUID();
  await writeFile(child, `#!${process.execPath}
const fs = require('node:fs');
const id = process.argv[process.argv.indexOf('--conversation') + 1];
console.log(JSON.stringify({event:'init',conversation_id:id}));
let prompt = '';
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', () => {
  fs.writeFileSync('received.json', prompt);
  setTimeout(() => console.log(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS'}})), 60);
});`, { mode: 0o700 });
  try {
    const text = '发给已有会话\n保留第二行';
    const execution = startAntigravityMessage(id, dir, text, child);
    assert.deepEqual(await execution.started, { state: 'processing' });
    assert.deepEqual(await execution.done, { state: 'completed' });
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'received.json'), 'utf8')), {
      event: 'user', message: { content: text },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity never receives prompt text if the CLI opens a different conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-mismatch-'));
  const child = join(dir, 'fake-agy');
  await writeFile(child, `#!${process.execPath}
const fs = require('node:fs');
console.log(JSON.stringify({event:'init',conversation_id:'other-conversation'}));
process.stdin.on('data', chunk => fs.writeFileSync('received.json', chunk));`, { mode: 0o700 });
  try {
    const execution = startAntigravityMessage(randomUUID(), dir, '原会话正文', child);
    assert.equal((await execution.started).state, 'rejected');
    assert.equal((await execution.done).state, 'rejected');
    await assert.rejects(readFile(join(dir, 'received.json')), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity starts a new conversation with the selected native model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-new-'));
  const child = join(dir, 'fake-agy');
  const id = randomUUID();
  await writeFile(child, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--conversation') || args[args.indexOf('--model') + 1] !== 'gemini-test-high') process.exit(2);
console.log(JSON.stringify({event:'init',conversation_id:${JSON.stringify(id)}}));
let prompt = '';
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', () => {
  fs.writeFileSync('received.json', prompt);
  console.log(JSON.stringify({event:'result',result:{conversation_id:${JSON.stringify(id)},status:'SUCCESS'}}));
});`, { mode: 0o700 });
  try {
    const execution = startAntigravityMessage(undefined, dir, '首条消息', child, 'gemini-test-high');
    assert.deepEqual(await execution.started, { state: 'processing', conversationId: id });
    assert.deepEqual(await execution.done, { state: 'completed', conversationId: id });
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'received.json'), 'utf8')), {
      event: 'user', message: { content: '首条消息' },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity reports a TLS error during native conversation startup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-tls-'));
  const child = join(dir, 'fake-agy');
  await writeFile(child, `#!${process.execPath}
console.error('net/http: TLS handshake timeout');
process.exitCode = 1;`, { mode: 0o700 });
  try {
    const execution = startAntigravityMessage(randomUUID(), dir, '未发送的正文', child);
    const result = { state: 'rejected', detail: 'Antigravity CLI 连接 Google 服务超时。' };
    assert.deepEqual(await execution.started, result);
    assert.deepEqual(await execution.done, result);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a finished Antigravity child cannot keep the queue open', { timeout: 6_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-agy-finished-child-'));
  const child = join(dir, 'fake-agy');
  const id = randomUUID();
  await writeFile(child, `#!${process.execPath}
const id = process.argv[process.argv.indexOf('--conversation') + 1];
process.on('SIGTERM', () => {});
console.log(JSON.stringify({event:'init',conversation_id:id}));
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS'}}));
  setInterval(() => {}, 1000);
});`, { mode: 0o700 });
  try {
    const execution = startAntigravityMessage(id, dir, '前一轮', child);
    assert.equal((await execution.started).state, 'processing');
    assert.deepEqual(await execution.done, { state: 'completed' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
