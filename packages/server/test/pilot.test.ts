import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAnswers, listedSessions, parseSessionQuestion, parseSessionResult, type ServerFrame } from "@pios/protocol";
import type { SessionEntry } from "@pios/protocol";
import type { Notification } from "../src/notifier.ts";
import { matchAnswers } from "../src/pilot-answers.ts";
import { PilotHost, PILOT_TOOLS, resolveFolder } from "../src/pilot.ts";
import { modeArgs } from "../src/session-modes.ts";
import { UnreadSessions } from "../src/unread.ts";
import { hello, nextSessionId, startHarness, type Harness, type TestClient } from "./helpers.ts";

const HARNESS = "/opt/pios/packages/harness/index.ts";

async function until<T>(check: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got as NonNullable<T>;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 30));
  }
}

test("pilot keeps one id for the life of the machine", () => {
  const path = join(mkdtempSync(join(tmpdir(), "pios-pilot-")), "pilot.json");
  const first = new PilotHost(path, "/home/me");
  first.begin("where it was");
  const again = new PilotHost(path, "/home/me");
  assert.equal(again.id, first.id);
  assert.equal(again.current.handover, "where it was");
  assert.ok(again.owns(first.id) && again.owns(again.current.id) && !again.owns("another"));

  writeFileSync(path, JSON.stringify({ v: 1, sessionId: "from-before" }));
  assert.deepEqual(new PilotHost(path, "/home/me").fileIds, ["from-before"], "a chat from before it ran over several");
});

test("pilot's pi is offered its own tools and nothing that edits or runs", () => {
  const args = modeArgs("pilot", HARNESS);
  assert.equal(args[args.indexOf("--tools") + 1], PILOT_TOOLS.join(","));
  for (const flag of ["--no-context-files", "--no-skills", "--no-mcp"]) assert.ok(args.includes(flag), flag);
  for (const tool of ["bash", "edit", "write", "bash_background"]) assert.ok(!PILOT_TOOLS.includes(tool), tool);
  assert.ok(modeArgs("pilot", null).includes("--no-tools"), "without the harness it can do nothing at all");
});

test("a folder is named by its path or the end of it, and never guessed", () => {
  const home = homedir();
  const folders = [`${home}/code/pios`, `${home}/code/api`, `${home}/old/api`];
  assert.deepEqual(resolveFolder("pios", folders), { cwd: `${home}/code/pios` });
  assert.deepEqual(resolveFolder("~/code/pios/", folders), { cwd: `${home}/code/pios` });
  assert.deepEqual(resolveFolder("old/API", folders), { cwd: `${home}/old/api` });
  assert.match((resolveFolder("api", folders) as { error: string }).error, /fits ~\/code\/api and ~\/old\/api/);
  assert.match((resolveFolder("ios", folders) as { error: string }).error, /No folder pios knows is called "ios"/, "the end of a name is not a name");
  assert.match((resolveFolder("/etc", folders) as { error: string }).error, /no session in \/etc yet/);
});

test("spoken answers become the card's: options picked by name, the rest as typed", () => {
  const one = { question: "Which?", options: ["Redis", "SQLite"] };
  const any = { question: "Platforms?", options: ["macOS", "Linux", "iOS"], multi: true };
  assert.deepEqual(matchAnswers([one], ["sqlite"]), [{ picks: ["SQLite"] }]);
  assert.deepEqual(matchAnswers([one], ["whatever is there"]), [{ picks: [], text: "whatever is there" }]);
  assert.deepEqual(matchAnswers([any], ["linux and iOS"]), [{ picks: ["Linux", "iOS"] }]);
  assert.deepEqual(matchAnswers([any], ["linux, but not iOS"]), [{ picks: [], text: "linux, but not iOS" }]);
  assert.deepEqual(matchAnswers([one, any], ["", "Linux"]), [null, { picks: ["Linux"] }]);
});

test("a turn nobody watched stays unread until its session is opened, across a restart", () => {
  const path = join(mkdtempSync(join(tmpdir(), "pios-unread-")), "unread.json");
  const unread = new UnreadSessions(path);
  unread.ended("a", false, 5);
  unread.ended("b", true);
  const again = new UnreadSessions(path);
  assert.equal(again.at("a"), 5);
  assert.ok(!again.has("b"));
  again.read(["a"]);
  assert.ok(!new UnreadSessions(path).has("a"));
});

let harness: Harness;
let client: TestClient;
let pilotId: string;
const pushes: Notification["message"][] = [];

