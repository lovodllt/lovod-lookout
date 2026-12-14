import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAntigravity, parseClaude, parseCodex, parseDsh, parseGeminiCli, rulesHeadline } from './activities.ts';
import { asyncAnswerId, encodeAsyncAnswer, readAsyncReplies } from './asyncQuestions.ts';
import { describeCommand, describeTool, outputTail } from './traceFields.ts';
import { rulesStage } from './taskStage.ts';

const epoch = 1796000000000;
const stamp = (offset: number) => new Date(epoch + offset).toISOString();
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n');
const codex = (offset: number, payload: Record<string, unknown>, type = 'event_msg') => ({ timestamp: stamp(offset), ordinal: offset, type, payload });

test('session model display uses the latest provider metadata without guessing effort', () => {
  const codexRows = [
    codex(0, { model: 'gpt-old', effort: 'low' }, 'turn_context'),
    codex(1, { model: 'gpt-current', effort: 'ultra' }, 'turn_context'),
  ];
  assert.deepEqual(parseCodex(jsonl(codexRows)).modelUsage, { model: 'gpt-current', effort: 'ultra' });
  const rolledBack = [...codexRows, codex(2, { type: 'thread_rolled_back' })];
  assert.equal(parseCodex(jsonl(rolledBack)).modelUsage, undefined);

  const planner = { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: stamp(1), model: 'gemini-hydrogen-tiered-xhigh' };
  assert.deepEqual(parseAntigravity(jsonl([planner])).modelUsage, { model: 'gemini-hydrogen-tiered', effort: 'xhigh' });
  const routed = { ...planner, step_index: 2, created_at: stamp(2), model: 'orchestrator' };
  assert.deepEqual(parseAntigravity(jsonl([planner, routed])).modelUsage, { model: 'orchestrator', effort: undefined });

  const assistant = { type: 'assistant', timestamp: stamp(1), message: { role: 'assistant', model: 'claude-sonnet' } };
  const sidechain = { ...assistant, isSidechain: true, message: { ...assistant.message, model: 'claude-haiku' } };
  const synthetic = { ...assistant, message: { ...assistant.message, model: '<synthetic>' } };
  const apiError = { ...sidechain, isSidechain: false, isApiErrorMessage: true };
  assert.deepEqual(parseClaude(jsonl([assistant, sidechain, synthetic, apiError])).modelUsage, { model: 'claude-sonnet', effort: undefined });

  const gemini = { id: 'a', type: 'gemini', timestamp: stamp(1), model: 'gemini-old' };
  const update = { $patch: { id: 'a', model: 'gemini-new' } };
  assert.deepEqual(parseGeminiCli(jsonl([gemini, update])).modelUsage, { model: 'gemini-new', effort: undefined });
});

test('Codex counts a standalone script patch only after the script confirms completion', () => {
  const patch = '*** Begin Patch\n*** Update File: src/example.ts\n@@\n-old\n+new\n*** End Patch';
  const simple = 'const applied = await tools.apply_patch(' + JSON.stringify(patch) + '); text(applied);';
  const call = (input: string) => codex(1, { type: 'custom_tool_call', name: 'exec', call_id: 'patch', input }, 'response_item');
  const output = (text: string) => codex(2, { type: 'custom_tool_call_output', call_id: 'patch', output: [{ type: 'input_text', text }] }, 'response_item');
  const started = codex(0, { type: 'task_started', turn_id: 'turn' });
  const ended = codex(4, { type: 'task_complete', turn_id: 'turn' });
  const completed = output('Wall time: 0.1 seconds\nScript completed successfully\nOutput:\n{}');
  assert.deepEqual(parseCodex(jsonl([started, call(simple), completed, ended])).files, [{ path: 'src/example.ts', op: 'modify' }]);
  assert.equal(parseCodex(jsonl([started, call(simple), output('Script failed'), ended])).stats.filesChanged, 0);
  assert.equal(parseCodex(jsonl([started, call(simple), output('Script completed\nOutput:\n{"isError":true}'), ended])).stats.filesChanged, 0);
  assert.equal(parseCodex(jsonl([started, call('if (false) { ' + simple + ' }'), completed, ended])).stats.filesChanged, 0);
  const native = codex(3, { type: 'item_completed', item: { type: 'FileChange', id: 'native-patch', status: 'completed',
    changes: { 'C:\\fixture\\src\\example.ts': { type: 'update' } } } });
  const mirrored = parseCodex(jsonl([started, call(simple), completed, native, ended]));
  assert.deepEqual(mirrored.files, [{ path: 'C:\\fixture\\src\\example.ts', op: 'modify' }]);
});

