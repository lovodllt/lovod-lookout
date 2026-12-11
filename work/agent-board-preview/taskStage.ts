import type { Activity, Step, TaskStage, TaskStatus, Waiting } from './types.ts';
import { display, fileLabel } from './traceFields.ts';
import { SUMMARY_PROGRESS_LENGTH, SUMMARY_TASK_LENGTH, summarySentence, summaryText } from './summaryText.ts';

type Phase = 'test' | 'train' | 'build' | 'edit' | 'search' | 'other';
const stageLabels: Partial<Record<Phase, string>> = { test: '运行测试', train: '训练模型', build: '构建项目' };
const noise = /^(?:设置运行环境|运行脚本：\w+ (?:脚本|内联脚本)|检查运行进程|检查监听与连接|查看后台命令输出|安排计划任务)/;
const substantiveKinds = ['command', 'edit', 'search', 'read', 'agent', 'tool'];

function reportedTask(steps: Step[]): string | undefined {
  const newestAction = steps.find(step => substantiveKinds.includes(step.kind));
  if (!newestAction) return;
  for (const step of steps) {
    if (step.kind !== 'message' || step.at > newestAction.at) continue;
    const note = summarySentence(step.text, 150);
    const action = note?.match(/^(?:我(?:现在|接下来|会|先|将|正在)+|接下来|现在|正在|先)\s*(.+)/u)?.[1];
    if (!action) continue;
    if (/回放/.test(action) && /例子|核对|检查|验证|测试|对比|复核/.test(action)) return '核对回放测试结果';
    if (/^(?:对比|评测|验证|核对|检查|测试|训练|修复|修改|整理|汇总|排查|跑)/.test(action)) {
      return summaryText(action.split(/[。！？]/, 1)[0], SUMMARY_TASK_LENGTH);
    }
  }
}

function phaseOf(step: Step): Phase {
  const activity = step.title + ' ' + (step.command ?? '').split('\n', 1)[0];
  if (step.kind === 'command') {
    if (/\b(?:pytest|py\.test|unittest|vitest|jest|ctest)\b|(?:npm|pnpm|yarn|cargo|go)\s+(?:run\s+)?test\b|跑测试|回归测试|\b(?:evaluate|eval_model|eval_dataset)\b/i.test(activity)) return 'test';
    if (/\btrain(?:ing)?\.(?:py|sh)\b|\btrain_[a-z0-9_]+|\byolo\s+(?:segment\s+|detect\s+)?train\b|\btorchrun\b|训练模型/i.test(activity)) return 'train';
    if (/构建项目|\b(?:npm|pnpm|yarn|cargo)\s+(?:run\s+)?build\b|\bcmake\s+--build\b/i.test(activity)) return 'build';
  }
  return step.kind === 'edit' ? 'edit' : step.kind === 'search' ? 'search' : 'other';
}

function datasetOf(step: Step): string | undefined {
  const result = (step.output ?? '').match(/^\s*(?:current dataset|testing dataset|evaluating dataset|数据集)\s*[:=]\s*([^\s,;]+)|(?:正在评测|正在测试)\s*([^\s，：:]+)\s*数据集/im);
  const observed = display(result?.[1] ?? result?.[2], 60);
  if (observed) return '数据集：' + observed;
  const value = (step.command ?? '').split('\n', 1)[0].match(/(?:^|\s)(?:--dataset(?:-name|-path)?|--data|dataset|data)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/i);
  const name = display(value?.[1] ?? value?.[2] ?? value?.[3], 160);
  return name ? '数据集参数：' + fileLabel(name) : undefined;
}

