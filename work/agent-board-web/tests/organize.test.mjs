import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMetaPatch, mergeMeta, parseTags, splitQuery, matchesTags } from "../src/logic/meta.ts";
import { cleanDetail, groupRepeats, meaningfulDuration } from "../src/logic/timeline.ts";
import { buildTaskTree, filterTaskTree } from "../src/taskTree.ts";
import { duration } from "../src/format.ts";

test("multiple tag prefixes narrow a case-insensitive full-text query", () => {
  const tags = parseTags(" #RGBD，监控, rgbd  #监控 必看");
  assert.deepEqual(tags, ["RGBD", "监控", "必看"]);
  assert.equal(parseTags("a b c d e f g h i").length, 8);
  const search = splitQuery(" #rg  Test  #监");
  assert.equal(search.text, "test");
  assert.ok(matchesTags({ tags }, search.tags));
  assert.equal(matchesTags({ tags: ["监控"] }, search.tags), false);
});

test("clearing a label survives a late or newer snapshot", () => {
  const first = { alias: "test", pinned: true, tags: ["one"], updatedAt: 1 };
  const clear = applyMetaPatch(first, { alias: "", tags: [], pinned: false }, 2);
  assert.deepEqual(clear, { updatedAt: 2 });
  assert.deepEqual(mergeMeta(first, clear), clear);
  assert.deepEqual(mergeMeta(clear, first), clear);
});

test("a pinned subtask promotes its thread, aliases are searchable and the count excludes context", () => {
  const tasks = [{ id: "other", title: "a" }, { id: "parent", title: "b" },
    { id: "child", attachedTo: "parent", title: "c", meta: { alias: "Retest", pinned: true } }];
  const { roots, parents } = buildTaskTree(tasks, tasks);
  assert.equal(roots[0].task.id, "parent");
  assert.equal(parents.get("child").id, "parent");
  const found = filterTaskTree(roots, new Set(tasks.map(t => t.id)), "test");
  assert.equal(found.length, 1);
  assert.equal(found[0].matchCount, 1);
  assert.equal(found[0].children[0].task.id, "child");
});

test("timeline folds adjacent successes without losing failures, messages or rounds", () => {
  const base = { title: "check", kind: "command", state: "done", turnId: "1" };
  const steps = [{}, {}, { state: "failed" }, {}, { turnId: "2" }, { kind: "message" }, { kind: "message" }]
    .map((extra, i) => ({ ...base, id: String(i), ...extra }));
  const runs = groupRepeats(steps);
  assert.deepEqual(runs.map(run => run.steps.length), [2, 1, 1, 1, 1, 1]);
  assert.deepEqual(runs.flatMap(run => run.steps), steps);
  assert.equal(cleanDetail("退出码 0 · 0 毫秒"), undefined);
  assert.equal(cleanDetail("退出码 0 · 修改 a|b"), "修改 a|b");
  assert.equal(cleanDetail("a | b"), "a | b");
  assert.equal(meaningfulDuration({ durationMs: 0, state: "done" }), false);
  assert.equal(duration(479999), "8分");
});
