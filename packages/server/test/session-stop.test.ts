import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messageText, parseJobResult, parseSessionResult, type ServerFrame } from "@pios/protocol";
import { SubSessionHost } from "../src/sub-sessions.ts";
import { HARNESS_PATH, hello, nextSessionId, startHarness, until, type Harness, type TestClient } from "./helpers.ts";

let harness: Harness;
let client: TestClient;
let pilotId: string;
let garden: string;

before(async () => {
  harness = await startHarness(undefined, { harnessPath: HARNESS_PATH });
  pilotId = harness.server.pilot!.id;
  client = await hello(harness);
  garden = nextSessionId();
  await client.waitForCommand(client.send({ type: "project_create", projectId: garden, name: "Garden" }));
});
after(async () => {
  client.close();
  await harness.close();
});

async function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${harness.baseUrl}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${harness.server.jobs.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const stop = (sessionId: string, target: string) => post("/agent/sessions/stop", { sessionId, target });
const live = (id: string) => harness.server.registry.get(id);
const row = (id: string) =>
  client.received.findLast((f): f is Extract<ServerFrame, { type: "sub_sessions" }> => f.type === "sub_sessions")?.sessions.find((s) => s.sessionId === id);

async function start(parent: string, name: string, prompt: string): Promise<string> {
  const { status, body } = await post("/agent/sessions/start", { sessionId: parent, name, prompt });
  assert.equal(status, 200);
  await until(() => live(body.session.sessionId)?.info.status === "running");
  return body.session.sessionId;
}

async function job(sessionId: string): Promise<string> {
  const { status, body } = await post("/jobs/start", { sessionId, command: "sleep 60" });
  assert.equal(status, 200);
  return body.job.id;
}

async function heard(sessionId: string): Promise<string[]> {
  const entries = (await live(sessionId)?.getEntries())?.entries ?? [];
  return entries.flatMap(({ message }) => (message?.role === "user" ? [messageText(message)] : []));
}

/** A task that works, with a job, and a session under it with one too. */
async function family(name: string) {
  const task = await start(garden, name, "TOOL_STORM 200");
  const helper = await start(task, `${name} helper`, "TOOL_STORM 200");
  return { task, helper, jobs: [await job(task), await job(helper)] };
}

async function wentQuiet({ task, helper, jobs }: Awaited<ReturnType<typeof family>>) {
  await until(() => jobs.every((id) => harness.server.jobs.get(id)!.endedAt !== undefined));
  await until(() => [task, helper].every((id) => row(id)?.status === "stopped" && !row(id)!.busy));
  // Long enough for a report to have started a turn.
  await new Promise((resolve) => setTimeout(resolve, 400));
  for (const id of [task, helper]) {
    assert.equal(live(id)!.info.status, "idle", "nothing woke it again");
    assert.ok(!(await heard(id)).some((text) => parseJobResult(text) || parseSessionResult(text)));
  }
}

test("a project's chat stops a task with its jobs and what it started, and none of it wakes the task or the chat", async () => {
  const beds = await family("beds");
  const { status, body } = await stop(garden, "beds");
  assert.equal(status, 200);
  assert.deepEqual(body.stopped, { working: true, jobs: 2, sessions: 1 });
  await wentQuiet(beds);
  assert.ok(!(await heard(garden)).some((text) => parseSessionResult(text)), "the tool's answer said so already");
  assert.equal((await stop(garden, "beds")).status, 409, "there is nothing left to stop");

  // It can be written to again.
  await live(beds.task)!.prompt("carry on");
  await until(async () => row(beds.task)?.outcome === "echo: carry on");
});

test("the user stops one from an app, and its chat hears of it once", async () => {
  const roses = await family("roses");
  const reply = await client.waitForCommand(client.send({ type: "session_stop", sessionId: roses.task }), 10_000);
  assert.equal(reply.type, "ack");
  await wentQuiet(roses);
  const reports = await until(async () => {
    const found = (await heard(garden)).map(parseSessionResult).filter((r) => r?.name === "roses");
    return found.length ? found : undefined;
  });
  assert.deepEqual(reports.map((r) => r!.status), ["stopped"]);

  const again = await client.waitForCommand(client.send({ type: "session_stop", sessionId: roses.task }));
  assert.ok(again.type === "error" && /isn't running/.test(again.message));
  for (const chat of [garden, pilotId]) {
    const refused = await client.waitForCommand(client.send({ type: "session_stop", sessionId: chat }));
    assert.ok(refused.type === "error" && /is a chat/.test(refused.message));
  }
});

test("pilot stops a project's task without a look inside it, and the project's chat hears of it", async () => {
  const pond = await start(garden, "pond", "ASK_QUESTIONS 1");
  await until(() => live(pond)!.pendingDialogs.length);
  assert.equal((await post("/agent/sessions/read", { sessionId: pilotId, target: "pond" })).status, 404);
  assert.equal((await stop(pilotId, "pond")).status, 200);
  await until(async () => (await heard(garden)).map(parseSessionResult).some((r) => r?.name === "pond" && r.status === "stopped"));
  assert.equal(live(pond)!.pendingDialogs.length, 0, "its question goes with it");
});

test("a session that is done but left a job running is listed so, and stopped by its name", async () => {
  const shed = await start(garden, "shed", "SLOW_WORK");
  const left = await job(shed);
  await until(() => row(shed)?.status === "done");
  const { body } = await post("/agent/sessions/list", { sessionId: garden });
  assert.equal(body.sessions.find((s: { name: string }) => s.name === "shed").jobs, 1);
  assert.deepEqual((await stop(garden, "shed")).body.stopped, { working: false, jobs: 1, sessions: 0 });
  await until(() => harness.server.jobs.get(left)!.status === "stopped");
});

test("only a chat may stop sessions, and only those it can see", async () => {
  const fence = await start(garden, "fence", "TOOL_STORM 200");
  assert.equal((await stop(fence, "shed")).status, 403);
  const shop = nextSessionId();
  await client.waitForCommand(client.send({ type: "project_create", projectId: shop, name: "Shop" }));
  await client.waitForCommand(client.send({ type: "prompt", sessionId: shop, messageId: "m1", text: "hello", images: [] }));
  assert.equal((await stop(shop, "fence")).status, 404);
  assert.equal(live(fence)!.info.status, "running");
  assert.equal((await stop(garden, "fence")).status, 200);
});

test("one stopped before its first turn began is over, and its parent hears nothing", () => {
  const answers: string[] = [];
  const host = new SubSessionHost({
    path: join(mkdtempSync(join(tmpdir(), "pios-stop-")), "sub-sessions.json"),
    onAnswer: (record) => answers.push(record.id),
  });
  host.register({ id: "c1", parentId: "p", name: "one", cwd: "/" });
  assert.equal(host.cancel("c1"), true);
  assert.equal(host.get("c1")!.status, "stopped");
  assert.equal(host.cancel("c1"), false);
  assert.deepEqual([answers, host.undelivered()], [[], []]);
});
