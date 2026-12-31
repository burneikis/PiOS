import { test } from "node:test";
import assert from "node:assert/strict";
import { ServerFrameSchema, WIRE_VERSION } from "@pios/protocol";
import { PiosClient } from "../src/client.ts";
import { FakeScheduler, flush } from "../src/scheduler.ts";
import { MemoryStorage } from "../src/storage.ts";
import { SETTLE_MS } from "../src/supervisor.ts";
import { sessionView } from "../src/view.ts";
import { TransportFactoryStub, summary, entry } from "./fake-transport.ts";

/** Skips the backoff wait when the test is not about timing. */
function supervisorWake(client: PiosClient) {
  client.supervisor.wake("test");
}

function setup(storage = new MemoryStorage()) {
  const scheduler = new FakeScheduler();
  const transports = new TransportFactoryStub();
  let counter = 0;
  const client = new PiosClient({
    createTransport: transports.create,
    scheduler,
    storage,
    backoff: { baseMs: 1000, capMs: 16_000, factor: 2 },
    generateId: () => `id-${++counter}`,
    generateCommandId: () => `hello-${++counter}`,
  });
  client.start({ url: "ws://test", deviceToken: "token" });
  return { scheduler, transports, client, storage };
}

test("watching a session resyncs from its cursor and subscribes from its seq", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: null })]);
  client.watch("s1");

  const [entries] = transports.last.sentOfType("get_entries");
  assert.equal(entries?.since, undefined, "no cursor yet, so ask for everything");
  const [subscribe] = transports.last.sentOfType("subscribe");
  assert.equal(subscribe?.sinceSeq, 0);

  transports.last.emit({
    v: WIRE_VERSION,
    type: "entries",
    sessionId: "s1",
    entries: [entry("e1"), entry("e2", "e1")],
    leafId: "e2",
    reset: false,
    offset: 0,
    total: 0,
  });
  assert.equal(client.sessions.cursor("s1"), "e2");
  assert.equal(client.supervisor.getState().sync, "synced");
});

test("a settled turn is fetched as entries, so its ids exist before a reconnect", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: null })]);
  client.watch("s1");
  transports.last.emit({
    v: WIRE_VERSION,
    type: "entries",
    sessionId: "s1",
    entries: [entry("e1")],
    leafId: "e1",
    reset: false,
    offset: 0,
    total: 0,
  });

  transports.last.emit({
    v: WIRE_VERSION,
    type: "agent_event",
    sessionId: "s1",
    seq: 7,
    event: { type: "agent_settled" },
  });

  const fetches = transports.last.sentOfType("get_entries");
  assert.equal(fetches.length, 2, "the finished turn is asked for");
  assert.equal(fetches.at(-1)?.since, "e1", "a delta from the cursor, not the whole session");
});

test("a drop mid-stream reconnects and resumes from the cursor", async () => {
  const { scheduler, transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");

  transports.last.emit({
    v: WIRE_VERSION,
    type: "entries",
    sessionId: "s1",
    entries: [entry("e1")],
    leafId: "e1",
    reset: false,
    offset: 0,
    total: 0,
  });
  transports.last.emit({
    v: WIRE_VERSION,
    type: "agent_event",
    sessionId: "s1",
    seq: 7,
    event: {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "half a th" },
    },
  });

  transports.last.drop();
  await scheduler.runNext();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: "e1" })]);

  const [entries] = transports.last.sentOfType("get_entries");
  assert.equal(entries?.since, "e1", "resumed from the durable cursor");
  const [subscribe] = transports.last.sentOfType("subscribe");
  assert.equal(subscribe?.sinceSeq, 7, "tailed from the live cursor");
});

test("a moved branch triggers a full refetch, not a patch", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");
  transports.last.emit({
    v: WIRE_VERSION,
    type: "entries",
    sessionId: "s1",
    entries: [entry("e1"), entry("e2", "e1")],
    leafId: "e2",
    reset: false,
    offset: 0,
    total: 0,
  });

  // Someone forked the session from another client while we were away.
  transports.last.drop();
  await flush();
  supervisorWake(client);
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: "forked-9" })]);

  const entriesFrames = transports.last.sentOfType("get_entries");
  assert.equal(entriesFrames.at(-1)?.since, undefined, "asked for the whole session");
  transports.last.emit({ v: WIRE_VERSION, type: "entries", sessionId: "s1", entries: [entry("forked-9")], leafId: "forked-9", reset: false, offset: 0, total: 1 });
  assert.deepEqual(client.sessions.get("s1").entries.map((e) => e.id), ["forked-9"], "in place of the stale cache");
});

