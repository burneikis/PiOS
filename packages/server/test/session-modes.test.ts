import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMode } from "@pios/protocol";
import { FRESH_FLAGS, modeArgs, SessionModes } from "../src/session-modes.ts";
import { startHarness, hello, nextSessionId, type Harness } from "./helpers.ts";

const HARNESS = "/opt/pios/packages/harness/index.ts";

test("full adds the harness, plain adds nothing, fresh strips pi down to the model", () => {
  assert.deepEqual(modeArgs("full", HARNESS), ["-e", HARNESS]);
  assert.deepEqual(modeArgs("full", null), []);
  assert.deepEqual(modeArgs("plain", HARNESS), []);
  assert.deepEqual(modeArgs("fresh", HARNESS), FRESH_FLAGS);
  for (const flag of ["--no-extensions", "--no-context-files", "--no-skills", "--no-tools"]) {
    assert.ok(FRESH_FLAGS.includes(flag), flag);
  }
});

test("a session's mode is remembered on disk, and the first answer wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-modes-"));
  try {
    const path = join(dir, "session-modes.json");
    const modes = new SessionModes(path);
    assert.equal(modes.get("a"), "full");
    modes.remember("a", "fresh");
    modes.remember("a", "plain");
    modes.remember("b", "full");
    const reread = new SessionModes(path);
    assert.equal(reread.get("a"), "fresh");
    assert.equal(reread.get("b"), "full");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that doesn't read leaves every session full", () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-modes-"));
  try {
    const path = join(dir, "session-modes.json");
    writeFileSync(path, "{not json");
    assert.equal(new SessionModes(path).get("a"), "full");
    writeFileSync(path, JSON.stringify({ v: 1, modes: { a: "sideways" } }));
    assert.equal(new SessionModes(path).get("a"), "full");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let harness: Harness;
before(async () => {
  harness = await startHarness(undefined, { harnessPath: HARNESS });
});
after(async () => {
  await harness.close();
});

/** Starts a session with its first prompt and returns the argv its pi was given. */
async function argvOf(sessionId: string, mode?: SessionMode, cwd?: string): Promise<string> {
  const client = await hello(harness);
  await client.waitForCommand(client.send({ type: "subscribe", sessionId }));
  const prompted = client.send({
    type: "prompt",
    sessionId,
    create: cwd ? { cwd, trustProject: false, mode } : undefined,
    messageId: `${sessionId}-${Date.now()}`,
    text: "SHOW_ARGS",
    images: [],
  });
  await client.waitForCommand(prompted);
  const reply = await client.waitFor(
    (f) =>
      f.type === "agent_event" &&
      f.sessionId === sessionId &&
      f.event.type === "message_end" &&
      JSON.stringify(f.event).includes("argv:"),
  );
  client.close();
  return JSON.stringify(reply);
}

function project(name: string): string {
  const cwd = join(harness.dir, name);
  mkdirSync(cwd, { recursive: true });
  return cwd;
}

test("a new session takes the mode its first prompt asks for", async () => {
  const full = await argvOf(nextSessionId(), undefined, project("mode-full"));
  assert.match(full, new RegExp(`-e ${HARNESS}`));

  const plain = await argvOf(nextSessionId(), "plain", project("mode-plain"));
  assert.doesNotMatch(plain, /-e \//);
  assert.doesNotMatch(plain, /--no-context-files/);

  const fresh = await argvOf(nextSessionId(), "fresh", project("mode-fresh"));
  assert.match(fresh, /--no-extensions/);
  assert.match(fresh, /--no-context-files/);
  assert.doesNotMatch(fresh, /-e \//);
});

test("a session woken later starts in the mode it was created in", async () => {
  const id = nextSessionId();
  await argvOf(id, "fresh", project("mode-wake"));
  await harness.server.registry.dispose(id);
  assert.equal(harness.server.registry.get(id), undefined);
  // No create this time: the session is on disk, and only the daemon knows its mode.
  const woken = await argvOf(id);
  assert.match(woken, /--no-context-files/);
  assert.doesNotMatch(woken, /-e \//);
});