before(async () => {
  harness = await startHarness(undefined, { harnessPath: HARNESS });
  pilotId = harness.server.pilot!.id;
  harness.server.push.send = (async (message: Notification["message"]) => {
    pushes.push(message);
    return 1;
  }) as typeof harness.server.push.send;
  client = await hello(harness);
});
after(async () => {
  client.close();
  await harness.close();
});

let prompts = 0;
function prompt(sessionId: string, text: string, create?: { cwd: string }): string {
  return client.send({
    type: "prompt",
    sessionId,
    create: create ? { ...create, trustProject: false, mode: "full" as const } : undefined,
    messageId: `p-${++prompts}`,
    text,
    images: [],
    streamingBehavior: "followUp",
  });
}

async function entries(sessionId: string): Promise<SessionEntry[]> {
  return (await harness.server.registry.get(sessionId)?.getEntries())?.entries ?? [];
}

async function texts(sessionId: string, role: string): Promise<string[]> {
  return (await entries(sessionId)).flatMap(({ message }) => {
    if (message?.role !== role) return [];
    const { content } = message as { content: string | { text?: string }[] };
    return [typeof content === "string" ? content : content.map((part) => part.text ?? "").join("")];
  });
}

async function project(name: string, sessionId = nextSessionId()): Promise<string> {
  const cwd = join(harness.dir, "code", name);
  mkdirSync(cwd, { recursive: true });
  await client.waitForCommand(prompt(sessionId, `hello ${name}`, { cwd }));
  await until(async () => (await texts(sessionId, "assistant")).length);
  return sessionId;
}

