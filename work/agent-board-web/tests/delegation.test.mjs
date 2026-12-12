import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalOf, messageOf, qualifiedId } from "../src/logic/delegation.ts";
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
