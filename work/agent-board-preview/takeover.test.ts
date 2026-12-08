import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../agent-lookout/src/core/sessions/session.ts';
import { parseAntigravity, parseCodex, parseGeminiCli, rulesHeadline } from './activities.ts';
import { replayGeminiMessages } from './geminiReplay.ts';
import { redactTelemetry } from './redaction.ts';
import { resolveTaskStatus, timelineForStatus } from './sessionStatus.ts';
import { rulesStage } from './taskStage.ts';
import { newStats, type Activity, type Step, type TaskStatus } from './types.ts';

const step: Step = { id: 'cmd', at: 1000, kind: 'command', title: '跑测试 pytest', state: 'running' };
const observation = (status: TaskStatus, alive?: boolean): Session => ({
  id: 'codex:fixture', source: 'codex', surface: 'terminal', name: 'fixture', cwd: null, project: null,
  status, startedAt: 800, statusSince: 900, alive, links: {}, stale: false,
});
const activity = (outcome?: Activity['outcome']): Activity => ({
  depth: 'full', stats: newStats(), steps: [step], outcome, truncated: false,
});

test('a completed turn cannot close an unconfirmed session or overwrite an observed idle state', () => {
  assert.equal(resolveTaskStatus(observation('unknown'), activity('done')).status, 'unknown');
  assert.equal(resolveTaskStatus(observation('idle', true), activity('done')).status, 'idle');
  assert.equal(resolveTaskStatus(observation('finished', false), activity('done')).status, 'finished');
  assert.equal(resolveTaskStatus(observation('working'), activity('failed')).status, 'working');
});
test('a confirmed Codex turn end makes an unclassified session idle', () => {
  const terminal = { ...activity('done'), turn: { startedAt: 900, endedAt: 1100 } };
  assert.equal(resolveTaskStatus(observation('unknown'), terminal).status, 'idle');
  assert.equal(resolveTaskStatus(observation('unknown'), terminal).statusSince, 1100);
  assert.equal(resolveTaskStatus(observation('unknown', false), terminal).status, 'unknown');
  assert.equal(resolveTaskStatus(observation('working', true), terminal).status, 'working');
});
test('an Antigravity history tail can prove a turn ended without its opening event', () => {
  const at = '2026-12-09T02:00:00.000Z';
  const terminal = parseAntigravity(JSON.stringify({
    type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 32, created_at: at, content: 'Last reply',
  }), true);
  const historical = { ...observation('unknown'), source: 'antigravity-app' as const, stale: true };
  assert.equal(terminal.turn, undefined);
  assert.equal(resolveTaskStatus(historical, terminal).status, 'idle');
  assert.equal(resolveTaskStatus(historical, terminal).statusSince, Date.parse(at));
  assert.equal(resolveTaskStatus({ ...historical, status: 'finished', alive: false }, terminal).status, 'finished');
});
test('historical open calls are not presented as running or as approvals on a closed session', () => {
  const approval = { ...step, kind: 'approval' as const };
  const waiting = { ...activity(), waiting: { reason: 'permission' as const }, steps: [approval] };
  assert.equal(resolveTaskStatus(observation('unknown'), waiting).status, 'unknown');
  assert.equal(resolveTaskStatus(observation('idle', true), waiting).statusSince, step.at);
  assert.equal(resolveTaskStatus(observation('finished', false), waiting).status, 'finished');
  assert.equal(timelineForStatus('unknown', [step])[0].state, 'pending');
  assert.equal(timelineForStatus('working', [step])[0].state, 'running');
  assert.equal(step.state, 'running');
});

test('Gemini replays updates, deletes, reorders and rewinds before exposing events', () => {
  const replay = replayGeminiMessages([
    { type: 'user', id: 'u', content: '旧指令' },
    { type: 'gemini', id: 'first', content: '第一次回显' },
    { type: 'gemini', id: 'stale', content: '撤掉' },
    { $patch: { updates: [{ id: 'first', content: '修正成功' }], removeIds: ['u'], orderIds: ['stale', 'first'] } },
    { $rewindTo: 'stale' },
    { $set: { messages: [{ type: 'user', id: 'next', content: '最终请求' }] } },
    { type: 'gemini', id: 'result', content: '修正前' },
    { $patch: { id: 'result', content: '最终答案' } },
  ], false);
  assert.deepEqual([...replay.keys()], ['next', 'result']);
  assert.equal(replay.get('result')?.content, '最终答案');
  assert.equal(replay.has('stale'), false);
});

test('Gemini tail ignores index mutations until it has a complete replacement', () => {
  const replay = replayGeminiMessages([
    { type: 'gemini', id: 'partial', content: '原始消息' },
    { $set: { 'messages.0.content': '应忽略' } },
  ], true);
  assert.equal(replay.get('partial')?.content, '原始消息');
  const replaced = replayGeminiMessages([
    { type: 'gemini', id: 'partial' },
    { $set: { messages: [{ type: 'user', id: 'message', content: '替换' }] } },
    { $set: { 'messages.0.content': '保留修订' } },
  ], true);
  assert.equal(replaced.get('message')?.content, '保留修订');
});

