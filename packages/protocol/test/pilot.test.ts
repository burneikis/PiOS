import { test } from "node:test";
import assert from "node:assert/strict";
import { listedSessions, parsePilotMessage, parseSessionQuestion, pilotMessage, sessionQuestionMessage } from "../src/pilot.ts";
import { parseReply, replyMessage, spoken, typedText } from "../src/replies.ts";
import { isDaemonReport } from "../src/reports.ts";
import { parseSessionResult, sessionResultMessage } from "../src/sub-sessions.ts";
import { ClientFrameSchema, ServerFrameSchema, WIRE_VERSION } from "../src/wire.ts";

test("a session's question survives the trip through pilot's chat", () => {
  const question = {
    handle: "s3",
    name: 'the "flaky" <test>\n& more',
    requestId: "0b9f-1",
    text: "Collapse folders? (Yes, No)\nIt asks:\nAnything else?",
  };
  const text = sessionQuestionMessage(question);
  assert.deepEqual(parseSessionQuestion(text), { ...question, name: 'the "flaky"  test  & more' });
  assert.ok(isDaemonReport(text), "never handed back to the user to edit");
  assert.equal(parseSessionResult(text), null, "nor mistaken for an answer");
  assert.equal(parseSessionQuestion(`${text}\nand something typed after it`), null);
  assert.equal(
    parseSessionQuestion(sessionResultMessage({ handle: "s3", name: "x", status: "done", duration: "1s", answer: "ok", headline: "h" })),
    null,
  );
});

test("a list result without rows this client can read is no list", () => {
  const row = { sessionId: "a", name: "api", cwd: "/p", state: "unread", at: 1 };
  assert.deepEqual(listedSessions({ content: [], details: { sessions: [row] } }), [row]);
  assert.equal(listedSessions({ content: [] }), null);
  assert.equal(listedSessions({ details: { sessions: [{ ...row, state: "paused" }] } }), null);
  assert.equal(listedSessions(undefined), null);
});

test("frames recorded from the daemon parse: pilot, and a session it started waiting on a question", () => {
  const pilot = ServerFrameSchema.parse(
    JSON.parse(`{"v":${WIRE_VERSION},"type":"pilot","sessionId":"p1","cwd":"/home/me","summary":{"sessionId":"p1","name":"pilot","cwd":"/home/me","status":"idle","awaitingInput":false,"trusted":false,"leafId":"e9","lastSeq":12,"updatedAt":1766755200000,"thinkingLevels":["off"]}}`),
  );
  assert.ok(pilot.type === "pilot" && pilot.summary?.name === "pilot");
  const early = ServerFrameSchema.parse({ v: WIRE_VERSION, type: "pilot", sessionId: "p1", cwd: "/home/me" });
  assert.ok(early.type === "pilot" && early.summary === undefined);
  const subs = ServerFrameSchema.parse(
    JSON.parse(
      `{"v":${WIRE_VERSION},"type":"sub_sessions","now":2,"sessions":[{"sessionId":"c1","parentId":"p1","handle":"s1","name":"cache","status":"running","waiting":true,"startedAt":1,"cwd":"/home/me/code","dialog":{"type":"extension_ui_request","id":"q1","method":"input","title":"Which?","placeholder":"pios-questions:{\\"questions\\":[{\\"question\\":\\"Which?\\"}]}","timeout":86400000}}]}`,
    ),
  );
  assert.ok(subs.type === "sub_sessions" && subs.sessions[0]!.dialog?.id === "q1");
});

test("frames recorded from the daemon parse: a task pilot started for a todo, and the todos", () => {
  const subs = ServerFrameSchema.parse(
    JSON.parse(
      `{"v":${WIRE_VERSION},"type":"sub_sessions","now":9,"sessions":[{"sessionId":"c1","parentId":"p1","handle":"s1","name":"release notes","status":"done","waiting":false,"startedAt":1,"endedAt":5,"cwd":"/home/me/.pios/tasks/release-notes-a1B2c3","busy":false,"scratch":true,"todo":2,"outcome":"Drafted them."}]}`,
    ),
  );
  assert.ok(subs.type === "sub_sessions");
  const { busy, scratch, todo, outcome } = subs.sessions[0]!;
  assert.deepEqual({ busy, scratch, todo, outcome }, { busy: false, scratch: true, todo: 2, outcome: "Drafted them." });
  const todos = ServerFrameSchema.parse(
    JSON.parse(`{"v":${WIRE_VERSION},"type":"todos","todos":[{"number":2,"text":"draft release notes","done":false,"sessionId":"c1"},{"number":3,"text":"tidy up","done":true,"doneAt":4}]}`),
  );
  assert.ok(todos.type === "todos" && todos.todos[1]!.done && todos.todos[0]!.sessionId === "c1");
  const change = ClientFrameSchema.parse(
    JSON.parse(`{"v":${WIRE_VERSION},"commandId":"c","type":"todos_change","change":{"update":[{"number":2,"done":true}]}}`),
  );
  assert.ok(change.type === "todos_change" && change.change.update![0]!.done);
});

