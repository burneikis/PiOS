import { test } from "node:test";
import assert from "node:assert/strict";
import piosHarness, { describeSession, registerSessionTools, sessionsClient, type SubSessionView } from "../index.ts";

type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: unknown }> };

function toolNames(env: Record<string, string>): string[] {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  const names: string[] = [];
  try {
    piosHarness({ registerTool: (tool: Tool) => names.push(tool.name), on: () => {} } as never);
  } finally {
    for (const key of Object.keys(env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  return names;
}

test("a session pios started gets the session tools, and a sub-session does not", () => {
  const daemon = { PIOS_JOBS_URL: "http://127.0.0.1:1", PIOS_JOBS_TOKEN: "t" };
  assert.ok(toolNames(daemon).includes("session_start"));
  const child = toolNames({ ...daemon, PIOS_SUB_SESSION: "1" });
  assert.ok(!child.includes("session_start") && !child.includes("session_read"));
  assert.ok(child.includes("bash_background"), "it keeps its other tools");
  assert.equal(sessionsClient({}), null);
});

const view: SubSessionView = { handle: "s1", sessionId: "c1-full-id", name: "ios port", cwd: "/p", status: "running", activity: "edit GitTabs.swift", startedAt: Date.now() - 3_000 };

test("the tools call the daemon as their own session", async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    const body = String(url).endsWith("/read")
      ? { session: { id: "c1abcdef", handle: "s1", name: "ios port", cwd: "/p" }, text: "User: go" }
      : { session: view };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const client = sessionsClient({ PIOS_JOBS_URL: "http://127.0.0.1:4310", PIOS_JOBS_TOKEN: "tok" }, fetcher)!;
  const tools = new Map<string, Tool>();
  registerSessionTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never, client);
  const ctx = { sessionManager: { getSessionId: () => "p1" } };

  const started = await tools.get("session_start")!.execute("t1", { prompt: "port it", name: "ios port" }, undefined, undefined, ctx);
  assert.match(started.content[0]!.text, /^Started session s1 \("ios port"\)/);
  assert.ok(!started.content[0]!.text.includes("c1-full-id"), "the model sees the handle only");
  assert.deepEqual(started.details, { sessionId: "c1-full-id", handle: "s1", name: "ios port" });
  assert.equal(calls[0]!.url, "http://127.0.0.1:4310/agent/sessions/start");
  assert.equal(calls[0]!.body.sessionId, "p1");

  await tools.get("session_result")!.execute("t2", { id: "s1", wait_seconds: 30 }, undefined, undefined, ctx);
  assert.deepEqual(calls[1]!.body, { sessionId: "p1", id: "s1", waitSeconds: 30 });

  const read = await tools.get("session_read")!.execute("t3", { session: "ios port" }, undefined, undefined, ctx);
  assert.match(read.content[0]!.text, /^Session s1 \("ios port"\) in \/p:\n\nUser: go$/);
});

test("a sub-session reads as what it is doing, or as its answer", () => {
  assert.match(describeSession(view), /is working: edit GitTabs\.swift, \d+s so far/);
  assert.match(describeSession({ ...view, waitingOnUser: true }), /waiting on a question to the user/);
  assert.equal(describeSession({ ...view, status: "done", answer: "Ported." }), 'Session s1 ("ios port") ended: done. Its last answer:\nPorted.');
});
