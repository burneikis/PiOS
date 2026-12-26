import { test } from "node:test";
import assert from "node:assert/strict";
import { listedSessions, parseSessionQuestion, sessionQuestionMessage } from "../src/pilot.ts";
import { isDaemonReport } from "../src/reports.ts";
import { parseSessionResult, sessionResultMessage } from "../src/sub-sessions.ts";
import { ServerFrameSchema, WIRE_VERSION } from "../src/wire.ts";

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
