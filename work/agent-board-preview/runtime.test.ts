import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as zlib from 'node:zlib';
import type { Session } from '../agent-lookout/src/core/sessions/session.ts';
import { activeLinuxLocks, settleLinuxSessionLocks } from './linuxSessionLocks.ts';
import { decodeDshTail } from './logs.ts';
import { createSummarizer, DEFAULT_SUMMARY_TIMEOUT_MS, readSummarizerConfig } from './summarizer.ts';
import { DAY_MS, detailSessionIds, HISTORY_AVAILABLE_MS, sessionShowsToolInUse, sessionUpdatedAt, visibleSession } from './sessionVisibility.ts';
import { newStats, type Activity, type Task } from './types.ts';

const zstd = zlib as unknown as { zstdCompressSync(data: Buffer, options: object): Buffer; constants: { ZSTD_c_checksumFlag: number } };
const encode = (value: string) => zstd.zstdCompressSync(Buffer.from(value), { params: { [zstd.constants.ZSTD_c_checksumFlag]: 1 } });

test('DSH handles concatenated checksum frames, a cut beginning and a torn final frame', async () => {
  const old = encode('{"seq":1}\n');
  const latest = encode('{"seq":2}\n');
  const unfinished = encode('{"seq":3}\n');
  assert.deepEqual(await decodeDshTail(Buffer.concat([old, latest]), true), { text: '{"seq":1}\n{"seq":2}\n', truncated: false });
  assert.deepEqual(await decodeDshTail(Buffer.concat([old.subarray(6), latest, unfinished.subarray(0, 7)]), false), { text: '{"seq":2}\n', truncated: true });
  assert.deepEqual(await decodeDshTail(Buffer.concat([old, latest]), true, 10), { text: '{"seq":2}\n', truncated: true });
});

const task = (id: string): Task => ({ id, tool: 'codex', surface: 'CLI', title: '任务', status: 'working', headline: '正在跑测试', headlineSource: 'rules', updatedAt: 42, depth: 'full', stats: newStats() });
const activity = (id: string): Activity => ({ depth: 'full', truncated: false, stats: newStats(), steps: [{ id, kind: 'command', state: 'running', title: '跑测试', at: 42, command: 'unshared command', output: 'unshared output' }] });
const config = { baseUrl: 'http://localhost:1/v1/', apiKey: 'test-placeholder', model: 'local-fixture' };

test('LLM sends only summary fields, keeps two requests in flight, and caches by new step', async () => {
  const outstanding: ((value: Response) => void)[] = [];
  let calls = 0;
  const mockFetch: typeof fetch = (input, options) => {
    calls++;
    assert.equal(String(input), 'http://localhost:1/v1/chat/completions');
    const body = String(options?.body);
    assert.match(body, /跑测试/);
    assert.doesNotMatch(body, /unshared (?:command|output)/);
    assert.ok(options?.signal);
    return new Promise(done => outstanding.push(done));
  };
  const llm = createSummarizer(config, mockFetch);
  const step = activity('first');
  for (const id of ['a', 'b', 'c']) assert.equal(llm.decorate(task(id), step).headlineSource, 'rules');
  assert.equal(calls, 2);
  const success = () => Response.json({ choices: [{ message: { content: '测试进行中' } }] });
  outstanding.shift()!(success());
  await delay(0);
  assert.equal(calls, 3);
  assert.equal(llm.decorate(task('a'), { ...step, steps: [{ ...step.steps[0], state: 'done' }] }).headlineSource, 'rules');
  assert.equal(calls, 3);
  llm.decorate(task('a'), activity('next'));
  assert.equal(calls, 3);
  outstanding.shift()!(success());
  await delay(0);
  assert.equal(calls, 4);
  for (const resolve of outstanding) resolve(success());
});

