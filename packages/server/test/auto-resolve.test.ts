import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerFrame } from "@pios/protocol";
import { autoResolves } from "../src/auto-resolve.ts";
import { makeRepo, sleep, startPicode, type PicodeHarness, type SocketClient } from "./picode-helpers.ts";

let h: PicodeHarness;
let project: string;
let client: SocketClient;
before(async () => {
  h = await startPicode();
  project = makeRepo(h.dir);
  client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
});
after(async () => {
  client.close();
  await h.close();
});

const configure = (text: string) => writeFileSync(join(h.dir, "home", "config.toml"), text);

async function trigger(source: string, prompt = "hello"): Promise<string> {
  const frame = { type: "trigger", source, key: crypto.randomUUID(), cwd: project, prompt };
  const reply = await client.reply(client.send(frame));
  assert.equal(reply.type, "triggered", JSON.stringify(reply));
  return (reply as Extract<ServerFrame, { type: "triggered" }>).sessionId;
}

/** The row a session's run leaves behind, once it ended or stopped to ask. */
async function settled(id: string) {
  const deadline = Date.now() + 8000;
  const isOver = () => h.server.metadata!.get(id)?.lastSettledAt || h.server.registry.get(id)?.pendingDialogs.length;
  while (!isOver()) {
    assert.ok(Date.now() < deadline, "the run never ended");
    await sleep(20);
  }
  return (await h.server.inbox!.refresh(id))!;
}

const pushesFor = (id: string) => h.pushes.filter((push) => push.tag === `session:${id}`).map((push) => push.body);

test("rules name agents, triggers, or one trigger source", () => {
  const dir = mkdtempSync(join(tmpdir(), "picode-rules-"));
  const path = join(dir, "config.toml");
  const [agent, ci, review, mine] = [
    { origin: "subagent", source: null },
    { origin: "hook", source: "ci" },
    { origin: "hook", source: "review" },
    { origin: "alex", source: null },
  ] as const;
  const resolved = (text: string) => {
    writeFileSync(path, text);
    return [agent, ci, review, mine].map((session) => autoResolves(path, session));
  };
  assert.equal(autoResolves(path, agent), false, "no file");
  assert.deepEqual(resolved('theme = "nord"'), [false, false, false, false]);
  assert.deepEqual(resolved('auto_resolve = ["agent"]'), [true, false, false, false]);
  assert.deepEqual(resolved('auto_resolve = ["trigger"]'), [false, true, true, false]);
  assert.deepEqual(resolved('auto_resolve = ["trigger:ci", "alex", 3]'), [false, true, false, false]);
  assert.deepEqual(resolved('auto_resolve = "agent"'), [false, false, false, false]);
  assert.deepEqual(resolved("auto_resolve = ["), [false, false, false, false]);
  rmSync(dir, { recursive: true });
});

test("a run that matches ends resolved, read and without a push, from the next run after an edit", async () => {
  const before = await trigger("ci");
  assert.equal((await settled(before)).state, "done_unread");
  assert.equal(pushesFor(before).length, 1);
  configure('auto_resolve = ["trigger:ci"]');
  const id = await trigger("ci");
  const row = await settled(id);
  assert.deepEqual([row.state, row.unread, pushesFor(id)], ["idle", false, []]);
  assert.equal((await settled(await trigger("review"))).state, "done_unread");
});

test("a failure, a question or an unread mark still waits for the user", async () => {
  configure('auto_resolve = ["trigger"]');
  const failed = await trigger("ci", "RATE_LIMIT");
  assert.equal((await settled(failed)).state, "needs_you");
  assert.equal(pushesFor(failed).length, 1);
  assert.match(pushesFor(failed)[0]!, /^Failed: /);
  assert.equal((await settled(await trigger("ci", "ASK_USER which?"))).state, "needs_you");
  // Slow enough to be marked while it runs.
  const kept = await trigger("ci", "TOOL_STORM 1");
  h.server.metadata!.setUnread(kept, true);
  assert.equal(h.server.metadata!.get(kept)!.lastSettledAt, null);
  assert.equal((await settled(kept)).state, "done_unread");
});
