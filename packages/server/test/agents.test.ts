import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import type { ServerFrame } from "@pios/protocol";
import { makeRepo, sleep, startPicode, type PicodeHarness, type SocketClient } from "./picode-helpers.ts";

type Report = Extract<ServerFrame, { type: "agent_report" }>;

let h: PicodeHarness;
let project: string;
let client: SocketClient;
let parentId: string;
before(async () => {
  h = await startPicode();
  project = makeRepo(h.dir);
  client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  parentId = await startSession();
});
after(async () => {
  client.close();
  await h.close();
});

async function startSession(): Promise<string> {
  const sessionId = crypto.randomUUID();
  const frame = { type: "session_create", sessionId, cwd: project, mode: "full", prompt: "hello", worktree: false };
  assert.equal((await client.reply(client.send(frame))).type, "session_created");
  return sessionId;
}

const ask = (fields: Record<string, unknown>) => client.reply(client.send({ type: "agent", parentId, ...fields }), 10_000);

async function report(fields: Record<string, unknown>): Promise<Report> {
  const reply = await ask(fields);
  assert.equal(reply.type, "agent_report", JSON.stringify(reply));
  return reply as Report;
}

async function refusal(fields: Record<string, unknown>): Promise<string> {
  const reply = await ask(fields);
  assert.equal(reply.type, "error", JSON.stringify(reply));
  return (reply as Extract<ServerFrame, { type: "error" }>).message;
}

const spawn = async (prompt: string, fields = {}) => (await report({ action: "spawn", prompt, ...fields })).agents[0]!;

test("a child runs in Plain mode in its parent's folder, and its answer comes back", async () => {
  const child = await spawn("find it");
  assert.equal(child.state, "running");
  const done = await report({ action: "result", sessionId: child.sessionId, wait: true });
  assert.equal(done.agents[0]!.state, "done");
  assert.equal(done.text, "echo: find it");
  const row = await client.row(child.sessionId, (r) => r.state === "idle");
  assert.deepEqual([row.parentId, row.origin, row.mode, row.cwd], [parentId, "subagent", "plain", project]);
});

test("a long answer comes in parts", async () => {
  const child = await spawn("x".repeat(3000));
  const first = await report({ action: "result", sessionId: child.sessionId, wait: true });
  assert.deepEqual([first.text!.length, first.total], [2000, 3006]);
  const rest = await report({ action: "result", sessionId: child.sessionId, offset: 2000 });
  assert.equal(rest.text!.length, 1006);
});

test("send continues the same conversation, also after the child fell asleep", async () => {
  const { sessionId } = await spawn("first");
  await report({ action: "result", sessionId, wait: true });
  await (h.server.registry.get(sessionId) as unknown as { sleep(): Promise<void> }).sleep();
  await report({ action: "send", sessionId, prompt: "second" });
  const answer = await report({ action: "result", sessionId, wait: true });
  assert.equal(answer.text, "echo: second");
});

test("a child waiting on the user says so, and needs them in the inbox", async () => {
  const { sessionId } = await spawn("ASK_DIALOG");
  await client.row(sessionId, (r) => r.state === "needs_you");
  assert.equal((await report({ action: "status", sessionId })).agents[0]!.state, "needs_user");
  const waiting = report({ action: "result", sessionId, wait: true });
  const request = h.server.registry.get(sessionId)!.pendingDialogs[0]!;
  client.send({ type: "extension_ui_response", sessionId, requestId: request.id, confirmed: true });
  assert.match((await waiting).text!, /^dialog:/);
});

test("a failed child is its parent's to deal with, not the user's", async () => {
  const { sessionId } = await spawn("RATE_LIMIT");
  const failed = await report({ action: "result", sessionId, wait: true });
  assert.equal(failed.agents[0]!.state, "failed");
  assert.ok(failed.text);
  assert.equal((await client.row(sessionId, (r) => r.state !== "running")).needsReason, undefined);
});

test("stop ends a working child", async () => {
  const { sessionId } = await spawn("TOOL_STORM 50");
  await sleep(200);
  const stopped = await report({ action: "stop", sessionId });
  assert.notEqual(stopped.agents[0]!.state, "running");
});

test("a waiting parent hears of a child that dies", async () => {
  const { sessionId } = await spawn("CRASH_MIDSTREAM");
  const answer = await report({ action: "result", sessionId, wait: true });
  assert.notEqual(answer.agents[0]!.state, "running");
});

test("a child's settle sends no push", async () => {
  const before = h.pushes.length;
  const { sessionId } = await spawn("quiet");
  await report({ action: "result", sessionId, wait: true });
  await sleep(100);
  assert.equal(h.pushes.length, before);
});

test("a session reaches only its own children, and children have none", async () => {
  const { sessionId } = await spawn("mine");
  const stranger = await startSession();
  assert.match(await refusal({ parentId: stranger, action: "result", sessionId }), /no agent/);
  assert.match(await refusal({ parentId: sessionId, action: "spawn", prompt: "deeper" }), /cannot start agents/);
  assert.match(await refusal({ action: "spawn" }), /needs a prompt/);
  assert.deepEqual((await report({ parentId: stranger, action: "status" })).agents, []);
});

test("archiving a parent archives its children", async () => {
  parentId = await startSession();
  const { sessionId } = await spawn("tidy");
  await report({ action: "result", sessionId, wait: true });
  await client.reply(client.send({ type: "session_archive", sessionId: parentId }));
  await client.waitFor((f) => f.type === "inbox_remove" && f.sessionId === sessionId);
  assert.equal(h.server.metadata!.get(sessionId)!.archived, true);
});
