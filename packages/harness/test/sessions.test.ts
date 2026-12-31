import "./clean-env.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { listedSessions, shownTodos } from "@pios/protocol";
import { PILOT_TOOLS, PROJECT_TOOLS } from "../../server/src/pilot.ts";
import { sessionsClient, type SubSessionView } from "../daemon.ts";
import { describeListing, describeProjects, describeSession, describeStop, type SessionListing } from "../describe.ts";
import piosHarness, { registerNotesTool, registerPilotTools, registerSessionTools } from "../index.ts";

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

test("pilot gets its own tools, the ones its pi is told to offer, and no others", () => {
  const names = toolNames({ PIOS_JOBS_URL: "http://127.0.0.1:1", PIOS_JOBS_TOKEN: "t", PIOS_PILOT: "1" });
  assert.deepEqual([...names].sort(), [...PILOT_TOOLS].sort());
});

const listing: SessionListing = {
  sessions: [
    { sessionId: "5f3a2b1c-0000", handle: "s2", name: "git folders", cwd: `${homedir()}/code/pios`, state: "needs_you", detail: "Collapsed? (Yes, No)", at: 0 },
    { sessionId: "aaaaaaaa-0000", name: "api limits", cwd: "/srv/api", state: "unread", detail: "Done.", at: 0 },
  ],
  moreIdle: 0,
  folders: [`${homedir()}/code/pios`, "/srv/api"],
};

test("pilot reads the list as text, and the apps find the rows in the call's details", async () => {
  assert.equal(
    describeListing(listing, 5 * 60_000),
    [
      "Waiting on the user:",
      '- "git folders" [s2, 5f3a2b1c] in ~/code/pios, 5 min ago; asks: Collapsed? (Yes, No)',
      "Finished, not read by the user yet:",
      '- "api limits" [aaaaaaaa] in /srv/api, 5 min ago; last said: Done.',
      "Folders you can start a session in: ~/code/pios, /srv/api",
    ].join("\n"),
  );
  const calls: Record<string, unknown>[] = [];
  const client = {
    call: async (path: string, body: Record<string, unknown>) => {
      calls.push({ path, ...body });
      return path === "list" ? listing : path === "start" ? { session: view } : { session: { id: "c1abcdef", handle: "s1", name: "ios port" } };
    },
  };
  const tools = new Map<string, Tool>();
  registerPilotTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never, client as never);
  const ctx = { sessionManager: { getSessionId: () => "pilot-id" } };

  const listed = await tools.get("sessions_list")!.execute("t1", { show: true }, undefined, undefined, ctx);
  assert.deepEqual(listedSessions(listed), listing.sessions);
  const lookedUp = await tools.get("sessions_list")!.execute("t1", {}, undefined, undefined, ctx);
  assert.equal(listedSessions(lookedUp), null, "no card for a list the user didn't ask for");
  assert.equal(lookedUp.content[0]!.text, listed.content[0]!.text);
  await tools.get("session_start")!.execute("t2", { folder: "pios", prompt: "go" }, undefined, undefined, ctx);
  await tools.get("session_answer")!.execute("t3", { session: "s1", answers: ["Yes"] }, undefined, undefined, ctx);
  assert.deepEqual(calls, [
    { path: "list", sessionId: "pilot-id", folder: undefined },
    { path: "list", sessionId: "pilot-id", folder: undefined },
    { path: "start", sessionId: "pilot-id", prompt: "go", name: undefined, cwd: "pios", worktree: undefined, todo: undefined, project: undefined },
    { path: "answer", sessionId: "pilot-id", target: "s1", answers: ["Yes"] },
  ]);
});

test("pilot stops a session by its handle, and reads what went down with it", async () => {
  const calls: Record<string, unknown>[] = [];
  const client = {
    call: async (path: string, body: Record<string, unknown>) => {
      calls.push({ path, ...body });
      return { session: { id: "c1abcdef", handle: "s1", name: "ios port" }, stopped: { working: true, jobs: 2, sessions: 1 } };
    },
  };
  const tools = new Map<string, Tool>();
  registerPilotTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never, client as never);
  const ctx = { sessionManager: { getSessionId: () => "pilot-id" } };
  const stopped = await tools.get("session_stop")!.execute("t", { session: "s1" }, undefined, undefined, ctx);
  assert.deepEqual(calls, [{ path: "stop", sessionId: "pilot-id", target: "s1" }]);
  assert.equal(stopped.content[0]!.text, 'Stopped s1 ("ios port"), with 2 background jobs and 1 session it started.');
  assert.equal(describeStop("s1", { working: true, jobs: 0, sessions: 0 }), "Stopped s1.");
  assert.equal(describeStop("s1", { working: false, jobs: 1, sessions: 0 }), "s1 was not at work itself. Stopped 1 background job.");
});

