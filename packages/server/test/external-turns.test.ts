import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionIndex } from "@pios/pi-host";
import { ExternalTurnNotifier } from "../src/external-turns.ts";
import type { Notification } from "../src/notifier.ts";

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify({ timestamp: new Date().toISOString(), parentId: null, ...record })}\n`;
}

const user = (id: string, text: string) =>
  line({ type: "message", id, message: { role: "user", content: [{ type: "text", text }] } });
const answer = (id: string, text: string, stopReason = "stop", errorMessage?: string) =>
  line({
    type: "message",
    id,
    message: { role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason, errorMessage },
  });

const FAILURE_QUIET_MS = 40;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for the thing itself: a fixed sleep is too short on a busy machine. */
async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(5);
  }
}

function setup(live = new Set<string>()) {
  const dir = mkdtempSync(join(tmpdir(), "pios-external-"));
  const project = join(dir, "--work--");
  mkdirSync(project, { recursive: true });
  const file = join(project, "tui.jsonl");
  writeFileSync(file, line({ type: "session", version: 3, id: "tui", cwd: "/work/tui" }));
  const sent: Notification[] = [];
  const sentAt: number[] = [];
  let checks = 0;
  const notifier = new ExternalTurnNotifier({
    index: new SessionIndex({ sessionDir: dir }),
    // Asked once per look at a file, which is how a test knows one happened.
    isLive: (id) => {
      checks += 1;
      return live.has(id);
    },
    watchers: () => new Set(["watching-device"]),
    send: (notification) => {
      sent.push(notification);
      sentAt.push(Date.now());
    },
    quietMs: 5,
    failureQuietMs: FAILURE_QUIET_MS,
  });
  /** Reports the file as written and waits until it has been looked at. */
  const look = async (times = 1) => {
    const before = checks;
    for (let i = 0; i < times; i++) notifier.changed([file]);
    await until(() => checks > before);
    // The rest of the look, for the tests that expect nothing to come of it.
    await sleep(30);
  };
  return { file, sent, sentAt, notifier, look, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a turn that ended in the TUI is pushed once, with what the agent said", async () => {
  const { file, sent, notifier, look, close } = setup();
  try {
    appendFileSync(file, user("u1", "rename the module"));
    appendFileSync(file, answer("a1", "", "toolUse"));
    await look();
    assert.equal(sent.length, 0, "a tool call is a turn still in progress");

    appendFileSync(file, answer("a2", "Renamed it to `core`."));
    await look(2);
    await until(() => sent.length > 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.sessionId, "tui");
    assert.equal(sent[0]!.message.body, "Renamed it to core.");
    assert.equal(sent[0]!.message.title, "rename the module");
    assert.deepEqual([...sent[0]!.skipDeviceIds], ["watching-device"]);

    await look();
    assert.equal(sent.length, 1, "the same answer is not announced twice");
  } finally {
    notifier.stop();
    close();
  }
});

test("a session this daemon runs is left to its own notifier", async () => {
  const { file, sent, notifier, look, close } = setup(new Set(["tui"]));
  try {
    appendFileSync(file, user("u1", "hi"));
    appendFileSync(file, answer("a1", "hello"));
    await look();
    assert.equal(sent.length, 0);
  } finally {
    notifier.stop();
    close();
  }
});

test("a failure waits out pi's retry before it is reported", async () => {
  const { file, sent, sentAt, notifier, close } = setup();
  try {
    appendFileSync(file, user("u1", "hi"));
    appendFileSync(file, answer("a1", "", "error", "429 rate limited"));
    notifier.changed([file]);
    await until(() => sent.length > 0);
    assert.equal(sent.length, 1);
    const waited = sentAt[0]! - statSync(file).mtimeMs;
    assert.ok(waited >= FAILURE_QUIET_MS, `pi may still retry it, but it was reported after ${waited}ms`);
    assert.match(sent[0]!.message.body, /^Failed: /);
  } finally {
    notifier.stop();
    close();
  }
});
