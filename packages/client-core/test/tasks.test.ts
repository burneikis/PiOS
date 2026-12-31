import { test } from "node:test";
import assert from "node:assert/strict";
import { ServerFrameSchema, WIRE_VERSION, type BackgroundJob, type SubSession, type TodoChange } from "@pios/protocol";
import { MemoryStorage } from "../src/storage.ts";
import { jobsUnder, pilotTasks, runningSessions, shownJobs } from "../src/tasks.ts";
import { TodoStore } from "../src/todos.ts";

const DAY = 24 * 60 * 60_000;
const now = 100 * DAY;
const sub = (id: string, more: Partial<SubSession> = {}): SubSession => ({
  sessionId: id, parentId: "pilot", handle: id, name: id, status: "done", waiting: false, busy: false, startedAt: now, endedAt: now, ...more,
});

test("a task stands as its session and the ones under it do", () => {
  const tasks = pilotTasks(
    [
      sub("fresh", { endedAt: now - 1, outcome: "All done." }),
      sub("broke", { status: "failed", endedAt: now - 2 }),
      sub("old", { endedAt: now - 8 * DAY }),
      sub("runs", { status: "running", busy: true, activity: "bash pnpm test" }),
      sub("again", { busy: true, startedAt: now - DAY }),
      sub("handed on", { startedAt: now - 2 * DAY }),
      sub("part", { parentId: "handed on", status: "running", busy: true, activity: "edit a.ts" }),
      sub("stuck", {}),
      sub("deep", { parentId: "stuck", status: "running", waiting: true, busy: true }),
      sub("asks", { status: "running", waiting: true, busy: true, startedAt: now - 1, dialog: { type: "extension_ui_request", id: "q", method: "confirm", title: "Go on?" } }),
      sub("someone else's", { parentId: "other", status: "running" }),
      sub("a project's", { parentId: "garden", status: "running", busy: true, startedAt: now - 3 * DAY }),
    ],
    ["pilot", "garden"],
    now,
  );
  const names = (list: typeof tasks.working) => list.map((t) => [t.session.name, t.under, t.detail]);
  assert.deepEqual(names(tasks.needsYou), [["stuck", 1, "deep asks a question"], ["asks", 0, "asks: Go on?"]]);
  assert.deepEqual(names(tasks.working), [["runs", 0, "bash pnpm test"], ["again", 0, undefined], ["handed on", 1, "edit a.ts"], ["a project's", 0, undefined]]);
  assert.deepEqual(names(tasks.finished), [["fresh", 0, "All done."], ["broke", 0, "stopped on an error"]]);
  assert.deepEqual(tasks.finished.map((t) => t.failed), [false, true]);
});

test("what runs under a chat is its tasks and the sessions they started, and no one else's", () => {
  const running = runningSessions(
    [
      sub("done"),
      sub("older", { status: "running", busy: true, startedAt: now - 2, activity: "edit a.ts" }),
      sub("handed on", { startedAt: now - 1 }),
      sub("part", { parentId: "handed on", status: "running", busy: true }),
      sub("part done", { parentId: "handed on" }),
      sub("asks", { waiting: true, busy: true, dialog: { type: "extension_ui_request", id: "q", method: "confirm", title: "Go on?" } }),
      sub("deep", { parentId: "asks", waiting: true, status: "running" }),
      sub("someone else's", { parentId: "other", status: "running" }),
    ],
    "pilot",
  );
  assert.deepEqual(running.map((r) => [r.session.name, r.under, r.detail]), [
    ["asks", undefined, "asks: Go on?"],
    ["deep", "asks", "asks a question"],
    ["part", "handed on", undefined],
    ["older", undefined, "edit a.ts"],
  ]);
});

test("a chat's jobs are those of its tasks and what they started, and none that runs is left out", () => {
  const job = (jobId: string, sessionId: string, startedAt: number, status: BackgroundJob["status"] = "running"): BackgroundJob => ({
    jobId, sessionId, command: jobId, status, startedAt, tail: [],
  });
  const sessions = [sub("task"), sub("part", { parentId: "task" }), sub("other", { parentId: "garden" })];
  const jobs = [job("old", "task", 1), job("ended", "part", 5, "done"), job("part's", "part", 3), job("garden's", "other", 4), job("nobody's", "x", 6)];
  const shown = shownJobs(jobsUnder(jobs, sessions, "pilot"));
  assert.deepEqual(shown.map((l) => [l.job.jobId, l.session]), [["part's", "part"], ["old", "task"], ["ended", "part"]]);

  const many = Array.from({ length: 10 }, (_, i) => ({ job: job(`r${i}`, "task", i) }));
  const ended = Array.from({ length: 10 }, (_, i) => ({ job: job(`e${i}`, "task", 20 + i, "done") }));
  assert.deepEqual(shownJobs([...ended, ...many]).map((l) => l.job.jobId), many.map((l) => l.job.jobId).reverse());
  assert.deepEqual(shownJobs([...ended, many[0]!]).map((l) => l.job.jobId), ["r0", "e9", "e8", "e7", "e6", "e5", "e4", "e3"]);
});

test("a tick shows at once, and the daemon's list has the last word", () => {
  const storage = new MemoryStorage();
  const sent: TodoChange[] = [];
  let online = true;
  const store = new TodoStore(storage, (change) => online && Boolean(sent.push(change)));
  const list = (todos: unknown[]) => ServerFrameSchema.parse({ v: WIRE_VERSION, type: "todos", todos });
  store.onFrame(list([{ number: 2, text: "tidy" }]));
  assert.ok(store.change({ update: [{ number: 2, done: true }], add: ["more"] }));
  assert.deepEqual(store.all().map((t) => [t.number, t.done]), [[2, true], [3, false]]);
  store.onFrame(list([{ number: 2, text: "tidy" }]));
  assert.deepEqual(store.all().map((t) => t.done), [false], "refused");
  online = false;
  assert.equal(store.change({ remove: [2] }), false);
  assert.equal(store.all().length, 1, "what couldn't be sent didn't happen");
  assert.equal(new TodoStore(storage, () => true).all()[0]!.text, "tidy", "kept for the next launch");
});
