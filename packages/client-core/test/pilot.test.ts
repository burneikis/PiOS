import { test } from "node:test";
import assert from "node:assert/strict";
import { ServerFrameSchema, WIRE_VERSION, type ServerFrame } from "@pios/protocol";
import { PilotStore } from "../src/pilot.ts";
import { MemoryStorage } from "../src/storage.ts";

const frame = (body: Record<string, unknown>): ServerFrame => ServerFrameSchema.parse({ v: WIRE_VERSION, ...body });
const model = { provider: "anthropic", modelId: "opus", name: "Opus", scoped: true };
const summary = { sessionId: "p", cwd: "/home/me", status: "running", trusted: false, updatedAt: 7, model };
const welcome = frame({ type: "welcome", serverVersion: "0", piVersion: "0", sessions: [] });
const listed = frame({ type: "sessions", sessions: [] });

test("pilot is known from its frame, and before the socket is up on the next launch", () => {
  const storage = new MemoryStorage();
  const store = new PilotStore(storage);
  assert.equal(store.get(), null);
  store.onFrame(welcome);
  store.onFrame(frame({ type: "pilot", sessionId: "p", cwd: "/home/me", summary }));
  assert.equal(store.get()!.session.status, "running");
  assert.equal(store.get()!.session.trusted, true, "trust is not asked about a chat that loads no project");

  const relaunched = new PilotStore(storage);
  assert.equal(relaunched.get()!.sessionId, "p");
  assert.equal(relaunched.get()!.session.status, "cold");
  assert.equal(relaunched.get()!.session.model?.modelId, "opus", "the composer names its model from the start");
});

test("its state follows the open chat's, and nobody else's", () => {
  const store = new PilotStore(new MemoryStorage());
  store.onFrame(frame({ type: "pilot", sessionId: "p", cwd: "/home/me" }));
  store.onFrame(frame({ type: "session_state", sessionId: "other", summary: { ...summary, sessionId: "other" } }));
  assert.equal(store.get()!.session.status, "cold");
  store.onFrame(frame({ type: "session_state", sessionId: "p", summary }));
  assert.equal(store.get()!.session.status, "running");
});

test("a daemon that says nothing of pilot has none, but a reconnect alone hides nothing", () => {
  const store = new PilotStore(new MemoryStorage());
  store.onFrame(frame({ type: "pilot", sessionId: "p", cwd: "/home/me" }));
  store.onFrame(welcome);
  assert.ok(store.get(), "not yet: its frame is on the way");
  store.onFrame(frame({ type: "pilot", sessionId: "p", cwd: "/home/me" }));
  store.onFrame(listed);
  assert.ok(store.get());
  store.onFrame(welcome);
  store.onFrame(listed);
  assert.equal(store.get(), null);
});