test('LLM HTTP failure retains llm mode, returns rules and does not retry without a new step', async () => {
  let calls = 0;
  const llm = createSummarizer(config, async () => { calls++; return new Response(null, { status: 503 }); });
  llm.decorate(task('a'), activity('first'));
  await delay(0);
  const first = llm.report();
  assert.equal(first.mode, 'llm');
  assert.equal(first.error, 'HTTP 503');
  assert.equal(first.failed, 1);
  assert.equal(first.lastFailure?.message, 'HTTP 503');
  assert.equal(llm.decorate(task('a'), activity('first')).headlineSource, 'rules');
  assert.equal(calls, 1);
  llm.decorate(task('a'), activity('second'));
  assert.equal(calls, 2);
});

test('LLM can enrich the two stage fields from existing evidence', async () => {
  const llm = createSummarizer(config, async (_url, options) => {
    assert.match(String(options?.body), /observedStage/);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ currentTask: '回归测试', currentProgress: '正在验证场景 A' }) } }] });
  });
  const value: Task = { ...task('stage'), stage: { source: 'rules', task: '运行测试', progress: '数据集：场景 A', at: 42 } };
  assert.equal(llm.decorate(value, activity('run')).stage?.source, 'rules');
  await delay(0);
  assert.deepEqual(llm.decorate(value, activity('run')).stage, { source: 'llm', task: '回归测试', progress: '正在验证场景 A', at: 42 });
});