test("a reported gap rebuilds the live transcript", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");

  client.sessions.applyEvent("s1", 4, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "stale" },
  });
  transports.last.emit({
    v: WIRE_VERSION,
    type: "subscribed",
    sessionId: "s1",
    seq: 99,
    gap: true,
  });

  assert.equal(client.sessions.transcript("s1").streaming, null);
  assert.equal(client.sessions.lastSeq("s1"), 0);
});

test("the daemon's live cursor replaces one left over from another process", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");
  client.sessions.applyEvent("s1", 900, { type: "agent_start" });

  transports.last.emit({ v: WIRE_VERSION, type: "subscribed", sessionId: "s1", seq: 3, gap: false });

  assert.equal(client.sessions.lastSeq("s1"), 3, "tails the restarted counter");
});

test("prompts queue while disconnected and drain on reconnect", async () => {
  const { scheduler, transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  transports.last.drop();

  // Composed with no connection at all: the whole point of the outbox.
  const queued = client.prompt({ sessionId: "s1", text: "written offline" });
  assert.equal(client.outbox.pendingCount, 1);

  // The supervisor and the outbox each hold their own timer, so step until
  // the reconnect attempt is the one that fires.
  while (transports.created.length < 2) await scheduler.runNext();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);

  const [prompt] = transports.last.sentOfType("prompt");
  assert.equal(prompt?.text, "written offline");
  assert.equal(prompt?.commandId, queued.commandId);

  transports.last.emit({
    v: WIRE_VERSION,
    type: "ack",
    commandId: queued.commandId,
    duplicate: false,
  });
  assert.equal(client.outbox.pendingCount, 0);
});

test("a prompt survives the app being killed and is redelivered once", async () => {
  const storage = new MemoryStorage();
  const first = setup(storage);
  await flush();
  first.transports.last.acceptHello([summary({ sessionId: "s1" })]);
  first.transports.last.drop();
  const queued = first.client.prompt({ sessionId: "s1", text: "survive me" });

  // App killed. Only storage carries over.
  const second = setup(storage.clone());
  await flush();
  second.transports.last.acceptHello([summary({ sessionId: "s1" })]);

  const prompts = second.transports.last.sentOfType("prompt");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.text, "survive me");
  assert.equal(prompts[0]!.commandId, queued.commandId, "same idempotency key as before");
});

test("a duplicate ack still clears the entry", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  const queued = client.prompt({ sessionId: "s1", text: "once" });

  transports.last.emit({
    v: WIRE_VERSION,
    type: "ack",
    commandId: queued.commandId,
    duplicate: true,
  });
  assert.equal(client.outbox.list().length, 0);
});

test("a rejected prompt is kept for the user without faking a stale transcript", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  const queued = client.prompt({ sessionId: "s1", text: "while busy" });

  transports.last.emit({
    v: WIRE_VERSION,
    type: "error",
    commandId: queued.commandId,
    code: "agent_busy",
    message: "Specify streamingBehavior",
  });

  const entryAfter = client.outbox.list()[0]!;
  assert.equal(entryAfter.status, "failed");
  assert.equal(client.supervisor.getState().transport, "connected", "still a healthy socket");
  // The rejection says nothing about the transcript, so sync is untouched;
  // the failure is visible on the outbox entry itself.
  assert.notEqual(client.supervisor.getState().sync, "error");
});

test("a rejected one-off command is reported, not turned into a sync error", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);

  const seen: string[] = [];
  client.onCommandError((error) => seen.push(error.message));
  client.setSessionTrust("s1", true);
  const sent = transports.last.sentOfType("set_session_trust")[0]!;
  transports.last.emit({
    v: WIRE_VERSION,
    type: "error",
    commandId: sent.commandId,
    code: "bad_request",
    message: "unknown frame",
  });

  assert.deepEqual(seen, ["unknown frame"]);
  assert.notEqual(client.supervisor.getState().sync, "error");
});

test("a failed resync is still a sync error", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");
  const sent = transports.last.sentOfType("get_entries")[0]!;
  transports.last.emit({
    v: WIRE_VERSION,
    type: "error",
    commandId: sent.commandId,
    code: "unknown_session",
    message: "gone",
  });

  assert.equal(client.supervisor.getState().sync, "error");
});