test("the list says what an idle session left running", () => {
  const row = { sessionId: "5f3a2b1c-0000", name: "beds", cwd: "/srv/beds", state: "idle" as const, detail: "Done.", at: 0, jobs: 1, under: 2 };
  assert.match(
    describeListing({ sessions: [row], moreIdle: 0, folders: [] }, 0),
    /last said: Done\.; running under it: 1 background job, 2 sessions it started$/,
  );
});

test("a project's chat is offered pilot's tools but for the projects, and starts in its own folder", () => {
  const names = toolNames({ PIOS_JOBS_URL: "http://127.0.0.1:1", PIOS_JOBS_TOKEN: "t", PIOS_PROJECT: "1" });
  assert.deepEqual([...names].sort(), [...PROJECT_TOOLS].sort());
  assert.ok(!names.includes("projects") && !names.includes("project_message") && names.includes("project_notes"));
});

test("a project's tasks are offered its notes, and read and write them whole", async () => {
  const env = { PIOS_JOBS_URL: "http://127.0.0.1:1", PIOS_JOBS_TOKEN: "t" };
  assert.ok(toolNames({ ...env, PIOS_PROJECT_NOTES: "1" }).includes("project_notes"));
  assert.ok(toolNames({ ...env, PIOS_PROJECT_NOTES: "1", PIOS_SUB_SESSION: "1" }).includes("project_notes"));
  assert.ok(!toolNames(env).includes("project_notes"));

  const calls: Record<string, unknown>[] = [];
  let kept = "";
  const client = {
    call: async (path: string, body: Record<string, unknown>) => {
      calls.push({ path, ...body });
      if (typeof body.write === "string") kept = body.write;
      return { notes: kept };
    },
  };
  const tools = new Map<string, Tool>();
  registerNotesTool({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never, client as never);
  const ctx = { sessionManager: { getSessionId: () => "beds-id" } };
  const run = async (params: unknown) => (await tools.get("project_notes")!.execute("t", params, undefined, undefined, ctx)).content[0]!.text;
  assert.equal(await run({}), "(nothing written yet)");
  assert.equal(await run({ write: "roses" }), "Saved.");
  assert.equal(await run({}), "roses");
  assert.equal(await run({ write: "" }), "Saved.", "empty is a way to clear them");
  assert.deepEqual(calls[1], { path: "notes", sessionId: "beds-id", write: "roses" });
});

test("pilot reads how the projects stand, and hears whose chat a task for one answers to", async () => {
  const text = describeProjects([
    { projectId: "a", name: "Garden", cwd: join(homedir(), "code", "garden"), archived: false, waiting: 1, running: 2 },
    { projectId: "b", name: "Quiet", cwd: "/srv/quiet", archived: false, waiting: 0, running: 0 },
    { projectId: "c", name: "Old", cwd: "/srv/old", archived: true, waiting: 0, running: 0 },
  ]);
  assert.equal(text, "- Garden, in ~/code/garden: 1 waiting on the user, 2 running\n- Quiet, in /srv/quiet\nArchived: Old");

  const tools = new Map<string, Tool>();
  const client = { call: async () => ({ session: { ...view, project: "Garden" } }) };
  registerPilotTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never, client as never);
  const ctx = { sessionManager: { getSessionId: () => "pilot-id" } };
  const started = await tools.get("session_start")!.execute("t", { project: "Garden", prompt: "go" }, undefined, undefined, ctx);
  assert.equal(started.content[0]!.text, 'Started session "ios port" in /p. Its answer goes to the chat of the project "Garden".');
});

test("pilot reads every todo, and the apps show the ones it changed, or all when asked", async () => {
  const todos = [{ number: 1, text: "pick a date", done: true }, { number: 2, text: "tidy branches", done: false }];
  const calls: Record<string, unknown>[] = [];
  const client = { call: async (path: string, body: Record<string, unknown>) => (calls.push({ path, ...body }), { todos, changed: body.update ? [todos[0]] : [] }) };
  const tools = new Map<string, Tool>();
  registerPilotTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never, client as never);
  const ctx = { sessionManager: { getSessionId: () => "pilot-id" } };
  const run = (params: unknown) => tools.get("todos")!.execute("t", params, undefined, undefined, ctx);

  const read = await run({});
  assert.equal(read.content[0]!.text, "1. [x] pick a date\n2. [ ] tidy branches");
  assert.equal(shownTodos(read), null, "no card for a look of its own");
  assert.deepEqual(shownTodos(await run({ show: true })), todos);
  assert.deepEqual(shownTodos(await run({ update: [{ number: 1, done: true }] })), [todos[0]]);
  assert.deepEqual(calls.at(-1), { path: "todos", sessionId: "pilot-id", update: [{ number: 1, done: true }] });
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