function completionDetail(step: Step, phase: Phase): string | undefined {
  const raw = step.output ?? '';
  const evidence: string[] = [];
  if (phase === 'test' || phase === 'train') {
    const dataset = datasetOf(step);
    if (dataset) evidence.push(dataset);
    const count = [...raw.matchAll(/\b(\d+)\s+(passed|failed|skipped)\b/gi)].slice(-5);
    const byKind = new Map(count.map(match => [match[2].toLowerCase(), match[1]]));
    const labels: Record<string, string> = { passed: '通过', failed: '失败', skipped: '跳过' };
    for (const [kind, value] of byKind) evidence.push(value + ' 项' + labels[kind]);
    const position = phase === 'train'
      ? raw.match(/\bepoch\s*[:#]?\s*(\d+)\s*\/\s*(\d+)/gi)?.at(-1)
      : raw.match(/(?:\b(?:tests?|batches?|samples?)\s*[:#]?\s*\d+\s*\/\s*\d+|(?:样本|用例|批次)\s*\d+\s*\/\s*\d+)/gi)?.at(-1);
    if (position) evidence.push(position);
  }
  if (!evidence.length && step.detail) evidence.push(step.detail);
  return evidence.length ? evidence.join(' · ') : undefined;
}

export function rulesStage(status: TaskStatus, activity?: Activity, waiting?: Waiting): TaskStage | undefined {
  if (!activity || activity.depth === 'session-only') return;
  const activePlan = status === 'working' || status === 'needs-you'
    ? activity.plan?.findIndex(item => item.status === 'active') ?? -1
    : -1;
  const planTask = activePlan >= 0 ? activity.plan![activePlan].text : undefined;
  const since = activity.turn?.startedAt ?? 0;
  const recent = activity.steps.filter(step => step.at >= since);
  const planStep = planTask ? recent.find(step => step.kind === 'plan') : undefined;
  const current = status === 'working' ? activity.current : undefined;
  const notable = recent.find(step => step.at >= (planStep?.at ?? since) && ['command', 'edit', 'search', 'agent'].includes(step.kind)
    && (step.state === 'done' || step.state === 'failed') && !noise.test(step.title));
  const action = current && !noise.test(current.title) ? current : notable;
  const phase = action ? phaseOf(action) : 'other';
  const reported = reportedTask(recent);
  const progressEvidence = action ? completionDetail(action, phaseOf(action)) : undefined;
  const planProgress = planTask ? `第 ${activePlan + 1}/${activity.plan!.length} 步` : undefined;

  if (status === 'needs-you') {
    const task = summaryText(planTask ?? (waiting?.reason === 'question' ? '等待用户回答' : waiting?.reason === 'permission' ? '等待用户审批' : '等待用户处理'), SUMMARY_TASK_LENGTH);
    return { task, progress: summaryText(waiting?.text, SUMMARY_PROGRESS_LENGTH), at: recent.find(step => step.kind === 'approval' && step.state === 'running')?.at, source: 'rules' };
  }
  if (activity.outcome && status !== 'working') {
    const label = activity.outcome === 'aborted' ? '最近一轮已中断' : activity.outcome === 'failed' ? '最近一轮执行失败' : '最近一轮已完成';
    return {
      task: summaryText(reported ?? (phase !== 'other' ? stageLabels[phase] ?? action?.title : undefined), SUMMARY_TASK_LENGTH) ?? label,
      progress: summaryText(activity.failure, SUMMARY_PROGRESS_LENGTH) ?? summarySentence(activity.lastMessage?.text) ?? summaryText(progressEvidence ?? action?.title, SUMMARY_PROGRESS_LENGTH),
      at: activity.turn?.endedAt ?? action?.at, source: 'rules',
    };
  }
  const latest = activity.lastMessage?.at ?? 0;
  const line = summarySentence(activity.lastMessage?.text);
  const waitingStage = status === 'working' && line && latest >= (action?.at ?? since)
    ? /^\s*(?:我|目前|当前|现在)*\s*正在\s*(?:等待|等候|等)(?:后台|本轮)?\s*(训练|测试|评测)/.exec(line)?.[1]
    : undefined;
  if (!planTask && !action && !waitingStage && !reported) return;
  const task = summaryText(planTask ?? (waitingStage ? '等待' + waitingStage + '结果' : stageLabels[phase] ?? reported ?? action?.title), SUMMARY_TASK_LENGTH);
  const label = action && (planTask || stageLabels[phase]) && action.title !== task ? action.title : undefined;
  const state = action?.state === 'running' ? '已启动' : action?.state === 'failed' ? '最近一次操作失败' : undefined;
  const progress = summaryText([planProgress, waitingStage ? line : label ?? (planTask ? undefined : state), progressEvidence].filter(Boolean).join(' · '), SUMMARY_PROGRESS_LENGTH)
    ?? (reported ? summarySentence(activity.lastMessage?.text) : undefined);
  return { task, progress, at: waitingStage ? latest : action?.at ?? planStep?.at ?? (reported ? latest : undefined), source: 'rules' };
}
