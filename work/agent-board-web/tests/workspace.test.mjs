import { test } from "node:test";
import assert from "node:assert/strict";
import { completionTime, defaultRules, deviceState, fresh, groupProjects, newDiagnostics,
  pageFromURL, projectOf, receiptLabel, recordSample, taskAlerts } from "../src/logic/workspace.ts";

const now = 2_000_000;
const task = { id: "a", tool: "codex", title: "Align", project: "rgbd", deviceId: "one", status: "working",
  updatedAt: now - 15 * 60_000, stats: { commandsFailed: 3 } };

test("incoming task links take precedence over the workspace route", () => {
  const page = query => pageFromURL(new URLSearchParams(query));
  assert.equal(page(""), "home");
  assert.equal(page("view=projects"), "projects");
  assert.equal(page("view=unknown"), "home");
  assert.equal(page("view=alerts&task=codex%3A1"), "sessions");
});

test("project groups span devices and tools; explicit project tag overrides the reported name", () => {
  const other = { ...task, id: "b", project: "different", status: "needs-you", tool: "claude", deviceId: "two",
    meta: { tags: ["回归", "项目/rgbd", "项目/other"] } };
  const groups = groupProjects([task, other, { ...task, id: "c", project: undefined }]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, "rgbd");
  assert.deepEqual(groups[0].items.map(t => t.id), ["b", "a"]);
  assert.equal(groups[0].sources, 2);
  assert.equal(groups[0].working, 1);
  assert.equal(groups[0].waiting, 1);
  assert.equal(groups[0].tools.length, 2);
  assert.equal(groups[1].name, "未分组");
  assert.equal(projectOf({ cwd: "C:\\repos\\work\\" }), "work");
});

test("combine overlapping warnings and use the most recent evidence for inactivity", () => {
  const alerts = override => taskAlerts([{ ...task, ...override }], now, defaultRules);
  assert.deepEqual(alerts({})[0].reasons, ["15 分钟无新记录", "本轮 3 条命令失败"]);
  assert.equal(alerts({ stage: { at: now } })[0].reasons.length, 1);
  assert.equal(alerts({ updatedAt: 0, stats: {} }).length, 0);
  assert.equal(alerts({ current: { at: now }, stats: {} }).length, 0);
  assert.equal(alerts({ status: "needs-you" }).length, 0);
  assert.equal(alerts({ status: "idle", turnOutcome: "done" }).length, 0);
  assert.equal(alerts({ status: "failed" })[0].failed, true);
  assert.equal(alerts({ meta: { archived: true } }).length, 0);
  assert.equal(taskAlerts([task], now, { quietMinutes: 0, failedCommands: 0 }).length, 0);
});

test("unavailable sources do not create stalled task incidents", () => {
  const device = { id: "one", name: "lab", online: true };
  for (const state of [{ online: false }, { reconnecting: true }, { awaitingSnapshot: true }, { stale: true }]) {
    const source = { ...device, ...state };
    assert.notEqual(deviceState(source), "在线");
    assert.equal(fresh(task, [source]), false);
    assert.equal(taskAlerts([task], now, defaultRules, [source]).length, 0);
  }
  assert.equal(fresh({ ...task, deviceDataStale: true }), false);
  assert.equal(fresh({ ...task, deviceOnline: false }), false);
  assert.equal(fresh(task), true);
});

test("only an explicit completed round can be reviewed", () => {
  const t = { ...task, status: "idle", turn: { endedAt: now } };
  assert.equal(completionTime(t), 0);
  assert.equal(completionTime({ ...t, turnOutcome: "aborted" }), 0);
  assert.equal(completionTime({ ...t, turnOutcome: "done", status: "working" }), 0);
  assert.equal(completionTime({ ...t, turnOutcome: "done" }), now);
});

test("diagnostics retain last 30 results and deduplicate transitions through fetch errors", () => {
  const snapshot = { devices: [{ id: "one", name: "A", online: true }] };
  let log = recordSample(newDiagnostics(), { at: 1, ms: 33, status: 200 }, snapshot);
  assert.equal(log.events.length, 0);
  for (let i = 2; i < 42; i++) log = recordSample(log, { at: i, ms: 30, error: "offline" });
  assert.equal(log.events.length, 1);
  log = recordSample(log, { at: 42, ms: 8, status: 304 }, snapshot);
  assert.deepEqual(log.events.map(e => e.state), ["在线", "读取失败"]);
  assert.equal(log.samples.length, 30);
  assert.equal(log.samples.at(-1).status, 304);
  for (let i = 43; i < 80; i++) log = recordSample(log, { at: i, ms: 4 }, { devices: [{ ...snapshot.devices[0], online: i % 2 === 0 }] });
  assert.equal(log.events.length, 20);
  assert.equal(log.events[0].name, "A");
});

test("queued and unconfirmed receipts do not imply confirmed delivery", () => {
  assert.equal(receiptLabel({ state: "queued" }), "看板已排队");
  assert.equal(receiptLabel({ state: "processing" }), "等待原会话确认");
  assert.equal(receiptLabel({ state: "processing", deliveryConfirmed: true }), "原客户端已收到");
  assert.equal(receiptLabel({ state: "unconfirmed" }), "送达待确认");
});
