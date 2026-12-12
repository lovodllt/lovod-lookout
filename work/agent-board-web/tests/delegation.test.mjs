import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalOf, messageOf, qualifiedId, quotedInstruction, sessionMatch, sessionSearch, targetState } from "../src/logic/delegation.ts";
import { pageFromURL } from "../src/logic/workspace.ts";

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
  assert.equal(targetState({ ...t, status: "working" }), "需排队");
  assert.equal(targetState({ ...t, status: "unknown" }), "仅手动");
  assert.equal(targetState({ ...t, deviceOnline: false }), "离线");
  assert.equal(targetState({ ...t, deviceDataStale: true }), "数据滞后");
  assert.equal(targetState({ ...t, tool: "gemini", surface: "Antigravity 桌面端" }), "仅手动");
  assert.equal(targetState({ ...t, tool: "gemini", surface: "Antigravity CLI" }), "可直发");
});

test("only explicitly selected text is added to the instruction", () => {
  assert.equal(quotedInstruction("  复查  ", []), "复查");
  const text = quotedInstruction("复查", [{ role: "assistant", text: "第一行\n第二行", images: ["private"] }]);
  assert.match(text, /引用来源会话的 AI 回复\n> 第一行\n> 第二行/);
  assert.doesNotMatch(text, /private/);
});