test("recovery from a daemon crash refetches when the leaf rewound", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");
  transports.last.emit({
    v: WIRE_VERSION,
    type: "entries",
    sessionId: "s1",
    entries: [entry("e1"), entry("e2", "e1")],
    leafId: "e2",
    reset: false,
    offset: 0,
    total: 0,
  });

  const subscribed = transports.last.sentOfType("subscribe").at(-1)!.commandId;
  transports.last.emit({ v: WIRE_VERSION, type: "subscribed", sessionId: "s1", commandId: subscribed, seq: 0, gap: false });

  // The daemon restarted pi; the half-streamed turn was never persisted.
  transports.last.emit({
    v: WIRE_VERSION,
    type: "session_recovered",
    sessionId: "s1",
    leafId: "rewound-1",
    reason: "pi exited (code 9)",
  });

  assert.equal(transports.last.sentOfType("get_entries").at(-1)?.since, undefined);
  transports.last.emit({ v: WIRE_VERSION, type: "entries", sessionId: "s1", entries: [entry("rewound-1")], leafId: "rewound-1", reset: false, offset: 0, total: 1 });
  assert.deepEqual(client.sessions.get("s1").entries.map((e) => e.id), ["rewound-1"]);
});

test("a session command with no live socket is reported, not silently dropped", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([]);
  assert.equal(client.listSessions({ query: "anything" }), true);

  transports.last.drop(1006, "gone");
  await flush();
  assert.equal(client.listSessions({ query: "anything" }), false);
  assert.equal(client.interrupt("s1"), false);
});

test("only blocking dialogs become sheets; presentation requests are not", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: null })]);

  transports.last.emit({
    v: WIRE_VERSION,
    type: "extension_ui_request",
    sessionId: "s1",
    // Extensions set a status line on every session start. It answers nothing
    // and must not put an unanswerable card in front of the transcript.
    request: { type: "extension_ui_request", id: "r1", method: "setStatus", statusKey: "nolo" },
  });
  assert.deepEqual(client.sessions.openDialogs("s1"), []);

  transports.last.emit({
    v: WIRE_VERSION,
    type: "extension_ui_request",
    sessionId: "s1",
    request: { type: "extension_ui_request", id: "r2", method: "confirm", title: "Apply edit?" },
  });
  assert.equal(client.sessions.openDialogs("s1").length, 1);

  client.answerDialog("s1", "r2", { confirmed: true });
  const [answer] = transports.last.sentOfType("extension_ui_response");
  assert.equal(answer?.requestId, "r2");
  // Closed on send: the sheet must not linger while the agent unblocks.
  assert.deepEqual(client.sessions.openDialogs("s1"), []);
});

test("text for the composer comes from the snapshot, not from requests replayed before it", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: null })]);
  const fill = (id: string, text: string) =>
    transports.last.emit({
      v: WIRE_VERSION,
      type: "extension_ui_request",
      sessionId: "s1",
      request: { type: "extension_ui_request", id, method: "set_editor_text", text },
    });
  const held = () => client.sessions.presentation("s1").editorTextId;

  client.watch("s1");
  fill("r1", "long since sent");
  assert.equal(held(), undefined);
  transports.last.emit({
    v: WIRE_VERSION,
    type: "extension_ui_state",
    sessionId: "s1",
    presentation: { status: [], widgets: [], editorText: "the latest", editorTextId: "r2" },
  });
  const [subscribe] = transports.last.sentOfType("subscribe");
  transports.last.emit({ v: WIRE_VERSION, type: "subscribed", commandId: subscribe!.commandId, sessionId: "s1", seq: 2, gap: false });
  assert.equal(held(), "r2");
  fill("r3", "asked for now");
  assert.equal(held(), "r3");

  // A subscription the daemon refused has no snapshot to wait for.
  client.watch("s1");
  transports.last.emit({
    v: WIRE_VERSION,
    type: "error",
    commandId: transports.last.sentOfType("subscribe").at(-1)!.commandId,
    code: "internal",
    message: "no",
  });
  fill("r4", "asked for after");
  assert.equal(held(), "r4");
});

test("a prompt keeps the message id it was written under", async () => {
  const { client } = setup();
  assert.equal(client.prompt({ sessionId: "s1", messageId: "m1", text: "hi" }).messageId, "m1");
});