test('§4.2 semantic titles name the action and object', () => {
  assert.equal(describeCommand('pytest -q tests/').title, '跑测试 pytest tests/');
  assert.equal(describeCommand('rg -n "foo" src').title, '搜索代码 "foo"');
  assert.equal(describeCommand('sed -n 1,80p a.ts').title, '查看 a.ts');
  assert.equal(describeCommand('cat README').title, '查看 README');
  assert.equal(describeCommand('npm install').title, '安装依赖 npm install');
  assert.equal(describeTool('apply_patch', '*** Update File: activities.ts\n+hi\n*** Update File: app.js\n-old').title, '修改 activities.ts、app.js');
  assert.equal(describeTool('spawn_agent', { message: '核对实验结果' }).title, '启动子 Agent：核对实验结果');
  assert.equal(describeTool('web.search', { query: 'agent dashboard github' }).title, '检索："agent dashboard github"');
});

test('shell summaries skip setup and wrappers without treating quoted separators as commands', () => {
  for (const [command, expected] of [
    ['cd work && npx tsc -p .', '类型检查 tsc'],
    ['cd "project files"; set -eu\nexport A=1\nS="x; y"; timeout -s KILL 5s env X=1 /bin/nohup /bin/python3 -m pytest tests/', '跑测试 pytest tests/'],
    ['S=work;curl -s 127.0.0.1:4780/api/v2/snapshot | python3 -c "print(1)"', '请求接口 127.0.0.1:4780/api/v2/snapshot'],
    ['S=$(mktemp -d); npx tsc', '类型检查 tsc'],
    ['timeout 30 npm --prefix work/agent-board-preview test', '跑测试 npm test'],
    ["cd work\nTEXT=$(cat <<'EOF'\nprivate; npm test\nEOF\n)\ncat report.md", '查看 report.md'],
    ['cd "a b"', '切换目录 a b'],
    ['sleep 20; tail -n 5 logs/session.log', '查看 tail session.log'],
    ['cd work && rg "a ; b || c" src', '搜索代码 "a ; b || c"'],
    ['nohup setsid -f node server.ts', '后台启动服务：server.ts'],
  ]) {
    assert.equal(describeTool('run_command', { CommandLine: command }).title, expected);
    assert.equal(describeTool('exec_command', { cmd: command }).title, expected);
  }
  assert.equal(describeCommand('sleep 15').kind, 'wait');
  const request = describeCommand('env CLIENT_TOKEN=fixture-user API_KEY=fixture-secret curl -u user:1234 -H "Authorization: Bearer fixture-bearer" https://user:fixture-pw@localhost/jobs?token=fixture-token#private');
  assert.equal(request.title, '请求接口 https://localhost/jobs');
  assert.doesNotMatch(JSON.stringify(request), /fixture-|user:1234/);
});

test('Antigravity keeps distinct successful calls, omits zero timings and reports the last action once', () => {
  const row = (step_index: number, type: string, value: object) => ({ step_index, type, created_at: stamp(step_index), status: 'DONE', ...value });
  const command = { name: 'run_command', args: { CommandLine: 'cd work; env LANG=C npx tsc -p .' } };
  const rows = [row(0, 'USER_INPUT', { content: '检查类型' }), row(1, 'PLANNER_RESPONSE', { tool_calls: [command, command] })];
  assert.equal(rulesHeadline('working', parseAntigravity(jsonl(rows))), '正在用 tsc 检查类型');
  const result = parseAntigravity(jsonl([...rows,
    row(2, 'GENERIC', { exit_code: 0, content: `Created At: ${stamp(2)}\nCompleted At: ${stamp(2)}\n` }),
    row(3, 'GENERIC', { exit_code: 0, content: `Created At: ${stamp(3)}\nCompleted At: ${stamp(45)}\n` }),
  ]));
  const steps = result.steps.filter(step => step.kind === 'command');
  assert.deepEqual(steps.map(step => [step.durationMs, step.exitCode, step.detail]), [[42, 0, undefined], [undefined, 0, undefined]]);
  assert.equal(result.stats.commands, 2);
  assert.equal(rulesHeadline('working', result), '最近：类型检查 tsc');
  assert.equal(rulesStage('working', result)?.task, '类型检查 tsc');
  assert.equal(rulesStage('working', result)?.progress, undefined);
});

