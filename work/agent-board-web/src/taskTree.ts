import type { Task } from "./types";

export type TaskBranch = {
  task: Task;
  children: TaskBranch[];
  matchCount: number;
};

export function buildTaskTree(tasks: Task[], recent: Task[]) {
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const branches = new Map<string, TaskBranch>();
  const parents = new Map<string, Task>();
  const roots: TaskBranch[] = [];

  for (const task of recent) {
    const lineage = [task];
    const seen = new Set([task.id]);
    let member = task;
    while (member.attachedTo) {
      const parent = tasksById.get(member.attachedTo);
      if (!parent || parent.tool !== member.tool || parent.deviceId !== member.deviceId) break;
      if (seen.has(parent.id)) {
        lineage.length = 1;
        break;
      }
      lineage.push(parent);
      seen.add(parent.id);
      member = parent;
    }

    let parent: TaskBranch | undefined;
    for (const member of lineage.reverse()) {
      let branch = branches.get(member.id);
      if (!branch) {
        branch = { task: member, children: [], matchCount: 0 };
        branches.set(member.id, branch);
        if (parent) {
          parent.children.push(branch);
          parents.set(member.id, parent.task);
        } else {
          roots.push(branch);
        }
      }
      parent = branch;
    }
  }

  // A pinned child promotes its thread without detaching it from the parent.
  function prioritize(items: TaskBranch[]): boolean {
    const pinned = new Set<TaskBranch>();
    for (const item of items) {
      if (prioritize(item.children) || item.task.meta?.pinned) pinned.add(item);
    }
    if (pinned.size) items.sort((a, b) => Number(pinned.has(b)) - Number(pinned.has(a)));
    return pinned.size > 0;
  }
  prioritize(roots);
  return { roots, branches, parents };
}

export function filterTaskTree(
  roots: TaskBranch[], eligible: ReadonlySet<string>, query: string,
): TaskBranch[] {
  function filter(branches: TaskBranch[], ancestorMatches: boolean): TaskBranch[] {
    return branches.flatMap(({ task, children }) => {
      const matchesQuery = ancestorMatches || [task.title, task.meta?.alias, task.deviceName, task.sessionId, task.headline, task.stage?.task, task.stage?.progress,
        task.project, task.goal, task.cwd].some(value => value?.toLowerCase().includes(query));
      const matches = matchesQuery && eligible.has(task.id);
      const filteredChildren = filter(children, matchesQuery);
      const matchCount = Number(matches) + filteredChildren.reduce((sum, child) => sum + child.matchCount, 0);
      return matchCount ? [{ task, children: filteredChildren, matchCount }] : [];
    });
  }
  return filter(roots, !query);
}

export function expandedTasks(branches: TaskBranch[], collapsed: ReadonlySet<string>): Task[] {
  return branches.flatMap(({ task, children }) => collapsed.has(task.id)
    ? [task] : [task, ...expandedTasks(children, collapsed)]);
}
