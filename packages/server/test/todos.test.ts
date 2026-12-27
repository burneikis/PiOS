import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TodoStore } from "../src/todos.ts";

const DAY = 24 * 60 * 60_000;
const path = () => join(mkdtempSync(join(tmpdir(), "pios-todos-")), "todos.json");

test("a todo keeps its number, and the list survives a restart", () => {
  const file = path();
  const store = new TodoStore(file);
  store.apply({ add: ["one", "two", "three"] });
  store.apply({ remove: [2], update: [{ number: 3, text: "third" }] });
  store.link(3, "s");
  store.apply({ add: ["four"] });
  assert.deepEqual(new TodoStore(file).list().map((t) => [t.number, t.text, t.sessionId]), [
    [1, "one", undefined],
    [3, "third", "s"],
    [4, "four", undefined],
  ]);
});

test("a change that names a todo that isn't there changes nothing", () => {
  const store = new TodoStore(path());
  store.apply({ add: ["one"] });
  assert.deepEqual(store.apply({ update: [{ number: 1, done: true }, { number: 5, done: true }], add: ["more"] }), {
    error: "There is no todo 5.",
  });
  assert.deepEqual(store.list(), [{ number: 1, text: "one", done: false }]);
});

test("a ticked todo leaves the list after a week, and stays on disk", () => {
  const file = path();
  let now = 10 * DAY;
  const store = new TodoStore(file, { now: () => now });
  store.apply({ add: ["old", "open"], update: [] });
  store.apply({ update: [{ number: 1, done: true }] });
  now += 6 * DAY;
  assert.equal(store.list().length, 2);
  now += 2 * DAY;
  assert.deepEqual(store.list().map((t) => t.text), ["open"]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).past[0].text, "old");
});