test('zero or unknown durations stay absent and new turns do not inherit earlier actions', () => {
  const events = [
    codex(0, { type: 'task_started', turn_id: 'old' }),
    codex(0, { type: 'item_completed', item: { type: 'CommandExecution', id: 'sleep', command: ['sleep', '10'], exit_code: 0 } }),
    codex(0, { type: 'item_completed', item: { type: 'CommandExecution', id: 'old', command: ['npm', 'test'], duration_ms: 0, exit_code: 0 } }),
    codex(0, { type: 'task_complete', turn_id: 'old', duration_ms: 0, last_agent_message: '先前的测试通过。' }),
    codex(10, { type: 'task_started', turn_id: 'new' }),
    codex(11, { type: 'user_message', message: '检查进度' }),
  ];
  const result = parseCodex(jsonl(events));
  assert.doesNotMatch(JSON.stringify(result.steps), /durationMs|退出码 0|0 毫秒/);
  assert.equal(rulesHeadline('working', result), '最近：检查进度');
});

test('Codex merges native and function events, extracts edits, plan, token usage and completed result', () => {
  const command = ['bash', '-lc', 'pytest -q tests/'];
  const events = [
    codex(0, { type: 'task_started', turn_id: 'turn-a', started_at: epoch / 1000, model_context_window: 1000 }),
    codex(1, { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<INSTRUCTIONS>ignore</INSTRUCTIONS>\n[Image #1]\n运行测试' }, { type: 'input_image', image_url: 'data:image/secret' }] }, 'response_item'),
    codex(2, { type: 'function_call', name: 'update_plan', call_id: 'plan-a', arguments: JSON.stringify({ plan: [{ step: '跑测试', status: 'in_progress' }, { step: '修复失败', status: 'pending' }] }) }, 'response_item'),
    codex(3, { type: 'function_call', name: 'exec_command', call_id: 'command-a', arguments: JSON.stringify({ cmd: 'pytest -q tests/', workdir: '/fixture' }) }, 'response_item'),
    codex(4, { type: 'item_started', turn_id: 'turn-a', started_at_ms: epoch + 4, item: { type: 'CommandExecution', id: 'exec-native', command, cwd: '/fixture' } }),
    codex(704, { type: 'item_completed', turn_id: 'turn-a', started_at_ms: epoch + 4, completed_at_ms: epoch + 704, item: { type: 'CommandExecution', id: 'exec-native', command, cwd: '/fixture', exit_code: 1, stderr: 'E AssertionError\n3 failed, 6 passed' } }),
    codex(705, { type: 'function_call_output', call_id: 'command-a', output: 'Process exited with code 1\nOutput:\nE AssertionError\n3 failed, 6 passed' }, 'response_item'),
    codex(710, { type: 'item_completed', item: { type: 'FileChange', id: 'edit-1', status: 'completed', changes: { '/fixture/a.ts': { type: 'update', unified_diff: '@@\n-old\n+fixed' }, '/fixture/b.ts': { type: 'add', content: 'hello' } } } }),
    codex(711, { type: 'function_call', name: 'spawn_agent', call_id: 'agent-a', arguments: '{"message":"复查失败用例"}' }, 'response_item'),
    codex(712, { type: 'function_call_output', call_id: 'agent-a', output: '{"agent_id":"child-1"}' }, 'response_item'),
    codex(713, { turn_id: 'turn-a', usage: { input_tokens: 250 }, turn_token_usage: { input_tokens: 320, output_tokens: 73 } }, 'token_usage_record'),
    codex(720, { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '已修复断言。复测待确认。' }] }, 'response_item'),
    codex(721, { type: 'task_complete', turn_id: 'turn-a', last_agent_message: '已修复断言。复测待确认。' }),
  ];
  const parsed = parseCodex(jsonl(events));
  assert.equal(parsed.depth, 'full');
  assert.equal(parsed.goal, '运行测试');
  assert.equal(parsed.steps.filter(step => step.command).length, 1);
  const [commandStep] = parsed.steps.filter(step => step.kind === 'command');
  assert.equal(commandStep.id, 'call:command-a');
  assert.equal(commandStep.at, epoch + 3);
  assert.equal(commandStep.durationMs, 700);
  assert.equal(commandStep.exitCode, 1);
  assert.equal(commandStep.state, 'failed');
  assert.equal(commandStep.detail, '退出码 1 · 3 个测试失败');
  assert.match(commandStep.output!, /AssertionError/);
  assert.equal(parsed.steps.filter(step => step.kind === 'message').length, 1);
  assert.deepEqual(parsed.files, [{ path: '/fixture/a.ts', op: 'modify' }, { path: '/fixture/b.ts', op: 'add' }]);
  assert.deepEqual(parsed.steps.find(step => step.kind === 'edit')?.diff, { added: 2, removed: 1 });
  assert.equal(parsed.stats.commandsFailed, 1);
  assert.equal(parsed.stats.subagents, 1);
  assert.deepEqual(parsed.tokens, { input: 320, output: 73, contextPct: 25 });
  assert.equal(rulesHeadline('idle', parsed), '已完成：已修复断言。');
  const working = parseCodex(jsonl(events.slice(0, 4)));
  assert.equal(rulesHeadline('working', working), '正在跑测试 pytest tests/');
  assert.equal(rulesHeadline('working', parseCodex(jsonl(events.slice(0, 3)))), '第 1/2 步 · 跑测试');
});

test('an accepted Codex async question waits for its matching user replies', () => {
  const callId = 'call_question';
  const started = [
    codex(0, { type: 'task_started', turn_id: 'turn-q' }),
    codex(1, {
      type: 'function_call', name: 'request_user_input_async', call_id: callId,
      arguments: JSON.stringify({ questions: [{ title: '状态是否更新？' }, { title: '黄色角标是否出现？', options: ['出现了', '还没出现'] }] }),
    }, 'response_item'),
  ];
  const accepted = codex(2, { type: 'function_call_output', call_id: callId, output: '{"accepted":true}' }, 'response_item');
  function reply(offset: number, request: string, index: number) {
    const replies = [{ questionItemId: JSON.stringify(['request_user_input_async', request, index]), question: '测试问题', answer: '已看到' }];
    return codex(offset, {
      type: 'message', role: 'user',
      content: [{ type: 'input_text', text: `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>` }],
    }, 'response_item');
  }
  const pending = parseCodex(jsonl([...started, accepted, reply(3, 'other-call', 1), reply(4, callId, 0)]));
  assert.deepEqual(pending.waiting, { reason: 'question', text: '状态是否更新？；黄色角标是否出现？' });
  assert.equal(pending.steps.find(step => step.kind === 'approval')?.state, 'running');
  const [prompt] = pending.asyncQuestions ?? [];
  assert.ok(prompt);
  assert.equal(prompt.turnId, 'turn-q');
  assert.equal(prompt.questions.length, 1);
  const [unanswered] = prompt.questions;
  assert.equal(unanswered.text, '黄色角标是否出现？');
  assert.equal(encodeAsyncAnswer(prompt, { [unanswered.id]: { option: 8 } }), undefined);
  const encoded = encodeAsyncAnswer(prompt, { [unanswered.id]: { option: 0 } });
  assert.ok(encoded);
  assert.deepEqual(readAsyncReplies(encoded), [{ id: unanswered.id, callId, question: unanswered.text, answer: '出现了' }]);
  assert.notEqual(asyncAnswerId('task-on-linux', prompt.id), asyncAnswerId('task-on-windows', prompt.id));

  const answered = parseCodex(jsonl([...started, accepted, reply(3, callId, 0), reply(4, callId, 1)]));
  assert.equal(answered.waiting, undefined);
  assert.equal(answered.asyncQuestions, undefined);
  assert.equal(answered.conversation?.at(-1)?.text, '测试问题\n已看到');
  const question = answered.steps.find(step => step.kind === 'approval');
  assert.equal(question?.state, 'done');
  assert.equal(question?.detail, '已回答');

  const rejected = codex(2, { type: 'function_call_output', call_id: callId, output: '{"accepted":false}' }, 'response_item');
  const failed = parseCodex(jsonl([...started, rejected]));
  assert.equal(failed.waiting, undefined);
  assert.equal(failed.steps.find(step => step.kind === 'approval')?.state, 'failed');
});

test('recent dialogue starts at the fifth latest user message even when commands fill the timeline', () => {
  const longReply = '结果。'.repeat(1100) + '**验证通过**';
  const events = Array.from({ length: 12 }, (_, index) => {
    const at = 10_000 * index;
    const turn_id = 'turn-' + index;
    const message = index === 11 ? longReply : '回复 ' + index;
    return [
      codex(at, { type: 'task_started', turn_id }),
      codex(at + 1, { type: 'user_message', turn_id, message: '指令 ' + index }),
      ...Array.from({ length: 520 }, (_, n) => codex(at + n + 2, {
        type: 'item_completed', turn_id, item: { type: 'CommandExecution', id: `${index}-${n}`, command: ['date'], exit_code: 0 },
      })),
      codex(at + 600, { type: 'agent_message', turn_id, message }),
      codex(at + 4000, { type: 'task_complete', turn_id, last_agent_message: message }),
    ];
  }).flat();
  const parsed = parseCodex(jsonl(events));
  assert.equal(parsed.steps.filter(step => step.kind === 'command').length, 12 * 520);
  assert.equal(parsed.steps.filter(step => step.kind === 'user').length, 12);
  assert.equal(parsed.conversation?.filter(message => message.role === 'user').length, 5);
  assert.equal(parsed.conversation?.[0].text, '指令 7');
  assert.equal(parsed.conversation?.at(-1)?.text, longReply);
  assert.equal(parsed.steps.find(step => step.kind === 'message')?.text, longReply);
  assert.equal(parsed.conversation?.at(-2)?.id, parsed.messageEvidence?.at(-1)?.messageId);
});

test('counts individual user messages instead of turn identifiers', () => {
  const events = [codex(0, { type: 'task_started', turn_id: 'same-turn' })];
  for (let index = 1; index <= 12; index++) {
    events.push(codex(index * 10, { type: 'user_message', message: '指令 ' + index }));
    events.push(codex(index * 10 + 1, { type: 'agent_message', message: '回复 ' + index }));
  }
  events.push(codex(200, { type: 'user_message', message: '现在停在这里' }));
  const messages = parseCodex(jsonl(events)).conversation!;
  assert.equal(messages[0].text, '指令 9');
  assert.equal(messages.filter(message => message.role === 'user').length, 5);
  assert.equal(messages.at(-2)?.text, '回复 12');
  assert.equal(messages.at(-1)?.text, '现在停在这里');
});

test('keeps separate native sends of the same text while merging transcript copies', () => {
  const items = [1, 2].flatMap(index => [
    codex(index * 10, { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] }, 'response_item'),
    codex(index * 10 + 1, { type: 'item_completed', turn_id: 't', item: {
      type: 'UserMessage', id: 'native-' + index, client_id: 'client-' + index, content: [{ type: 'text', text: '继续' }],
    } }),
  ]);
  const result = parseCodex(jsonl([codex(0, { type: 'task_started', turn_id: 't' }), ...items]));
  assert.equal(result.conversation?.length, 2);
  const native = result.messageEvidence?.filter(entry => entry.clientId);
  assert.deepEqual(native?.map(entry => entry.messageId), result.conversation?.map(entry => entry.id));
});

