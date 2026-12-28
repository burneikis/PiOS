import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionSummary, SubSession } from "@pios/protocol";
import { pilotTasks } from "@pios/client-core";
import { projectLine } from "../src/project-line.ts";
import { desktopAlerts, pilotAlert, pilotSpeaksFor } from "../src/desktop.ts";
import { gapText, pilotGroups, pilotHasNews, pilotLine } from "../src/pilot-mode.ts";

function session(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, name: sessionId, cwd: "/p", status: "idle", awaitingInput: false, trusted: true,
    leafId: null, lastSeq: 0, updatedAt: 1, thinkingLevels: [], ...over,
  };
}

test("pilot's sidebar lists what waits, runs or is news, and leaves the rest to Sessions", () => {
  const groups = pilotGroups(
    [
      session("quiet"),
      session("old news", { updatedAt: 2 }),
      session("news", { updatedAt: 3 }),
      session("busy", { status: "running" }),
      session("asks", { status: "running", awaitingInput: true }),
      session("asleep", { status: "cold", awaitingInput: true }),
    ],
    (s) => s.sessionId.includes("news"),
  );
  assert.deepEqual(groups.waiting.map((s) => s.sessionId), ["asks"], "a cold session holds no open question");
  assert.deepEqual(groups.running.map((s) => s.sessionId), ["busy"]);
  assert.deepEqual(groups.finished.map((s) => s.sessionId), ["news", "old news"]);
  assert.equal(pilotLine(groups), "1 waiting on you, 1 running, 2 finished");
  assert.equal(pilotLine({ waiting: [], running: [], finished: [] }), "nothing running");
});

test("the dot means pilot said something new, not that it is still talking", () => {
  const pilot = (over: Partial<SessionSummary>) => ({ sessionId: "p", cwd: "/", session: session("p", over), live: true });
  assert.equal(pilotHasNews(pilot({}), true), true);
  assert.equal(pilotHasNews(pilot({}), false), false);
  assert.equal(pilotHasNews(pilot({ status: "running" }), true), false);
  assert.equal(pilotHasNews(pilot({ status: "running", awaitingInput: true }), false), true, "a question is news at once");
});

test("a pause is marked only when it says something", () => {
  const at = 1_000_000;
  assert.equal(gapText(at, at + 4 * 60_000), null);
  assert.equal(gapText(undefined, at), null);
  assert.equal(gapText(at, at + 8 * 60_000), "8 minutes later");
  assert.equal(gapText(at, at + 61 * 60_000), "an hour later");
  assert.equal(gapText(at, at + 26 * 3_600_000), "a day later");
});

test("the desktop app leaves a session to pilot until pilot has had its answer", () => {
  const sub: SubSession = { sessionId: "c", parentId: "p", handle: "s1", name: "c", status: "running", waiting: false, startedAt: 0 };
  assert.ok(pilotSpeaksFor("c", ["p"], [sub]));
  const done = { ...sub, status: "done" as const, endedAt: 10_000 };
  assert.ok(pilotSpeaksFor("c", ["p"], [done], 11_000), "the two reports of one ending arrive in either order");
  assert.ok(!pilotSpeaksFor("c", ["p"], [done], 60_000), "a later turn is the user's own");
  assert.ok(!pilotSpeaksFor("c", ["other"], [sub]), "an ordinary sub-session still notifies");

  const before = new Map([["c", { status: "running" as const, awaitingInput: false }]]);
  const away = { activeId: null, focused: false };
  assert.equal(desktopAlerts(before, [session("c")], away).length, 1);
  assert.equal(desktopAlerts(before, [session("c")], away, (id) => pilotSpeaksFor(id, ["p", "garden"], [sub])).length, 0);
});

test("pilot's news is announced once, and never what was there on arrival", () => {
  const pilot = (at?: number, live = true) => ({
    sessionId: "p", cwd: "/", session: session("p"), live, ...(at ? { alert: { text: `news ${at}`, at } } : {}),
  });
  assert.deepEqual(pilotAlert(pilot(undefined, false), null), { at: null }, "only remembered from the last run");
  assert.deepEqual(pilotAlert(pilot(5), null), { text: undefined, at: 5 });
  assert.deepEqual(pilotAlert(pilot(5), 5), { text: undefined, at: 5 });
  assert.deepEqual(pilotAlert(pilot(6), 5), { text: "news 6", at: 6 });
  assert.equal(pilotAlert(pilot(7), pilotAlert(pilot(), null).at).text, "news 7", "the first there ever was");
});

test("a project's row says what its tasks do, or where it is", () => {
  const project = { projectId: "g", name: "Garden", cwd: "/home/me/pios-projects/garden", createdAt: 0, archived: false, todos: [], session: session("g"), live: true };
  const sub = (id: string, over: Partial<SubSession>): SubSession => ({ sessionId: id, parentId: "g", handle: id, name: id, status: "running", waiting: false, startedAt: 0, ...over });
  const state = (subs: SubSession[]) => ({ project, tasks: pilotTasks(subs, ["g"]), news: false });
  assert.equal(projectLine(state([])), "~/pios-projects/garden");
  assert.equal(projectLine(state([sub("a", { waiting: true }), sub("b", {}), sub("c", { parentId: "p" })])), "1 waiting on you, 1 working");
});
