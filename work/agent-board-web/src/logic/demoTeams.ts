import { assignmentsOf, complete, planning, work } from "../../../agent-board-preview/teamFlow";
import type { TeamChange, TeamDraft, TeamProject } from "../../../agent-board-preview/teamTypes";
import { demoSnapshot } from "../mock";
import { qualifiedId } from "./delegation";

// The preview runs the same routing logic but has no transport or access to real sessions.
const storageKey = "lookout-team-preview-2";
export function demoTeams(): TeamProject[] {
  try { return JSON.parse(localStorage.getItem(storageKey) ?? "[]"); } catch { return []; }
}
function save(p: TeamProject) {
  p.updatedAt = Date.now();
  let unbound = 0;
  const rows = demoTeams().filter(item=>item.id !== p.id).map(item =>
    p.bindingId && p.bindingId === item.bindingId ? { ...item, bindingId:undefined } : item);
  localStorage.setItem(storageKey, JSON.stringify([p,...rows.filter(item=>item.bindingId || ++unbound <= 12)]));
  return p;
}
function rosterKey(p: TeamProject) {
  return JSON.stringify([p.leader.id,...p.members.map(m=>m.id).sort()]);
}
function bindPreview(p:TeamProject) {
  if (demoTeams().some(t=>t.bindingId && rosterKey(t)===rosterKey(p))) throw new Error("这组成员已绑定，请从领导者会话发起下一轮。");
  p.bindingId = p.seriesId = crypto.randomUUID();
}
export function previewProject(d: TeamDraft) {
  const tasks = demoSnapshot().tasks;
  const participant = (id: string, key: string, hint = "", prompt = "") => {
    const t = tasks.find(t => qualifiedId(t) === id);
    if (!t) throw new Error("演示会话不可用。");
    return { id, key, title:t.title, device:t.deviceName || "本机", tool:t.tool, project:t.project || "", hint, prompt };
  };
  const p: TeamProject = { id:d.id, title:d.title || d.goal.slice(0,50), goal:d.goal, notes:d.notes, leader:participant(d.leader,"L"),
    members:d.members.map((m,i) => participant(m.id,"M"+(i+1),m.hint,m.prompt)), createdAt:Date.now(), updatedAt:Date.now(),
    stage:"review", paused:false, budget:d.budget, rounds:d.rounds, policy:d.policy, assignments:{}, jobs:[], revision:1 };
  if (d.previous) {
    const old = demoTeams().find(t=>t.id === d.previous?.id && t.bindingId === d.previous.bindingId);
    if (!old || old.revision !== d.previous.revision || rosterKey(old)!==rosterKey(p)) throw new Error("请刷新后核对团队。");
    p.bindingId = p.seriesId = old.bindingId;
    p.workspace = old.workspace;
  } else if (d.bind) bindPreview(p);
  p.workspace ??= "演示/projects/" + (p.seriesId ?? p.id);
  if (d.assignments) { p.assignments=assignmentsOf(p,d.assignments); p.manualPlan=true; }
  else {
    const plan = planning(p);
    p.jobs.push(plan);
    complete(p,plan,JSON.stringify({assignments:p.members.map((m,i)=>({member:m.key,task:m.hint || "从角度 "+(i+1)+" 独立分析目标并核实依据"}))}));
  }
  return save(p);
}

export function changePreview(p: TeamProject, c: TeamChange) {
  const item = demoTeams().find(row => row.id === p.id);
  if (!item || p.revision !== item.revision) throw new Error("演示项目已变化，请刷新。");
  item.revision++;
  if (c.action === "bind") bindPreview(item);
  else if (c.action === "unbind" && item.bindingId === c.bindingId) item.bindingId = undefined;
  else if (c.action === "approve" && item.stage === "review") {
    item.policy = c.policy;
    item.assignments = assignmentsOf(item,c.assignments);
    item.budget=c.budget; item.rounds=c.rounds; item.round=1; item.stage="running";
    for (const m of item.members) m.prompt=c.prompts?.[m.key] ?? m.prompt;
    for (const [key,task] of Object.entries(item.assignments)) item.jobs.push(work(item,key,task));
    const first = Object.keys(item.assignments)[0];
    // Synthetic replies are labelled. Do not attempt a real dispatch, even on Android.
    for (const j of item.jobs) {
      if (j.state === "done") continue;
      j.sentAt=Date.now();
      const response = j.kind === "work" && j.to === first && j.round === 1 && (item.policy?.unlimited || item.policy?.interventions) ?
        JSON.stringify({ask:"L",event:"question",question:"演示：需要独立复核吗？"}) :
        j.kind === "consult" ? "演示：请补充验证条件，并标出不确定性。" :
        j.kind === "moderate" && j.round === 1 ? JSON.stringify({next:[{member:first,task:"演示：针对分歧补充证据。"}]}) :
        j.kind === "summary" || j.kind === "moderate" ? "演示流程结束。这里会显示领导者的最终结论、分歧与验证结果。" : "演示回复，未实际执行。";
      complete(item,j,response);
    }
  } else if (c.action === "verify") item.stage="verified";
  else if (c.action === "cancel") item.stage="cancelled";
  return save(item);
}