test('Codex desktop keeps the text and attachments from one send in one message', () => {
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const prompt = '# Files mentioned by the user:\n\n## shot.png: /tmp/shot.png\n## report.pdf: /tmp/report.pdf\n\n## My request:\n请一起看。'
    + '\n\n附件 values.txt\n\n```\nfirst line\n```';
  const result = parseCodex(jsonl([
    codex(0, { type: 'task_started', turn_id: 't' }),
    codex(2, { type: 'message', role: 'user', content: [
      { type: 'input_text', text: prompt }, { type: 'input_text', text: '<image description="shot">' },
      { type: 'input_image', image_url: image }, { type: 'input_text', text: '</image>' },
    ] }, 'response_item'),
    codex(4, { type: 'item_completed', turn_id: 't', item: { type: 'UserMessage', id: 'native', client_id: 'client', content: [
      { type: 'text', text: prompt }, { type: 'local_image', path: '/tmp/shot.png' }, { type: 'local_file', path: '/tmp/report.pdf' },
    ] } }),
  ]));
  assert.equal(result.conversation?.length, 1);
  const [user] = result.conversation!;
  assert.equal(user.text, '请一起看。');
  assert.deepEqual(user.images, [image]);
  assert.deepEqual(user.files, [{ name: 'values.txt', text: 'first line' }, { name: 'report.pdf' }]);
  assert.equal(result.steps.find(step => step.kind === 'user')?.text, '请一起看。');
  assert.equal(result.messageEvidence?.find(entry => entry.clientId === 'client')?.messageId, user.id);
});

