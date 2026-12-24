import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionSummary } from "@pios/protocol";
import { needsYou } from "../src/session-status.ts";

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
