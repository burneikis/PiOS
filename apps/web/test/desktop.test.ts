import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionSummary } from "@pios/protocol";
import { desktopAlerts, machineLabel, readMachines } from "../src/desktop.ts";

function session(id: string, status: SessionSummary["status"], awaitingInput = false): SessionSummary {
  return {
    sessionId: id,
    name: `Session ${id}`,
    cwd: "/home/alex/code/pios",
    status,
    awaitingInput,
    trusted: true,
    leafId: null,
    lastSeq: 0,
    updatedAt: 1,
  } as SessionSummary;
}

const away = { activeId: null, focused: false };

test("a turn that ends is announced once", () => {
  const before = new Map([["a", { status: "running" as const, awaitingInput: false }]]);
  assert.deepEqual(desktopAlerts(before, [session("a", "idle")], away), [
    { sessionId: "a", title: "Session a", body: "finished" },
  ]);
  const after = new Map([["a", { status: "idle" as const, awaitingInput: false }]]);
  assert.deepEqual(desktopAlerts(after, [session("a", "idle")], away), []);
});

test("a session seen for the first time says nothing", () => {
  assert.deepEqual(desktopAlerts(new Map(), [session("a", "idle"), session("b", "running", true)], away), []);
});

test("a question is announced as a question, not as a finish", () => {
  const running = new Map([["a", { status: "running" as const, awaitingInput: false }]]);
  assert.deepEqual(desktopAlerts(running, [session("a", "running", true)], away), [
    { sessionId: "a", title: "Session a", body: "is asking you" },
  ]);
  assert.deepEqual(desktopAlerts(running, [session("a", "idle", true)], away), [
    { sessionId: "a", title: "Session a", body: "is asking you" },
  ]);
});

test("a crash is announced", () => {
  const before = new Map([["a", { status: "running" as const, awaitingInput: false }]]);
  assert.deepEqual(desktopAlerts(before, [session("a", "crashed")], away), [
    { sessionId: "a", title: "Session a", body: "stopped with an error" },
  ]);
});

test("the session being watched in a focused window is never announced", () => {
  const before = new Map([["a", { status: "running" as const, awaitingInput: false }]]);
  assert.deepEqual(desktopAlerts(before, [session("a", "idle")], { activeId: "a", focused: true }), []);
  // Open but the window is behind another one: the user is not watching.
  assert.equal(desktopAlerts(before, [session("a", "idle")], { activeId: "a", focused: false }).length, 1);
});

test("the desktop app's machines are read, not trusted", () => {
  assert.deepEqual(readMachines(null), []);
  assert.deepEqual(
    readMachines([
      { url: "http://127.0.0.1:4111/", name: "This Mac", local: true, current: true, up: true },
      { url: "https://relay.example.dev/", name: "relay.example.dev", up: false },
      { name: "no address" },
    ]),
    [
      { url: "http://127.0.0.1:4111/", name: "This Mac", local: true, current: true, up: true },
      { url: "https://relay.example.dev/", name: "relay.example.dev", local: false, current: false, up: false },
    ],
  );
});

test("a machine that doesn't answer is marked off", () => {
  const remote = { url: "https://relay.example.dev/", name: "relay.example.dev", local: false, current: false, up: false };
  assert.equal(machineLabel(remote), "relay.example.dev (off)");
  assert.equal(machineLabel({ ...remote, up: true }), "relay.example.dev");
});