test('Codex keeps image-only messages in the chat and omits them from the timeline', () => {
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const result = parseCodex(jsonl([
    codex(0, { type: 'task_started', turn_id: 't' }),
    codex(1, { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: image }] }, 'response_item'),
    codex(2, { type: 'message', role: 'assistant', content: [{ type: 'output_image', image_url: image }] }, 'response_item'),
  ]));
  assert.deepEqual(result.conversation?.map(message => [message.role, message.images]), [['user', [image]], ['assistant', [image]]]);
  assert.ok(!result.steps.some(step => step.kind === 'user' || step.kind === 'message'));
});

test('Codex classifies commentary and keeps the formal response and elapsed time', () => {
  const result = parseCodex(jsonl([
    codex(0, { type: 'task_started', turn_id: 't' }),
    codex(1, { type: 'user_message', turn_id: 't', message: '检查结果' }),
    codex(20, { type: 'item_completed', turn_id: 't', item: { type: 'AgentMessage', id: 'note', phase: 'commentary', content: [{ type: 'Text', text: '正在测试。' }] } }),
    codex(30, { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '正在测试。' }] }, 'response_item'),
    codex(4000, { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '**通过**\n\n完整结果。' }] }, 'response_item'),
    codex(4020, { type: 'task_complete', turn_id: 't', completed_at: stamp(3990), duration_ms: 4020, last_agent_message: '**通过**\n\n完整结果。' }),
  ]));
  assert.deepEqual(result.conversation?.slice(1).map(entry => [entry.phase, entry.text, entry.elapsedMs]), [
    ['commentary', '正在测试。', undefined],
    ['final', '**通过**\n\n完整结果。', 4020],
  ]);
});

