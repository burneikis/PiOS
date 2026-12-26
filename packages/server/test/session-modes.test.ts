import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonSettings, SessionMode } from "@pios/protocol";
import { BARE_FLAGS, modeArgs, SessionModes } from "../src/session-modes.ts";
import { DaemonSettingsStore } from "../src/daemon-settings.ts";
import { startHarness, hello, nextSessionId, type Harness } from "./helpers.ts";

const HARNESS = "/opt/pios/packages/harness/index.ts";

test("full adds the harness, plain adds nothing, bare strips pi down to the model", () => {
  assert.deepEqual(modeArgs("full", HARNESS), ["-e", HARNESS]);
  assert.deepEqual(modeArgs("full", null), []);
  assert.deepEqual(modeArgs("plain", HARNESS), []);
  assert.deepEqual(modeArgs("bare", HARNESS), BARE_FLAGS);
  for (const flag of ["--no-extensions", "--no-context-files", "--no-skills", "--no-tools"]) {
    assert.ok(BARE_FLAGS.includes(flag), flag);
  }
});

test("a session's mode is remembered on disk, and the first answer wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-modes-"));
  try {
    const path = join(dir, "session-modes.json");
    const modes = new SessionModes(path);
    assert.equal(modes.get("a"), "full");
    modes.remember("a", "bare");
    modes.remember("a", "plain");
    modes.remember("b", "full");
    const reread = new SessionModes(path);
    assert.equal(reread.get("a"), "bare");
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
  const full = await argvOf(nextSessionId(), "full", project("mode-full"));
  assert.match(full, new RegExp(`-e ${HARNESS}`));

  const plain = await argvOf(nextSessionId(), "plain", project("mode-plain"));
  assert.doesNotMatch(plain, /-e \//);
  assert.doesNotMatch(plain, /--no-context-files/);

  const bare = await argvOf(nextSessionId(), "bare", project("mode-bare"));
  assert.match(bare, /--no-extensions/);
  assert.match(bare, /--no-context-files/);
  assert.doesNotMatch(bare, /-e \//);
});

async function settings(method = "GET", body?: unknown): Promise<Response> {
  return await fetch(`${harness.baseUrl}/settings`, {
    method,
    headers: { authorization: `Bearer ${harness.deviceToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("the machine's default mode is Normal, and every device reads the same one", async () => {
  const statusLine = ["cost", "context", "session", "session_reset", "weekly", "weekly_reset"];
  const first = await settings();
  assert.deepEqual(await first.json(), { settings: { defaultMode: "plain", statusLine, trustNewSessions: false } });

  const set = await settings("PUT", { defaultMode: "bare" });
  assert.deepEqual(await set.json(), { settings: { defaultMode: "bare", statusLine, trustNewSessions: false } });
  assert.deepEqual(await (await settings()).json(), { settings: { defaultMode: "bare", statusLine, trustNewSessions: false } });

  const line = await settings("PUT", { statusLine: ["weekly", "cost"] });
  assert.deepEqual(await line.json(), { settings: { defaultMode: "bare", statusLine: ["cost", "weekly"], trustNewSessions: false } });
  assert.equal((await settings("PUT", { statusLine: "cost" })).status, 400);
  await settings("PUT", { statusLine });

  assert.equal((await settings("PUT", { defaultMode: "sideways" })).status, 400);
  assert.equal((await settings("PUT", "bare")).status, 400);
  assert.equal(
    (await fetch(`${harness.baseUrl}/settings`)).status,
    401,
    "settings need a paired device",
  );
  await settings("PUT", { defaultMode: "plain" });
});

test("trusting new sessions is off until a device turns it on, for every device", async () => {
  const read = async (response?: Response) => ((await (response ?? (await settings())).json()) as { settings: DaemonSettings }).settings;
  assert.equal((await read()).trustNewSessions, false);
  assert.equal((await read(await settings("PUT", { trustNewSessions: true }))).trustNewSessions, true);
  try {
    const saved = await read();
    assert.equal(saved.trustNewSessions, true);
    assert.equal(saved.defaultMode, "plain", "one field changes alone");
    assert.equal((await settings("PUT", { trustNewSessions: "yes" })).status, 400);
  } finally {
    await settings("PUT", { trustNewSessions: false });
  }
});

test("a new session that names no mode starts in the machine's default", async () => {
  const normal = await argvOf(nextSessionId(), undefined, project("mode-default-plain"));
  assert.doesNotMatch(normal, /-e \//);
  assert.doesNotMatch(normal, /--no-context-files/);

  await settings("PUT", { defaultMode: "full" });
  try {
    const full = await argvOf(nextSessionId(), undefined, project("mode-default-full"));
    assert.match(full, new RegExp(`-e ${HARNESS}`));
  } finally {
    await settings("PUT", { defaultMode: "plain" });
  }
});

test("the default and the status line survive a restart of the daemon", () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-settings-"));
  try {
    const path = join(dir, "settings.json");
    assert.equal(new DaemonSettingsStore(path).get().defaultMode, "plain");
    new DaemonSettingsStore(path).update({ defaultMode: "full" });
    assert.equal(new DaemonSettingsStore(path).get().defaultMode, "full");
    assert.deepEqual(new DaemonSettingsStore(path).get().statusLine, ["cost", "context", "session", "session_reset", "weekly", "weekly_reset"]);
    new DaemonSettingsStore(path).update({ statusLine: ["weekly", "cost", "nope"] });
    assert.deepEqual(new DaemonSettingsStore(path).get().statusLine, ["cost", "weekly"]);
    assert.equal(new DaemonSettingsStore(path).get().defaultMode, "full", "one field changes alone");
    assert.equal(new DaemonSettingsStore(path).update({ statusLine: "cost" }), null);
    assert.equal(new DaemonSettingsStore(path).get().trustNewSessions, false);
    new DaemonSettingsStore(path).update({ trustNewSessions: true });
    assert.equal(new DaemonSettingsStore(path).get().trustNewSessions, true);
    assert.equal(new DaemonSettingsStore(path).get().defaultMode, "full");
    writeFileSync(path, JSON.stringify({ v: 1, defaultMode: "bare" }));
    assert.equal(new DaemonSettingsStore(path).get().trustNewSessions, false, "a file saved before the setting reads untrusted");
    writeFileSync(path, "{not json");
    assert.equal(new DaemonSettingsStore(path).get().defaultMode, "plain");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session woken later starts in the mode it was created in", async () => {
  const id = nextSessionId();
  await argvOf(id, "bare", project("mode-wake"));
  await harness.server.registry.dispose(id);
  assert.equal(harness.server.registry.get(id), undefined);
  // No create this time: the session is on disk, and only the daemon knows its mode.
  const woken = await argvOf(id);
  assert.match(woken, /--no-context-files/);
  assert.doesNotMatch(woken, /-e \//);
});