test("session stats are asked for and cached per session", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);

  const seen: string[] = [];
  client.onStats((sessionId) => seen.push(sessionId));
  client.requestStats("s1");
  assert.equal(transports.last.sentOfType("get_stats").length, 1);

  transports.last.emit({
    v: WIRE_VERSION,
    type: "session_stats",
    sessionId: "s1",
    stats: { cost: 0.5, tokens: { total: 2400 } },
  });
  assert.equal(client.getStats("s1")?.cost, 0.5);
  assert.deepEqual(seen, ["s1"]);
  assert.equal(client.getStats("s2"), null, "another session has its own numbers");

  assert.equal(client.getStats("s2"), null, "and never borrows another's");
});

test("stats asked for while offline are asked for again on reconnect", async () => {
  const { scheduler, transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");
  transports.last.drop();

  assert.equal(client.requestStats("s1"), false, "no socket to carry it");

  while (transports.created.length < 2) await scheduler.runNext();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  const [stats] = transports.last.sentOfType("get_stats");
  assert.equal(stats?.sessionId, "s1");
});

test("models and commands asked for before the socket is up are asked again once it is", async () => {
  const { scheduler, transports, client } = setup();
  await flush();
  client.watch("s1");
  client.watch("s2");
  assert.equal(client.listModels("s1"), false, "no socket yet, as on a cold launch");
  assert.equal(client.listCommands("s1"), false);
  client.listModels("s2");
  client.unwatch("s2");

  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  while (transports.last.sentOfType("list_models").length === 0) await scheduler.runNext();
  assert.deepEqual(
    transports.last.sentOfType("list_models").map((frame) => frame.sessionId),
    ["s1"],
    "a session closed since is not woken for it",
  );
  assert.equal(transports.last.sentOfType("list_commands")[0]?.sessionId, "s1");
});

test("a draft's slash commands start its session, which is asked for only until they are in", async () => {
  const { scheduler, transports, client } = setup();
  await flush();
  transports.last.acceptHello();
  const create = { cwd: "/w", trustProject: true };
  const reconnect = async () => {
    const before = transports.last;
    before.drop();
    while (transports.last === before) await scheduler.runNext();
    await flush();
    transports.last.acceptHello();
    return transports.last.sentOfType("list_commands").map((frame) => frame.create);
  };

  client.listCommands("d1", create);
  assert.deepEqual(transports.last.sentOfType("list_commands")[0]?.create, create);
  assert.deepEqual(await reconnect(), [create], "the answer never came, so it is asked again");

  transports.last.emit({ v: WIRE_VERSION, type: "commands", sessionId: "d1", commands: [{ name: "fix", source: "prompt" }] });
  assert.deepEqual(client.getCommands("d1").map((command) => command.name), ["fix"]);
  assert.deepEqual(await reconnect(), [], "a draft left behind is not woken");
});

test("slash commands are asked for and cached per session", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);

  client.listCommands("s1");
  assert.equal(transports.last.sentOfType("list_commands").length, 1);

  transports.last.emit({
    v: WIRE_VERSION,
    type: "commands",
    sessionId: "s1",
    commands: [{ name: "review:1", source: "extension" }],
  });
  assert.deepEqual(
    client.getCommands("s1").map((command) => command.name),
    ["review:1"],
  );
  assert.deepEqual(client.getCommands("s2"), [], "another session has its own list");

  assert.deepEqual(client.getCommands("s2"), [], "and never borrows another's");
});

test("a bash run streams into the view and is held until its entry lands", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: null })]);
  client.watch("s1");

  client.runBash("s1", "ls", true);
  const [sent] = transports.last.sentOfType("run_bash");
  assert.equal(sent?.command, "ls");
  assert.equal(sent?.excludeFromContext, true);

  transports.last.emit({
    v: WIRE_VERSION,
    type: "bash_state",
    sessionId: "s1",
    command: "ls",
    excludeFromContext: true,
    running: true,
  });
  transports.last.emit({
    v: WIRE_VERSION,
    type: "agent_event",
    sessionId: "s1",
    seq: 3,
    event: { type: "bash_execution_update", delta: "a\n" },
  });
  assert.equal(client.sessions.bash("s1")?.output, "a\n");
  assert.equal(client.sessions.bash("s1")?.running, true);

  transports.last.emit({
    v: WIRE_VERSION,
    type: "bash_state",
    sessionId: "s1",
    command: "ls",
    excludeFromContext: true,
    running: false,
    result: { output: "a\nb\n", exitCode: 0, cancelled: false, truncated: false },
  });
  assert.equal(client.sessions.bash("s1")?.running, false);
  assert.equal(client.sessions.bash("s1")?.output, "a\nb\n", "the result supersedes the deltas");
  assert.equal(
    transports.last.sentOfType("get_entries").length,
    2,
    "no agent_settled follows a bare command, so the entry is fetched here",
  );

  transports.last.emit({
    v: WIRE_VERSION,
    type: "entries",
    sessionId: "s1",
    entries: [
      {
        id: "e1",
        parentId: null,
        type: "message",
        message: { role: "bashExecution", command: "ls", output: "a\nb\n", exitCode: 0 },
      },
    ],
    leafId: "e1",
    reset: false,
    offset: 0,
    total: 0,
  });
  assert.equal(client.sessions.bash("s1"), null, "the persisted entry takes over the card");
});