test('Codex groups waits and links a background poll to the command and its result', () => {
  const events = [codex(0, { type: 'task_started', turn_id: 't' })];
  for (let index = 0; index < 6; index++) {
    events.push(codex(index * 30000 + 1, { type: 'function_call', namespace: 'clock', name: 'sleep', arguments: '{"duration_ms":30000}', call_id: `sleep-${index}` }, 'response_item'));
    events.push(codex((index + 1) * 30000 + 1, { type: 'function_call_output', output: 'OK', call_id: `sleep-${index}` }, 'response_item'));
  }
  events.push(
    codex(180002, { type: 'function_call', name: 'exec_command', call_id: 'run', arguments: '{"cmd":"npm test"}' }, 'response_item'),
    codex(180004, { type: 'function_call_output', call_id: 'run', output: 'Process running with session ID 22\nOutput:\nstarting' }, 'response_item'),
    codex(180005, { type: 'function_call', name: 'write_stdin', call_id: 'poll', arguments: '{"session_id":22}' }, 'response_item'),
    codex(180255, { type: 'function_call_output', call_id: 'poll', output: 'Process exited with code 0\nOutput:\npassed' }, 'response_item'),
  );
  const parsed = parseCodex(jsonl(events));
  const wait = parsed.steps.find(step => step.count === 6);
  assert.equal(wait?.title, '等待 · ×6 · 共 3 分');
  assert.equal(wait?.durationMs, 180000);
  assert.match(parsed.steps.find(step => step.id === 'call:poll')?.title ?? '', /查看后台命令输出：跑测试 npm test/);
  assert.equal(parsed.steps.find(step => step.id === 'call:run')?.exitCode, 0);
  assert.equal(parsed.steps.find(step => step.id === 'call:run')?.output, 'passed');
  assert.equal(parsed.current, undefined);
});

test('Codex expands a tool script and matches the underlying native command once', () => {
  const parsed = parseCodex(jsonl([
    codex(1, { type: 'custom_tool_call', name: 'exec', call_id: 'tool-script', input: 'await Promise.all([\ntools.exec_command({cmd:"cat a.ts"}),\ntools.web__run({search_query:[{q:"Vite SPA"}]})\n]);' }, 'response_item'),
    codex(2, { type: 'item_completed', item: { type: 'CommandExecution', id: 'native-a', command: ['bash', '-lc', 'cat a.ts'], exit_code: 0, stdout: 'export {}' } }),
    codex(3, { type: 'item_completed', item: { type: 'McpToolCall', id: 'native-b', tool: 'web__run', arguments: { search_query: [{ q: 'Vite SPA' }] }, status: 'completed' } }),
    codex(4, { type: 'custom_tool_call_output', call_id: 'tool-script', output: 'Script completed' }, 'response_item'),
  ]));
  assert.deepEqual(parsed.steps.map(step => step.title).sort(), ['查看 a.ts', '检索："Vite SPA"'].sort());
  assert.equal(parsed.steps.find(step => step.kind === 'read')?.output, 'export {}');
});