async function route(path: string, body: unknown): Promise<Response> {
  return await fetch(`${harness.baseUrl}/agent/sessions/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${harness.server.jobs.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function subSessions() {
  return client.received.findLast((f): f is Extract<ServerFrame, { type: "sub_sessions" }> => f.type === "sub_sessions")?.sessions ?? [];
}

test("a client is told where pilot is, and pilot starts with its first message", async () => {
  const frame = await client.waitFor((f) => f.type === "pilot");
  assert.ok(frame.type === "pilot");
  assert.equal(frame.sessionId, pilotId);
  assert.equal(frame.cwd, harness.dir);
  assert.equal(harness.server.registry.get(pilotId), undefined, "no process until it is spoken to");

  await client.waitForCommand(prompt(pilotId, "SHOW_ARGS"));
  const said = await until(async () => (await texts(pilotId, "assistant")).at(-1));
  assert.match(said, /--tools sessions_list,/);
  assert.match(said, /You are pilot/);
  assert.equal(harness.server.launchExtras(pilotId).extraEnv.PIOS_PILOT, "1");
  assert.ok(await client.waitFor((f) => f.type === "pilot" && f.summary?.name === "pilot"), "devices hear what it is doing");
});

test("pilot is in no session list, and paging still ends", async () => {
  await project("listed");
  const reply = await client.waitForCommand(client.send({ type: "list_sessions" }));
  assert.ok(reply.type === "sessions");
  assert.ok(!reply.sessions.some((s) => s.sessionId === pilotId));
  assert.equal(reply.hasMore, false, "pilot's own file must not read as one more page");
  const other = await hello(harness);
  const welcome = other.received.find((f) => f.type === "welcome");
  assert.ok(welcome?.type === "welcome" && !welcome.sessions.some((s) => s.sessionId === pilotId));
  other.close();
});

test("only pilot may list or answer sessions", async () => {
  const other = await project("nosy");
  assert.equal((await route("list", { sessionId: other })).status, 403);
  assert.equal((await route("answer", { sessionId: other, target: "s1", answers: ["yes"] })).status, 403);
});

test("the list says who waits, who runs and what finished unread", async () => {
  const asking = await project("asker");
  prompt(asking, "ASK_QUESTIONS 1");
  await until(() => harness.server.registry.get(asking)?.pendingDialogs.length);
  await client.waitForCommand(prompt(pilotId, "LIST_SESSIONS"));
  const result = await until(async () =>
    (await entries(pilotId)).findLast((e) => e.message?.role === "toolResult")?.message,
  );
  const rows = listedSessions(result)!;
  assert.ok(!rows.some((r) => r.sessionId === pilotId));
  const row = rows.find((r) => r.sessionId === asking)!;
  assert.equal(row.state, "needs_you");
  assert.match(row.detail!, /^Which store should the cache use\? \(Redis, SQLite, Postgres\)/);
  assert.equal(rows[0]!.state, "needs_you", "what waits on the user leads");
  const idle = rows.find((r) => r.state === "unread")!;
  assert.match(idle.detail!, /^echo: /);

  // Opening one reads it, for pilot as for the user.
  client.send({ type: "activity", visible: true, focused: true, appState: "active", sessionIds: [idle.sessionId] });
  await until(async () => {
    const { sessions } = (await (await route("list", { sessionId: pilotId })).json()) as { sessions: typeof rows };
    return sessions.find((r) => r.sessionId === idle.sessionId)?.state === "idle";
  });
  client.send({ type: "activity", visible: true, focused: true, appState: "active", sessionIds: [] });
});

test("a session pilot starts is a session of its own, and its answer comes back to pilot alone", async () => {
  await project("pios");
  pushes.length = 0;
  await client.waitForCommand(prompt(pilotId, "PILOT_START pios: flaky test: fix the flaky test"));
  const answer = await until(async () => (await texts(pilotId, "user")).map(parseSessionResult).find((r) => r?.name === "flaky test"));
  assert.equal(answer.status, "done");
  assert.equal(answer.answer, "echo: fix the flaky test");
  const report = (await texts(pilotId, "user")).find((text) => parseSessionResult(text)?.name === "flaky test")!;
  assert.match(report, /sees this answer as a card in the chat, so don't repeat it/);

  const child = subSessions().find((s) => s.name === "flaky test")!;
  assert.equal(child.parentId, pilotId);
  assert.equal(child.cwd, join(harness.dir, "code", "pios"));
  const env = harness.server.launchExtras(child.sessionId).extraEnv;
  assert.equal(env.PIOS_SUB_SESSION, undefined, "it may start sub-sessions");
  assert.equal(env.PIOS_PILOT, undefined);
  const reply = await client.waitForCommand(client.send({ type: "list_sessions" }));
  assert.ok(reply.type === "sessions" && reply.sessions.some((s) => s.sessionId === child.sessionId), "it is in the list like any other");

  await until(() => pushes.some((p) => /flaky test finished/.test(p.body)));
  const about = pushes.filter((p) => p.url.includes(child.sessionId));
  assert.deepEqual(about, [], "the session itself sent nothing");
  const told = pushes.find((p) => /flaky test finished/.test(p.body))!;
  assert.equal(told.title, "pilot");
  assert.ok(told.url.includes(pilotId));

  assert.equal((await route("start", { sessionId: child.sessionId, prompt: "help" })).status, 200);
  // Pilot has had its answer, so a later turn speaks for itself.
  await until(() => pushes.some((p) => p.url.includes(child.sessionId)));
  const nested = await until(async () => (await texts(child.sessionId, "user")).find((text) => parseSessionResult(text)?.name === "help"));
  assert.ok(!nested.includes("as a card"), "an ordinary session's answer is its own to word");
});

test("pilot starts sessions only in folders pios knows", async () => {
  mkdirSync(join(harness.dir, "code", "stranger"), { recursive: true });
  const res = await route("start", { sessionId: pilotId, prompt: "hi", cwd: "stranger" });
  assert.equal(res.status, 429);
  assert.match(((await res.json()) as { message: string }).message, /No folder pios knows is called "stranger"/);
});

test("a question from its session reaches pilot, notifies once, and an answer in the pilot chat reaches the session", async () => {
  pushes.length = 0;
  const before = (await texts(pilotId, "assistant")).length;
  await route("start", { sessionId: pilotId, prompt: "ASK_QUESTIONS 1", name: "cache store", cwd: "pios" });
  const question = await until(async () => (await texts(pilotId, "user")).map(parseSessionQuestion).find((q) => q?.name === "cache store"));
  const child = await until(() => subSessions().find((s) => s.name === "cache store" && s.dialog));
  assert.equal(child.handle, question.handle);
  assert.equal(child.dialog!.id, question.requestId, "the card finds the open question by its id");
  assert.match(question.text, /^Which store should the cache use\?/);

  await until(async () => (await texts(pilotId, "assistant")).length > before);
  await until(() => harness.server.registry.get(pilotId)?.info.status === "idle");
  assert.deepEqual(
    pushes.map((p) => [p.title, p.body]),
    [["pilot", "cache store is asking you: Which store should the cache use? (Redis, SQLite, Postgres)"]],
    "one event, one notification",
  );
  const latest = client.received.findLast((f) => f.type === "pilot");
  assert.ok(latest?.type === "pilot");
  assert.equal(latest.alert?.text, pushes[0]!.body, "apps that notify from their socket say the same");

  client.send({
    type: "extension_ui_response",
    sessionId: child.sessionId,
    requestId: child.dialog!.id,
    value: encodeAnswers([{ picks: ["SQLite"] }]),
  });
  const result = await until(async () => (await texts(pilotId, "user")).map(parseSessionResult).find((r) => r?.name === "cache store"));
  assert.match(result.answer, /SQLite/);
  assert.equal(subSessions().find((s) => s.sessionId === child.sessionId)?.dialog, undefined);
});

test("a question's notification is its own, so nothing said later takes its place", async () => {
  pushes.length = 0;
  for (const name of ["first ask", "second ask"]) {
    await route("start", { sessionId: pilotId, prompt: "ASK_QUESTIONS 1", name, cwd: "pios" });
    await until(() => pushes.some((p) => p.body.startsWith(`${name} is asking you`)));
  }
  await route("start", { sessionId: pilotId, prompt: "carry on", name: "other work", cwd: "pios" });
  await until(() => pushes.some((p) => /other work finished/.test(p.body)));

  const asked = pushes.filter((p) => /is asking you/.test(p.body));
  const said = pushes.filter((p) => !asked.includes(p));
  assert.equal(new Set(asked.map((p) => p.tag)).size, 2, "each question has a tag of its own");
  assert.ok(said.every((p) => p.tag === `session:${pilotId}`), "what pilot says still replaces what it said");
  assert.ok(pushes.every((p) => p.url === `/?session=${pilotId}`), "all of them open pilot's chat");
  const alerts = client.received.flatMap((f) => (f.type === "pilot" && f.alert ? [f.alert.tag] : []));
  assert.ok(asked.every((p) => alerts.includes(p.tag)), "apps that notify from their socket can tell them apart too");

  for (const child of subSessions().filter((s) => s.dialog && / ask$/.test(s.name))) {
    client.send({ type: "extension_ui_response", sessionId: child.sessionId, requestId: child.dialog!.id, cancelled: true });
  }
});

test("a session the web app started goes by the start of its id, which is not hex", async () => {
  const id = await project("web made", "my51lnde-cjhfdr20");
  const read = async (target: string) => {
    const res = await route("read", { sessionId: pilotId, target });
    return { status: res.status, ...((await res.json()) as { session?: { id: string }; message?: string }) };
  };
  for (const target of ["my51lnde", "MY51", "my51lnde-cj", id]) assert.equal((await read(target)).session?.id, "my51lnde", target);
  assert.equal((await read("my5")).status, 404, "too short to mean one");

  prompt(id, "ASK_QUESTIONS 1");
  await until(() => harness.server.registry.get(id)?.pendingDialogs.length);
  assert.equal((await route("answer", { sessionId: pilotId, target: "my51lnde", answers: ["redis"] })).status, 200);
  await until(() => !harness.server.registry.get(id)?.pendingDialogs.length);

  await project("web made too", "my51lndf-0a1b2c3d");
  const two = await read("my51lnd");
  assert.equal(two.status, 404);
  assert.match(two.message!, /2 sessions start with my51lnd/);
  assert.equal((await read("my51lnde")).session?.id, "my51lnde", "more of the id settles it");

  const named = await project("namesake");
  await client.waitForCommand(client.send({ type: "set_session_name", sessionId: named, name: "my51lnde" }));
  const either = await read("my51lnde");
  assert.equal(either.status, 404);
  assert.match(either.message!, /start of one session's id and the name of another/);
});

test("work for no project gets a folder of its own, which is nobody's project", async () => {
  await route("start", { sessionId: pilotId, prompt: "draft them", name: "Release notes: 0.9" });
  const task = await until(() => subSessions().find((s) => s.name === "Release notes: 0.9" && s.status === "done"));
  assert.ok(task.scratch && !task.busy);
  assert.match(task.cwd!, /\/data\/tasks\/release-notes-0-9-\w{6}$/);
  assert.equal(task.outcome, "echo: draft them");
  const { folders } = (await (await route("list", { sessionId: pilotId })).json()) as { folders: string[] };
  assert.ok(!folders.includes(task.cwd!));

  // Written to later, it is at work again, and has a later answer.
  prompt(task.sessionId, "SLOW_WORK shorter");
  await until(() => subSessions().find((s) => s.sessionId === task.sessionId)?.busy);
  await until(() => subSessions().find((s) => s.sessionId === task.sessionId)?.outcome === "echo: SLOW_WORK shorter");
  const heard = (await texts(pilotId, "user")).filter((text) => parseSessionResult(text)?.handle === task.handle);
  assert.equal(heard.length, 1, "pilot is told of the first answer only");
});

test("todos: the user and pilot edit one list, and a task started for one is linked to it", async () => {
  const todos = () => client.received.findLast((f): f is Extract<ServerFrame, { type: "todos" }> => f.type === "todos")?.todos ?? [];
  await client.waitForCommand(client.send({ type: "todos_change", change: { add: ["tidy  branches", "draft notes", " "] } }));
  assert.deepEqual(todos().map((t) => [t.number, t.text]), [[1, "tidy branches"], [2, "draft notes"]]);

  assert.equal((await route("start", { sessionId: pilotId, prompt: "go", todo: 7 })).status, 429);
  await client.waitForCommand(prompt(pilotId, "PILOT_START - #2: notes: write them"));
  const report = await until(async () => (await texts(pilotId, "user")).find((text) => parseSessionResult(text)?.name === "notes"));
  assert.match(report, /started for todo 2: tick that off once the user is happy/);
  const task = subSessions().find((s) => s.name === "notes")!;
  assert.equal(task.todo, 2);
  assert.equal(todos()[1]!.sessionId, task.sessionId);

  const other = await hello(harness);
  await client.waitForCommand(prompt(pilotId, 'PILOT_TODOS {"update":[{"number":2,"done":true}]}'));
  await until(() => todos()[1]!.done);
  await other.waitFor((f) => f.type === "todos" && f.todos[1]?.done === true);
  other.close();

  const refused = await client.waitForCommand(client.send({ type: "todos_change", change: { remove: [9] } }));
  assert.ok(refused.type === "error" && /no todo 9/.test(refused.message));
  assert.equal((await route("todos", { sessionId: await project("prying") })).status, 403, "for pilot alone");
});

test("told what to say, pilot answers for the user, but not a permission", async () => {
  await route("start", { sessionId: pilotId, prompt: "ASK_QUESTIONS 1", name: "by voice", cwd: "pios" });
  const child = await until(() => subSessions().find((s) => s.name === "by voice" && s.dialog));
  await client.waitForCommand(prompt(pilotId, `PILOT_ANSWER ${child.handle}: redis`));
  const result = await until(async () => (await texts(pilotId, "user")).map(parseSessionResult).find((r) => r?.name === "by voice"));
  assert.match(result.answer, /picks.*Redis/);
  assert.equal((await route("answer", { sessionId: pilotId, target: child.handle, answers: ["redis"] })).status, 409, "once");

  await route("start", { sessionId: pilotId, prompt: "ASK_DIALOG", name: "permission", cwd: "pios" });
  const asks = await until(() => subSessions().find((s) => s.name === "permission" && s.dialog));
  const refused = await route("answer", { sessionId: pilotId, target: asks.handle, answers: ["yes"] });
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { message: string }).message, /only the user can answer/);
  client.send({ type: "extension_ui_response", sessionId: asks.sessionId, requestId: asks.dialog!.id, confirmed: false });
});

test("the pilot chat can't be rewound into a second pilot", async () => {
  const [first] = await entries(pilotId);
  const reply = await client.waitForCommand(client.send({ type: "rewind", sessionId: pilotId, entryId: first!.id }));
  assert.ok(reply.type === "error" && /can't be rewound/.test(reply.message));
});

test("a question opening or closing reaches the list of a client that has the session closed", async () => {
  const own = await startHarness(undefined, { harnessPath: HARNESS });
  // What the store's files say would give the same nudge a moment later.
  own.server["watcher"].stop();
  const [asker, onlooker] = [await hello(own), await hello(own)];
  const sessionId = nextSessionId();
  asker.send({
    type: "prompt", sessionId, messageId: "q", text: "ASK_QUESTIONS 1", images: [],
    create: { cwd: own.dir, trustProject: false, mode: "full" },
  });
  const nudges = () => onlooker.received.filter((f) => f.type === "sessions_changed").length;
  const waits = () => own.server.registry.get(sessionId)?.pendingDialogs[0];
  const dialog = await until(waits);
  await until(() => nudges() > 1);
  const opened = nudges();
  asker.send({ type: "extension_ui_response", sessionId, requestId: dialog.id, cancelled: true });
  await until(() => nudges() > opened);
  assert.equal(waits(), undefined);
  asker.close();
  onlooker.close();
  await own.close();
});

test("without the harness there is no pilot, and nothing says there is", async () => {
  const bare = await startHarness(undefined, { harnessPath: null });
  try {
    const other = await hello(bare);
    await other.waitForCommand(other.send({ type: "list_sessions" }));
    assert.ok(!other.received.some((f) => f.type === "pilot"));
    other.close();
  } finally {
    await bare.close();
  }
});