test('LLM times out and configuration defaults to rules when the example has no key', async () => {
  const mockFetch: typeof fetch = (_input, options) => new Promise((_done, fail) => {
    const signal = options?.signal;
    signal?.addEventListener('abort', () => fail(signal.reason), { once: true });
  });
  const llm = createSummarizer(config, mockFetch, 10);
  llm.decorate(task('a'), activity('first'));
  for (let index = 0; index < 20 && !llm.report().error; index++) await delay(10);
  assert.equal(DEFAULT_SUMMARY_TIMEOUT_MS, 20_000);
  assert.equal(llm.report().error, '总结请求超时（10 毫秒）');
  assert.deepEqual(createSummarizer().report(), { mode: 'rules' });
  const dir = await mkdtemp(join(tmpdir(), 'agent-board-tests-'));
  try {
    const file = join(dir, 'config.json');
    await writeFile(file, await readFile(new URL('./config.example.json', import.meta.url)));
    assert.equal(await readSummarizerConfig({}, pathToFileURL(file)), undefined);
    const env = { BOARD_LLM_BASE_URL: 'http://localhost:1/v1/', BOARD_LLM_API_KEY: 'test-placeholder', BOARD_LLM_MODEL: 'local-fixture' };
    assert.deepEqual(await readSummarizerConfig(env, pathToFileURL(file)), config);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('one failed summary is reported separately from successful work', async () => {
  const llm = createSummarizer(config, async (_input, options) => {
    const input = JSON.parse(JSON.parse(String(options?.body)).messages[1].content);
    return input.goal === 'fixture failure' ? new Response(null, { status: 503 })
      : Response.json({ choices: [{ message: { content: '正在验证' } }] });
  });
  llm.decorate({ ...task('fail'), goal: 'fixture failure' }, activity('a'));
  llm.decorate(task('ok'), activity('b'));
  await delay(0);
  assert.equal(llm.report().failed, 1);
  assert.equal(llm.report().succeeded, 1);
  assert.equal(llm.report().lastFailure?.message, 'HTTP 503');
  llm.retain(new Set(['ok']));
  assert.equal(llm.report().error, undefined);
  assert.equal(llm.report().lastFailure?.message, 'HTTP 503');
});

test('inactive records expire after a day by default and can be collected for thirty days', () => {
  const now = DAY_MS + 1;
  for (const state of ['idle', 'finished', 'unknown', 'failed'] as const) {
    assert.equal(visibleSession(state, 1, now), true);
    assert.equal(visibleSession(state, 1, now + 1), false);
  }
  assert.equal(visibleSession('working', 1, now + 1), true);
  assert.equal(visibleSession('needs-you', 1, now + 1), true);
  assert.equal(visibleSession('idle', 1, 2 * DAY_MS + 1, HISTORY_AVAILABLE_MS), true);
  assert.equal(visibleSession('idle', 1, HISTORY_AVAILABLE_MS + 2, HISTORY_AVAILABLE_MS), false);
});

test('visible branches give their older parents and ancestors detailed activity', () => {
  const now = 4 * DAY_MS;
  const create = (id: string, age: number, attachedTo?: string) => ({
    id, attachedTo, status: 'idle' as const, lastWriteAt: now - age, statusSince: null, startedAt: null,
  });
  const sessions = [
    create('recent', 1), create('branch', 2000, 'parent'),
    create('parent', 2 * DAY_MS, 'root'), create('root', 3 * DAY_MS),
    create('unrelated', 2 * DAY_MS), create('orphan', 4, 'missing'),
  ];
  assert.deepEqual([...detailSessionIds(sessions, now, 1)], ['recent', 'parent', 'root']);
});

test('recent active sessions can establish tool presence when the adapter does not report alive', () => {
  const now = DAY_MS + 1;
  const recent = { status: 'working' as const, lastWriteAt: now - 10000, statusSince: null, startedAt: null };
  assert.equal(sessionShowsToolInUse(recent, now), true);
  assert.equal(sessionShowsToolInUse({ ...recent, status: 'needs-you', lastWriteAt: undefined, statusSince: now - 10000 }, now), true);
  assert.equal(sessionShowsToolInUse({ ...recent, status: 'idle' }, now), false);
  assert.equal(sessionShowsToolInUse({ ...recent, lastWriteAt: undefined }, now), false);
  assert.equal(sessionShowsToolInUse({ ...recent, alive: false }, now), false);
  assert.equal(sessionShowsToolInUse({ ...recent, lastWriteAt: 1 }, now + 1), false);
  assert.equal(sessionShowsToolInUse({ ...recent, status: 'idle', alive: true }, now), true);
});

test('an older rollout modification time does not hide a newer status event', () => {
  const now = 2 * DAY_MS;
  const session = { status: 'working' as const, lastWriteAt: 1000, statusSince: now - 5000, startedAt: 1000 };
  assert.equal(sessionUpdatedAt(session), now - 5000);
  assert.equal(sessionShowsToolInUse(session, now), true);
  assert.equal(sessionUpdatedAt({ ...session, lastWriteAt: now - 1000 }), now - 1000);
});

test('the Linux lock table distinguishes devices and ignores processes that are still waiting for a lock', () => {
  const table = [
    '68: FLOCK  ADVISORY  WRITE 2248057 103:02:70819149 0 EOF',
    '68: -> FLOCK  ADVISORY  WRITE 2249057 103:02:70819151 0 EOF',
    '69: OFDLCK ADVISORY  WRITE -1 00:10a:70819149 0 EOF',
  ].join('\n');
  assert.deepEqual([...activeLinuxLocks(table)], ['66306:70819149', '1048586:70819149']);
});

test('a released Antigravity presence lock closes a stale working session', { skip: process.platform !== 'linux' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lookout-agy-presence-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const id = '11111111-2222-3333-4444-555555555555';
  await writeFile(join(directory, id + '.lock'), '');
  const session: Session = {
    id: 'antigravity-cli:' + id, source: 'antigravity-cli', surface: 'unknown',
    name: 'Fixture', cwd: null, project: null, links: {}, stale: false,
    status: 'working', startedAt: 1000, statusSince: 1000, lastWriteAt: 2000,
  };
  const fresh = { ...session, lastWriteAt: 9500 };
  const noLock = { ...session, id: 'antigravity-cli:66666666-7777-8888-9999-aaaaaaaaaaaa' };
  const [closed, open, unknown] = await settleLinuxSessionLocks(
    [session, fresh, noLock], { codex: directory, antigravity: directory }, 10_000,
  );
  assert.equal(closed.status, 'finished');
  assert.equal(closed.alive, false);
  assert.equal(closed.statusSince, 2000);
  assert.equal(open, fresh);
  assert.equal(unknown, noLock);
});