test('Antigravity pairs adjacent indexed GENERIC results with a batch of distinct tools', () => {
  const row = (step_index: number, type: string, value: object = {}) => ({ step_index, type, source: 'MODEL', status: 'DONE', created_at: stamp(step_index * 1000), ...value });
  const parsed = parseAntigravity(jsonl([
    row(0, 'USER_INPUT', { content: '检查并修改配置' }),
    row(1, 'PLANNER_RESPONSE', { input_tokens: 15, output_tokens: 3, tool_calls: [{ name: 'read_file', args: { Path: '/fixture/config.ts' } }, { name: 'run_command', args: { CommandLine: 'pytest -q tests/' } }] }),
    row(2, 'GENERIC', { content: 'Showing lines 1-8\nconfig' }),
    row(3, 'GENERIC', { content: `Created At: ${stamp(2000)}\nCompleted At: ${stamp(3100)}\nCommand exited with code 2.\n\nCommand output:\n2 failed` }),
    row(4, 'PLANNER_RESPONSE', { tool_calls: [{ name: 'write_file', args: { Path: '/fixture/config.ts', Content: 'fixed' } }] }),
    row(5, 'GENERIC', { content: 'Wrote file' }),
    row(6, 'PLANNER_RESPONSE', { content: '已写入配置。' }),
  ]));
  assert.equal(parsed.depth, 'full');
  assert.equal(parsed.goal, '检查并修改配置');
  assert.equal(parsed.stats.filesChanged, 1);
  assert.equal(parsed.stats.commandsFailed, 1);
  assert.equal(parsed.steps.find(step => step.kind === 'read')?.title, '查看 config.ts');
  assert.equal(parsed.steps.find(step => step.kind === 'command')?.durationMs, 1100);
  assert.equal(parsed.steps.find(step => step.kind === 'command')?.exitCode, 2);
  assert.equal(parsed.lastMessage?.text, '已写入配置。');
  assert.equal(parseAntigravity(jsonl([row(1, 'USER_INPUT', { content: '仅对话' })])).depth, 'partial');
});

test('Claude pairs tool_use/tool_result without treating tool results as user turns', () => {
  const rows = [
    { type: 'user', uuid: 'u', timestamp: stamp(0), message: { role: 'user', content: '<system-reminder>hidden</system-reminder>修复 API' } },
    { type: 'assistant', uuid: 'a', timestamp: stamp(1), message: { role: 'assistant', stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'bash', name: 'Bash', input: { command: 'npm test' } },
      { type: 'tool_use', id: 'edit', name: 'Edit', input: { file_path: '/fixture/api.ts', old_string: 'old', new_string: 'new' } },
      { type: 'tool_use', id: 'grep', name: 'Grep', input: { pattern: 'api', path: '/fixture' } },
      { type: 'tool_use', id: 'task', name: 'Task', input: { description: '审查路由' } },
    ] } },
    { type: 'user', uuid: 'r1', timestamp: stamp(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bash', content: '2 failed', is_error: true }] }, toolUseResult: { exitCode: 1 } },
    { type: 'user', uuid: 'r2', timestamp: stamp(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'edit', content: 'OK' }, { type: 'tool_result', tool_use_id: 'grep', content: 'api.ts' }, { type: 'tool_result', tool_use_id: 'task', content: '结果' }] } },
    { type: 'assistant', uuid: 'final', timestamp: stamp(4), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已修改路由。' }] } },
  ];
  const parsed = parseClaude(jsonl(rows));
  assert.equal(parsed.depth, 'full');
  assert.equal(parsed.goal, '修复 API');
  assert.equal(parsed.stats.commandsFailed, 1);
  assert.equal(parsed.stats.filesChanged, 1);
  assert.equal(parsed.stats.subagents, 1);
  assert.equal(parsed.steps.filter(step => step.kind === 'user').length, 1);
  assert.equal(parsed.steps.find(step => step.id === 'call:bash')?.exitCode, 1);
  assert.equal(parsed.outcome, 'done');
});