test('redaction removes common credentials without dropping operational context', () => {
  const input = [
    'GEMINI_API_KEY=fixture-sensitive-key npm run build',
    'curl -H "Authorization: Bearer fixture-sensitive-bearer" https://u:fixture-sensitive-cred@localhost/jobs?token=fixture-sensitive-query',
    'dsh --token fixture-sensitive-flag list',
    '-----BEGIN PRIVATE KEY-----\nfixture-sensitive-pem\n-----END PRIVATE KEY-----',
  ].join('\n');
  const result = redactTelemetry(input);
  assert.doesNotMatch(result, /fixture-sensitive/);
  assert.match(result, /npm run build/);
  assert.match(result, /localhost\/jobs/);
});

test('Codex native subagent and web search records survive turn replay', () => {
  const wire = (offset: number, payload: object) => JSON.stringify({ type: 'event_msg', timestamp: new Date(1796000000000 + offset).toISOString(), ordinal: offset, payload });
  const a = parseCodex([
    wire(1, { type: 'turn_started', turn_id: 't' }),
    wire(2, { type: 'item_completed', turn_id: 't', item: { type: 'SubAgentActivity', id: 'a', kind: 'completed', agent_path: 'reviewer' } }),
    wire(3, { type: 'item_completed', turn_id: 't', item: { type: 'Extension', id: 'w', kind: 'web.search', query: 'pytest fixtures' } }),
    wire(4, { type: 'turn_complete', turn_id: 't', last_agent_message: '核对完成。' }),
  ].join('\n'));
  assert.equal(a.outcome, 'done');
  assert.equal(a.steps.find(item => item.kind === 'agent')?.title, '子 Agent 完成：reviewer');
  assert.equal(a.steps.find(item => item.kind === 'search')?.title, '检索："pytest fixtures"');
  assert.doesNotMatch(rulesHeadline('working', a), /^已完成/);
});

test('provider transcript projections keep only user requests and published messages', () => {
  const at = '2026-11-30T02:30:00.000Z';
  const gemini = parseGeminiCli([
    { type: 'user', id: 'u', timestamp: at, content: '检查入口' },
    { type: 'gemini', id: 'remove', timestamp: at, content: '不要显示' },
    { $rewindTo: 'remove' },
    { type: 'gemini', id: 'keep', timestamp: at, content: [{ text: '公开结果' }, { text: '思考草稿', thought: true }] },
  ].map(row => JSON.stringify(row)).join('\n'));
  assert.equal(gemini.lastMessage?.text, '公开结果');
  assert.doesNotMatch(JSON.stringify(gemini), /不要显示|思考草稿/);
  const agy = parseAntigravity(JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: at, content: '<USER_REQUEST>检查入口</USER_REQUEST><ADDITIONAL_METADATA>不显示的元数据</ADDITIONAL_METADATA>' }));
  assert.equal(agy.goal, '检查入口');
});

test('stage describes the active plan and measured test progress instead of the overall goal', () => {
  const current = { ...step, title: '跑测试 evaluate.py', command: 'python evaluate.py --dataset OSD', output: 'testing dataset: OSD\nSamples 20/64' };
  const data: Activity = { ...activity(), goal: '优化网络架构', current, steps: [current], plan: [
    { text: '搭建新网络', status: 'done' }, { text: '评测不同场景下的泛化', status: 'active' },
  ] };
  const stage = rulesStage('working', data)!;
  assert.equal(stage.task, '评测不同场景下的泛化');
  assert.match(stage.progress ?? '', /第 2\/2 步.*数据集：OSD.*Samples 20\/64/);
  assert.doesNotMatch(JSON.stringify(stage), /优化网络架构/);
});

test('stage distinguishes observed waiting from a sleep call without a stated purpose', () => {
  const waiting = { ...activity(), current: undefined, steps: [], lastMessage: { text: '正在等待后台训练完成，下一步检查评测结果。', at: 1100 } };
  assert.equal(rulesStage('working', waiting)?.task, '等待训练结果');
  const sleep = { ...activity(), steps: [{ ...step, kind: 'wait' as const, title: '等待' }] };
  assert.equal(rulesStage('working', sleep), undefined);
});

test('a finished phase keeps the real outcome and skips a bare acknowledgement', () => {
  const reply = { ...step, kind: 'message' as const, state: 'done' as const, text: '我会从回放里找两个具体例子。', at: 1100 };
  const run = { ...step, state: 'done' as const, title: '运行脚本：python3 内联脚本', at: 1200 };
  const result = rulesStage('idle', { ...activity('done'), steps: [run, reply], lastMessage: { text: '**有。38 组双目回放补回了 7 对。**', at: 1300 } });
  assert.equal(result?.task, '核对回放测试结果');
  assert.equal(result?.progress, '38 组双目回放补回了 7 对。');
});
