import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionSummary } from "@pios/protocol";
import { emptyListText, needsBadge, needsYou, sessionState } from "../src/session-status.ts";

const session = (status: SessionSummary["status"], awaitingInput: boolean) =>
  ({ sessionId: "s", cwd: "/x", status, awaitingInput, trusted: true, leafId: null, lastSeq: 0, updatedAt: 1 }) as SessionSummary;

test("a session stopped on a question needs you", () => {
  assert.equal(needsYou(session("running", true)), true);
  assert.equal(needsYou(session("idle", true)), true);
});

test("a session that isn't waiting on anyone doesn't", () => {
  assert.equal(needsYou(session("running", false)), false);
  assert.equal(needsYou(session("idle", false)), false);
});

test("a sleeping session holds no open question", () => {
  assert.equal(needsYou(session("cold", true)), false);
});

test("only states that want the user get a badge", () => {
  for (const tone of ["waiting", "complete", "crashed", "untrusted"]) {
    assert.equal(needsBadge({ tone, label: tone }), true, tone);
  }
  for (const tone of ["idle", "cold", "running"]) {
    assert.equal(needsBadge({ tone, label: tone }), false, tone);
  }
});

test("a resting session is not badged, and an unread finished one is", () => {
  const idle = session("idle", false);
  assert.equal(needsBadge(sessionState(idle)), false);
  assert.equal(needsBadge(sessionState(idle, { unseen: true })), true);
  assert.equal(needsBadge(sessionState(session("cold", false))), false);
});

test("an empty list only waits while connecting", () => {
  assert.equal(emptyListText("connected", ""), "No sessions yet.");
  assert.equal(emptyListText("connected", "zzzz"), "No matches.");
  for (const transport of ["idle", "connecting", "waiting"] as const) {
    assert.equal(emptyListText(transport, ""), null, transport);
  }
  for (const transport of ["offline", "blocked"] as const) {
    assert.equal(emptyListText(transport, ""), "Not connected.", transport);
  }
});