test("a draft's first prompt carries what it takes to create the session", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([]);

  const draftId = client.newSessionId();
  client.prompt({
    sessionId: draftId,
    text: "start here",
    create: { cwd: "/tmp/project", trustProject: true },
  });
  await flush();

  const sent = transports.last.sentOfType("prompt").at(-1);
  assert.equal(sent?.sessionId, draftId, "the session takes the id composed against");
  assert.deepEqual(sent?.create, { cwd: "/tmp/project", trustProject: true });
});

test("a queued draft survives a restart with its directory attached", async () => {
  const storage = new MemoryStorage();
  const first = setup(storage);
  await flush();
  // No socket yet: this is the train case, composed offline and sent later.
  first.client.prompt({
    sessionId: "draft-1",
    text: "later",
    create: { cwd: "/tmp/project" },
  });
  await flush();

  const second = setup(storage);
  await flush();
  second.transports.last.acceptHello([]);
  await flush();

  const sent = second.transports.last.sentOfType("prompt").at(-1);
  assert.equal(sent?.text, "later");
  assert.deepEqual(sent?.create, { cwd: "/tmp/project", trustProject: false });
});

test("the last session list is shown before the socket is up", async () => {
  const storage = new MemoryStorage();
  const first = setup(storage);
  await flush();
  first.transports.last.acceptHello([]);
  first.transports.last.emit({
    v: WIRE_VERSION,
    type: "sessions",
    sessions: [summary({ sessionId: "s1", cwd: "/tmp/project" })],
    offset: 0,
    total: 1,
    hasMore: false,
  });

  const second = setup(storage);
  assert.deepEqual(
    second.client.supervisor.getState().sessions.map((s) => s.sessionId),
    ["s1"],
    "rendered from the cache, never trusted for freshness",
  );
});

test("a reloaded agent's slash commands are asked for again", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");
  client.listCommands("s1");

  assert.equal(client.reload("s1"), true);
  assert.equal(transports.last.sentOfType("reload_session").length, 1);
  transports.last.emit({
    v: WIRE_VERSION,
    type: "session_recovered",
    sessionId: "s1",
    leafId: null,
    reason: "reloaded",
  });
  assert.equal(transports.last.sentOfType("list_commands").length, 2);
});

test("an export reports where the file landed", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  const paths: string[] = [];
  client.onExported((sessionId, path) => paths.push(`${sessionId}:${path}`));

  client.exportSession("s1");
  client.exportSession("s1", "notes.html");
  assert.deepEqual(
    transports.last.sentOfType("export_session").map((frame) => frame.outputPath),
    [undefined, "notes.html"],
  );

  transports.last.emit({ v: WIRE_VERSION, type: "exported", sessionId: "s1", path: "/w/a.html" });
  assert.deepEqual(paths, ["s1:/w/a.html"]);
});

test("dequeue asks for the queue back and hands over steers first", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  const got: string[][] = [];
  client.onDequeued((sessionId, texts) => got.push([sessionId, ...texts]));

  client.dequeue("s1");
  assert.equal(transports.last.sentOfType("dequeue").length, 1);
  transports.last.emit({
    v: WIRE_VERSION,
    type: "dequeued",
    sessionId: "s1",
    steering: ["use sqlite"],
    followUp: ["then run the tests"],
  });
  assert.deepEqual(got, [["s1", "use sqlite", "then run the tests"]]);
});

