import type { Step } from "../types";

const NOISE = [
  /^退出码\s*0$/,
  /^exit\s*(code)?\s*0$/i,
  /^0\s*(ms|毫秒)$/i,
  /^耗时\s*0\s*(ms|毫秒)$/,
  /^用时\s*0\s*(ms|毫秒|秒)$/,
];

/** 去掉“退出码 0 · 0 毫秒”这类没有信息量的片段。 */
export function cleanDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  const parts = detail.split(/\s*[·•]\s*|\s+\|\s+/);
  const useful = parts.filter(part => part && !NOISE.some(rule => rule.test(part.trim())));
  if (parts.length === useful.length) return detail;
  return useful.length ? useful.join(" · ") : undefined;
}

/** 0 或缺失的耗时不展示。 */
export function meaningfulDuration(step: Pick<Step, "durationMs" | "state">) {
  return step.state === "running" || (step.durationMs != null && step.durationMs >= 1);
}

export type StepGroup = { key: string; steps: Step[] };

function sameKind(a: Step, b: Step) {
  return a.turnId === b.turnId && a.kind === b.kind && a.title === b.title && a.state === "done" && b.state === "done"
    && a.kind !== "user" && a.kind !== "message" && a.kind !== "turn" && !a.text && !b.text;
}

/** 连续、标题相同且都已成功的步骤折叠为一组，便于扫读。 */
export function groupRepeats(steps: readonly Step[]): StepGroup[] {
  const out: StepGroup[] = [];
  for (const step of steps) {
    const last = out[out.length - 1];
    if (last && sameKind(last.steps[0], step)) last.steps.push(step);
    else out.push({ key: step.id, steps: [step] });
  }
  return out;
}