test('DSH pairs v4 calls and approval decisions; a pending approval carries the operation', () => {
  const event = (seq: number, type: string, data: Record<string, unknown>) => ({ seq, type, time: epoch + seq, data });
  const rows = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { content: [{ type: 'text', text: '跑测试' }] }),
    event(3, 'tool/call', { turn: 1, step: 1, callId: 'shell-1', name: 'bash', arguments: '{"command":"npm test"}' }),
    event(4, 'approval/asked', { id: 'permission-1', callId: 'shell-1' }),
  ];
  const waiting = parseDsh(jsonl(rows));
  assert.deepEqual(waiting.waiting, { reason: 'permission', text: '跑测试 npm test' });
  assert.equal(rulesHeadline('needs-you', waiting, waiting.waiting), '等你批准：跑测试 npm test');
  rows.push(event(5, 'approval/decided', { id: 'permission-1', outcome: 'approved' }));
  rows.push(event(6, 'tool/result', { message: { toolCallId: 'shell-1', isError: false, content: [{ type: 'text', text: 'Command exited with code 0.\nOutput:\npassed' }] } }));
  rows.push(event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
  const parsed = parseDsh(jsonl(rows));
  assert.equal(parsed.depth, 'partial');
  assert.equal(parsed.waiting, undefined);
  assert.equal(parsed.steps.filter(step => step.kind === 'approval').length, 1);
  assert.equal(parsed.steps.find(step => step.kind === 'command')?.output, 'passed');
});

test('Gemini CLI reads JSONL message updates and call results with partial depth', () => {
  const rows = [
    { sessionId: 's', projectHash: 'p', startTime: stamp(0) },
    { id: 'u', type: 'user', timestamp: stamp(1), content: [{ text: '核对入口' }] },
    { id: 'm', type: 'gemini', timestamp: stamp(2), toolCalls: [{ id: 'file', name: 'read_file', args: { file_path: '/fixture/README.md' }, status: 'executing' }] },
    { $set: { 'messages.1.toolCalls': [{ id: 'file', name: 'read_file', args: { file_path: '/fixture/README.md' }, status: 'success', result: [{ functionResponse: { response: { output: '入口说明' } } }] }] } },
    { id: 'f', type: 'gemini', timestamp: stamp(4), content: '已核对。' },
  ];
  const parsed = parseGeminiCli(jsonl(rows));
  assert.equal(parsed.depth, 'partial');
  assert.equal(parsed.steps.find(step => step.kind === 'read')?.output, '入口说明');
  assert.equal(parsed.steps.find(step => step.kind === 'read')?.state, 'done');
  assert.equal(parsed.outcome, 'done');
});

test('output caps UTF-8 bytes and lines and preserves an early failure', () => {
  const text = outputTail(['Assertion error: important', ...Array.from({ length: 100 }, (_, index) => `${index} ${'日志'.repeat(80)}`)].join('\n'), true)!;
  assert.ok(Buffer.byteLength(text) <= 4096);
  assert.ok(text.split('\n').length <= 40);
  assert.match(text, /Assertion error/);
  assert.match(text, /99 日志/);
});

test('Codex image history includes local paths and generated outputs beyond the send limit',()=>{
  const image='data:image/png;base64,iVBORw0KGgo=';
  const parsed=parseCodex(jsonl([
    codex(1,{type:'task_started',turn_id:'a'}),
    codex(2,{type:'user_message',message:'看图',images:[image,image,image],local_images:['fourth.png']}),
    codex(3,{type:'message',role:'user',content:[{type:'input_text',text:'看图'},{type:'localImage',path:'first.png'}]},'response_item'),
    codex(4,{type:'image_generation_call',id:'ig',result:image.split(',')[1]},'response_item'),
    codex(5,{type:'message',role:'assistant',content:[{type:'output_image',image_url:image}]},'response_item'),
  ]));
  assert.deepEqual(parsed.conversation?.map(m=>m.images),[[image,image,image,'fourth.png'],[image],[image]]);
});

test('Claude and Gemini image-only entries preserve regular image parts and skip thought data',()=>{
  const data='iVBORw0KGgo=';
  const base64={type:'image',source:{type:'base64',media_type:'image/png',data}};
  const claude=parseClaude(jsonl([{type:'user',timestamp:stamp(1),uuid:'one',message:{role:'user',content:[base64]}}]));
  const inlineData={mimeType:'image/png',data};
  const gemini=parseGeminiCli(jsonl([{type:'user',timestamp:stamp(1),id:'one',content:[{inlineData},{inlineData,thought:true}]}]));
  for (const result of [claude,gemini]) assert.deepEqual(result.conversation?.[0]?.images,['data:image/png;base64,'+data]);
});
