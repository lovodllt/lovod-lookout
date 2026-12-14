import { test } from "node:test";
import assert from "node:assert/strict";
import { appendHandoffResult, approvalOf, messageOf, outgoingHandoffs, qualifiedId, quotedInstruction, sessionCode, sessionMatch, sessionSearch, targetState } from "../src/logic/delegation.ts";
import { pageFromURL } from "../src/logic/workspace.ts";
import { distinctAssignments, leaderDraft, memberInstruction } from "../src/logic/delegation.ts";

test("hub and paired views address one target using the same ID", () => {
  assert.equal(qualifiedId({ id: "codex:1" }), "local|codex:1");
  assert.equal(qualifiedId({ id: "pc|codex:1", deviceId: "pc" }), "pc|codex:1");
  assert.equal(qualifiedId({ id: "codex:1", deviceId: "pc" }), "pc|codex:1");
  assert.equal(pageFromURL(new URLSearchParams("view=collaboration")), "collaboration");
});
test("logs never authorize decisions and questions stay separate from approvals", () => {
  const task = { id: "demo", status: "needs-you", headline: "检查权限", waiting: { reason: "permission" } };
  assert.equal(approvalOf(task).summary, task.headline);
  assert.ok(!approvalOf(task).canDecide);
  assert.equal(approvalOf({ ...task, waiting: { reason: "question" } }), undefined);
  assert.equal(approvalOf({ ...task, status: "idle", approval: { canDecide: true } }), undefined);
});
test("message preview uses the saved payload and never adds source conversation details", () => {
  const item = { title: "Test", instruction: "Check", fromTitle: "private source", reviewNote: "Retest" };
  assert.doesNotMatch(messageOf(item), /private/);
  assert.match(messageOf(item), /Retest/);
  assert.equal(messageOf({ ...item, message: "server message" }), "server message");
});

test("session lookup matches all terms across devices, labels and conversation excerpts", () => {
  assert.equal(sessionCode({ id: "win|codex:1" }), sessionCode({ id: "codex:1" }));
  assert.equal(sessionCode({ id: "win|codex:1", sessionId: "123456789" }), "#3456789");
  const words = sessionSearch(" Linux  缩略图 LINUX ");
  assert.deepEqual(words, ["linux", "缩略图"]);
  const messages = ["同名会话", "a".repeat(350) + "缩略图请求返回 404"];
  assert.match(sessionMatch(words, ["Linux"], messages), /^….{18}缩略图/);
  assert.equal(sessionMatch(words, ["Windows"], messages), undefined);
  assert.equal(sessionMatch([], [], [undefined, "", "摘要"]), "摘要");
  assert.equal(sessionMatch(["[a]*"], [], ["[a]*"]), "[a]*");
});

test("the picker distinguishes queued, manual and unavailable sessions", () => {
  const t = { tool: "codex", surface: "桌面端", status: "idle" };
  assert.equal(targetState(t), "可直发");
  const ide = { ...t, surface: "IDE 扩展" };
  assert.equal(targetState(ide), "可直发");
  assert.equal(targetState(ide, false, { reason: "当前会话仅支持查看。" }), "仅手动");
  assert.equal(targetState({ ...t, surface: "Codex 客户端" }), "可直发");
  assert.equal(targetState({ ...t, surface: "云端" }), "仅手动");
  assert.equal(targetState({ ...t, status: "working" }), "需排队");
  assert.equal(targetState({ ...t, status: "unknown" }), "仅手动");
  assert.equal(targetState({ ...t, deviceOnline: false }), "离线");
  assert.equal(targetState({ ...t, deviceDataStale: true }), "数据滞后");
  assert.equal(targetState({ ...t, tool: "gemini", surface: "Antigravity 桌面端" }), "仅手动");
  assert.equal(targetState({ ...t, tool: "gemini", surface: "Antigravity CLI" }), "可直发");
});

test("each member gets an independent assignment and only its own selected context", () => {
  assert.ok(distinctAssignments([""]));
  assert.ok(!distinctAssignments(["修复", ""]));
  assert.ok(!distinctAssignments(["复查 CLI", " 复查   cli "]));
  assert.ok(distinctAssignments(["修复", "复查"]));
  const a = memberInstruction("图片任务", "修复", [{ role: "user", text: "路径 A" }]);
  const b = memberInstruction("图片任务", "复查", []);
  assert.match(a, /图片任务.*修复.*路径 A/s);
  assert.doesNotMatch(b, /路径 A|修复/);
  assert.equal(memberInstruction("目标", "", []), "目标");
});

test("only explicitly selected text is added to the instruction", () => {
  assert.equal(quotedInstruction("  复查  ", []), "复查");
  const text = quotedInstruction("复查", [{ role: "assistant", text: "第一行\n第二行", images: ["private"] }]);
  assert.match(text, /引用来源会话的 AI 回复\n> 第一行\n> 第二行/);
  assert.doesNotMatch(text, /private/);
});

test("show returned work only in its original device and prioritize items awaiting review", () => {
  const task = { deviceId: "win", id: "codex:1" };
  const row = { fromTaskId: "win|codex:1", status: "verified", updatedAt: 4 };
  const pending = { ...row, status: "delivered", updatedAt: 1 };
  const rows = [row, { ...row, fromTaskId: "linux|codex:1" }, { ...row, status: "cancelled" }, pending];
  assert.deepEqual(outgoingHandoffs(rows, task), [pending, row]);
  assert.deepEqual(outgoingHandoffs(rows, { ...task, id: row.fromTaskId }), [pending, row]);
});

test("returning a result keeps the current draft and skips duplicate or rejected results", () => {
  const row = { title: "复查", toDevice: "Windows", deliverable: "一\n二", status: "delivered" };
  const draft = appendHandoffResult("原草稿", row);
  assert.equal(draft, "原草稿\n\n【协作结果】复查 · Windows\n> 一\n> 二");
  assert.equal(appendHandoffResult(draft, row), draft);
  assert.equal(appendHandoffResult("", { ...row, status: "rejected" }), "");
  const other = { ...row, deliverable: "另一个意见", status: "verified", toDevice: "Linux" };
  const combined = leaderDraft(draft, [row, other, { ...row, status: "rejected", deliverable: "无效结果" }]);
  assert.ok(combined.startsWith(draft));
  assert.match(combined, /另一个意见.*分歧/s);
  assert.doesNotMatch(combined, /无效结果/);
  assert.equal(leaderDraft(combined, [row, other]), combined);
});

test("manual extra instructions survive a single member selection and stay with the target", () => {
  const one = memberInstruction("检查结果", "", [], "  只核对显存  ");
  const two = memberInstruction("检查结果", "独立复测", [{ role: "user", text: "附上证据" }], "只测吞吐");
  assert.match(one, /补充提示\n只核对显存$/);
  assert.doesNotMatch(two, /显存/);
  assert.match(two, /独立复测[\s\S]*只测吞吐[\s\S]*附上证据/);
});