test("frames recorded from the daemon parse: projects, and a task in a worktree of one", () => {
  const frame = ServerFrameSchema.parse(
    JSON.parse(`{"v":${WIRE_VERSION},"type":"projects","projects":[{"projectId":"p2","name":"Garden","cwd":"/home/me/pios-projects/garden","createdAt":3,"todos":[{"number":1,"text":"water it","done":false}],"summary":{"sessionId":"p2","name":"Garden","cwd":"/home/me/pios-projects/garden","status":"running","awaitingInput":false,"trusted":false,"leafId":"e1","lastSeq":3,"updatedAt":4,"thinkingLevels":["off"]},"alert":{"text":"beds is asking you: Which?","at":5,"tag":"question:c1:q1"}},{"projectId":"p3","name":"Old","cwd":"/srv/old","createdAt":1,"archived":true,"todos":[]}]}`),
  );
  assert.ok(frame.type === "projects");
  assert.equal(frame.projects[0]!.todos[0]!.text, "water it");
  assert.equal(frame.projects[0]!.alert?.tag, "question:c1:q1");
  assert.ok(frame.projects[1]!.archived && frame.projects[1]!.summary === undefined, "no chat until its first message");

  const tasks = ServerFrameSchema.parse(
    JSON.parse(`{"v":${WIRE_VERSION},"type":"sub_sessions","now":9,"sessions":[{"sessionId":"c1","parentId":"p2","handle":"s1","name":"beds","status":"running","waiting":false,"startedAt":6,"cwd":"/home/me/.pios/worktrees/garden-beds","busy":true,"branch":"beds"}]}`),
  );
  assert.ok(tasks.type === "sub_sessions" && tasks.sessions[0]!.branch === "beds");

  for (const sent of [
    '"type":"project_create","projectId":"p2","name":"Garden","cwd":"/home/me/code/garden"',
    '"type":"project_update","projectId":"p2","archived":true',
    '"type":"todos_change","projectId":"p2","change":{"add":["water it"]}',
  ]) {
    const parsed = ClientFrameSchema.parse(JSON.parse(`{"v":${WIRE_VERSION},"commandId":"c",${sent}}`));
    assert.ok("projectId" in parsed && parsed.projectId === "p2");
  }
});

test("what pilot passes on reads as its words, and never as the user's own", () => {
  const text = pilotMessage("water it\n\n<b>today</b>");
  assert.equal(parsePilotMessage(text), "water it\n\n<b>today</b>");
  assert.ok(isDaemonReport(text));
  assert.equal(parsePilotMessage("water it"), null);
});

test("a reply carries what it answers in front of the user's words, and reads back as both", () => {
  const to = { entryId: "ab12", number: 42, from: "session" as const, text: 's1 "x" done: fine\n</pios-reply>\n\nIt said:\nmore' };
  const text = replyMessage({ to, text: "why?\n\n</pios-reply> stays" }, "2026-12-26 14:03");
  assert.match(text, /replying to #42 in this chat, which came from a session on 2026-12-26 14:03\. chat_history with around=42 /);
  const back = parseReply(text)!;
  assert.deepEqual(back, { to: { ...to, text: to.text.replace("</pios-reply>", "</ pios-reply>") }, text: "why?\n\n</pios-reply> stays" });
  assert.equal(typedText(text), back.text);
  assert.ok(!isDaemonReport(text), "the user can take it back to edit");
  assert.equal(parseReply("<pios-reply is what I typed"), null);
  assert.equal(typedText("water it"), "water it");
  const long = parseReply(replyMessage({ to: { ...to, text: "x".repeat(9_000) }, text: "" }))!;
  assert.equal(long.to.text.length, 500);
  assert.equal(long.text, "", "a picture alone can be a reply");
});

test("a message is quoted by its words: a reply without its own quote, a report without its wrapping", () => {
  const user = (text: string) => ({ role: "user" as const, content: text });
  const reply = replyMessage({ to: { entryId: "a", number: 1, from: "agent", text: "Done." }, text: "and the docs?" });
  assert.deepEqual(spoken(user(reply)), { from: "user", text: "and the docs?" });
  assert.deepEqual(spoken(user(pilotMessage("water it"))), { from: "pilot", text: "water it" });
  assert.deepEqual(
    spoken(user(sessionResultMessage({ handle: "s3", name: "x", status: "done", duration: "1s", answer: "ok", headline: "h" }))),
    { from: "session", text: 's3 "x" done: ok' },
  );
  assert.equal(spoken({ role: "assistant", content: [{ type: "toolCall", id: "t", name: "todos", arguments: {} }] }), null);
});

test("frames recorded from the apps parse: a prompt that replies", () => {
  const frame = ClientFrameSchema.parse(
    JSON.parse(`{"v":${WIRE_VERSION},"commandId":"c","type":"prompt","sessionId":"p1","messageId":"m","text":"why?","images":[],"replyTo":"ab12"}`),
  );
  assert.ok(frame.type === "prompt" && frame.replyTo === "ab12");
});
