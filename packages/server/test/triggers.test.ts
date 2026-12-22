import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ServerFrame } from "@pios/protocol";
import { makeRepo, startPicode, type PicodeHarness, type SocketClient } from "./picode-helpers.ts";

const DAEMON = fileURLToPath(new URL("../src/picode-daemon.ts", import.meta.url));
const run = promisify(execFile);

let h: PicodeHarness;
let project: string;
let client: SocketClient;
before(async () => {
  h = await startPicode();
  project = makeRepo(h.dir);
  client = await h.connect();
  await client.hello();
});
after(async () => {
  client.close();
  await h.close();
});

async function fire(fields: Record<string, unknown>) {
  const reply = await client.reply(client.send({ type: "trigger", source: "ci", cwd: project, prompt: "hello", ...fields }));
  assert.equal(reply.type, "triggered", JSON.stringify(reply));
  return reply as Extract<ServerFrame, { type: "triggered" }>;
}

test("the first event starts a Full session in a worktree, labelled with its source", async () => {
  client.send({ type: "inbox_subscribe" });
  const first = await fire({ key: "a", title: "Build 7" });
  assert.equal(first.created, true);
  assert.notEqual(first.cwd, project);
  assert.ok(existsSync(first.cwd));
  const row = await client.row(first.sessionId, () => true);
  assert.deepEqual([row.origin, row.source, row.mode], ["hook", "ci", "full"]);
});

test("a later event for the same key follows up, another source or key does not", async () => {
  const first = await fire({ key: "b" });
  const second = await fire({ key: "b", prompt: "more" });
  assert.deepEqual([second.sessionId, second.created], [first.sessionId, false]);
  assert.notEqual((await fire({ key: "c" })).sessionId, first.sessionId);
  assert.notEqual((await fire({ key: "b", source: "other" })).sessionId, first.sessionId);
});

test("two events at once for a new key share one session", async () => {
  const [one, two] = await Promise.all([fire({ key: "race" }), fire({ key: "race" })]);
  assert.equal(one.sessionId, two.sessionId);
  assert.deepEqual([one.created, two.created], [true, false]);
});

test("an archived session comes back with its next event", async () => {
  const { sessionId } = await fire({ key: "archived" });
  await client.reply(client.send({ type: "session_resolve", sessionId }));
  assert.equal(h.server.metadata!.get(sessionId)!.archived, true);
  await fire({ key: "archived" });
  assert.equal(h.server.metadata!.get(sessionId)!.archived, false);
});

test("a session whose worktree was removed is replaced", async () => {
  const first = await fire({ key: "gone" });
  rmSync(first.cwd, { recursive: true, force: true });
  const next = await fire({ key: "gone" });
  assert.equal(next.created, true);
  assert.notEqual(next.sessionId, first.sessionId);
});

test("a folder that cannot make a worktree is an error, and leaves no session", async () => {
  const reply = await client.reply(
    client.send({ type: "trigger", source: "ci", key: "bad", cwd: h.dir, prompt: "hello" }),
  );
  assert.equal(reply.type === "error" && reply.code, "bad_request");
  assert.equal(h.server.metadata!.findByKey("ci", "bad"), undefined);
});

test("the command delivers an event once, even across a daemon restart", async () => {
  const env = { ...process.env, PICODE_HOME: h.dir, PICODE_SOCKET: h.socketPath };
  const trigger = async () => {
    const args = [DAEMON, "trigger", "--source", "cli", "--key", "k", "--event", "e1", "--cwd", project, "hello"];
    return JSON.parse((await run(process.execPath, args, { env })).stdout);
  };
  const first = await trigger();
  assert.deepEqual([first.created, first.duplicate], [true, false]);
  client.close();
  await h.restart();
  const again = await trigger();
  assert.deepEqual([again.sessionId, again.created, again.duplicate], [first.sessionId, false, true]);
});

test("the command fails loudly without a daemon", async () => {
  const env = { ...process.env, PICODE_HOME: h.dir, PICODE_SOCKET: `${h.dir}/none.sock` };
  const args = [DAEMON, "trigger", "--source", "cli", "--key", "k", "hello"];
  await assert.rejects(run(process.execPath, args, { env }), (e: { code: number; stderr: string }) => {
    assert.equal(e.code, 1);
    assert.match(e.stderr, /no daemon on/);
    return true;
  });
});
