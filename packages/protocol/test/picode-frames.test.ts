import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ClientFrameSchema, ServerFrameSchema } from "../src/index.ts";

// The same file is replayed by crates/picode-protocol, so both sides agree
// on every picode frame.
const lines = readFileSync(new URL("./fixtures/picode-frames.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { dir: "client" | "server"; frame: unknown });

test("every picode fixture frame parses", () => {
  for (const { dir, frame } of lines) {
    const schema = dir === "client" ? ClientFrameSchema : ServerFrameSchema;
    const parsed = schema.safeParse(frame);
    assert.ok(parsed.success, `${dir} ${(frame as { type: string }).type}: ${parsed.error?.message}`);
  }
});

test("a session_create with an unknown mode is refused", () => {
  const bad = { v: 2, type: "session_create", commandId: "x", sessionId: "abcdefgh1", cwd: "/", mode: "custom", prompt: "" };
  assert.equal(ClientFrameSchema.safeParse(bad).success, false);
});

test("lastLine is capped at 120 characters", () => {
  const row = { id: "a", title: "t", cwd: "/", mode: "plain", origin: "tui", state: "idle", archived: false, unread: false, lastLine: "x".repeat(121), updatedAt: 0 };
  assert.equal(ServerFrameSchema.safeParse({ v: 2, type: "inbox_upsert", row }).success, false);
});