test("the next launch opens on the cards and the cost the last one showed", async () => {
  const { transports, storage } = setup();
  await flush();
  transports.last.acceptHello();
  const sub = { sessionId: "c", parentId: "p", handle: "s1", name: "cache", cwd: "/w", status: "running", waiting: true, startedAt: 5 };
  transports.last.emit(ServerFrameSchema.parse({ v: WIRE_VERSION, type: "sub_sessions", sessions: [sub] }));
  transports.last.emit(ServerFrameSchema.parse({ v: WIRE_VERSION, type: "session_stats", sessionId: "p", stats: { cost: 0.5 } }));

  const relaunched = setup(storage).client;
  assert.equal(relaunched.subSessions.childrenOf("p").length, 1);
  assert.equal(relaunched.subSessions.get("c")?.waiting, true);
  assert.equal(relaunched.getStats("p")?.cost, 0.5);
});

test("a socket not up yet is no news just after a launch or a return, and is later", async () => {
  const { scheduler, transports, client } = setup();
  const settling = () => client.supervisor.getState().settling;
  assert.equal(settling(), true);
  await scheduler.advance(SETTLE_MS);
  assert.equal(settling(), false, "still connecting by now, so say so");

  transports.last.acceptHello();
  client.appState.set("background");
  await scheduler.advance(60_000);
  assert.equal(settling(), true, "a drop nobody saw is not shown on the way back");
  client.appState.set("active");
  await flush();
  assert.equal(client.supervisor.getState().transport, "connecting");
  assert.equal(settling(), true);
  transports.last.acceptHello();
  assert.equal(settling(), false, "a drop from here on is news at once");
});

test("a transcript that moved stays on screen until the new one is in", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: "e2" })]);
  const entries = (ids: string[], offset = 0) =>
    transports.last.emit({
      v: WIRE_VERSION, type: "entries", sessionId: "s1", entries: ids.map((id) => entry(id)), leafId: ids.at(-1)!, reset: false, offset, total: offset + ids.length,
    });
  const held = () => client.sessions.get("s1").entries.map((e) => e.id);
  client.watch("s1");
  entries(["e1", "e2"]);

  const seen: number[] = [];
  client.sessions.subscribe(() => seen.push(held().length));
  transports.last.emit({ v: WIRE_VERSION, type: "subscribed", sessionId: "s1", commandId: transports.last.sentOfType("subscribe").at(-1)!.commandId, seq: 4, gap: false });
  transports.last.emit({ v: WIRE_VERSION, type: "session_recovered", sessionId: "s1", leafId: "f9", reason: "session resumed" });
  assert.deepEqual(held(), ["e1", "e2"]);
  assert.equal(transports.last.sentOfType("get_entries").at(-1)?.since, undefined, "asks for all of it");
  assert.equal(transports.last.sentOfType("subscribe").at(-1)?.sinceSeq, 0);
  entries(["f8", "f9"], 7);
  assert.deepEqual(held(), ["f8", "f9"], "replaced, not added to");
  assert.equal(client.sessions.firstHeldIndex("s1"), 7);
  assert.ok(!seen.includes(0), "and never empty on the way");
});

test("a wake replayed to a new subscription does not start another", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1", leafId: "unknown" })]);
  client.watch("s1");
  const recovered = { v: WIRE_VERSION as typeof WIRE_VERSION, type: "session_recovered" as const, sessionId: "s1", leafId: "e2", reason: "session resumed" };
  const asked = () => transports.last.sentOfType("subscribe");
  transports.last.emit(recovered);
  assert.equal(asked().length, 1);
  transports.last.emit({ v: WIRE_VERSION, type: "subscribed", sessionId: "s1", commandId: asked()[0]!.commandId, seq: 1, gap: false });
  transports.last.emit(recovered);
  assert.equal(asked().length, 2, "one that comes later is news");
});

test("a chat reads as empty only once its entries are in", async () => {
  const { transports, client } = setup();
  await flush();
  transports.last.acceptHello([summary({ sessionId: "s1" })]);
  client.watch("s1");
  assert.equal(sessionView(client.sessions, [], "s1").empty, false, "not known yet");
  const answer = (ids: string[]) =>
    transports.last.emit({ v: WIRE_VERSION, type: "entries", sessionId: "s1", entries: ids.map((id) => entry(id)), leafId: ids.at(-1) ?? null, reset: false, offset: 0, total: ids.length });
  answer([]);
  assert.equal(sessionView(client.sessions, [], "s1").empty, true);
  answer(["e1"]);
  assert.equal(sessionView(client.sessions, [], "s1").empty, false);
});
