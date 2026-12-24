import { test } from "node:test";
import assert from "node:assert/strict";
import { LaterDialogs, splitDialogs } from "../src/later-dialogs.ts";

const ask = (id: string) => ({ id, title: `question ${id}` });

test("an open question opens until it is put off", () => {
  const later = new LaterDialogs();
  assert.deepEqual(splitDialogs([ask("a")], later), { open: ask("a"), waiting: undefined });
  later.putOff("a");
  assert.deepEqual(splitDialogs([ask("a")], later), { open: undefined, waiting: ask("a") });
  later.bringBack("a");
  assert.deepEqual(splitDialogs([ask("a")], later), { open: ask("a"), waiting: undefined });
});

test("a question behind a put-off one waits its turn", () => {
  const later = new LaterDialogs();
  later.putOff("a");
  assert.deepEqual(splitDialogs([ask("a"), ask("b")], later), { open: undefined, waiting: ask("a") });
});

test("a new question opens even with an old one put off", () => {
  const later = new LaterDialogs();
  later.putOff("a");
  assert.deepEqual(splitDialogs([ask("b")], later), { open: ask("b"), waiting: undefined });
});

test("no questions, nothing to open or show", () => {
  assert.deepEqual(splitDialogs([], new LaterDialogs()), { open: undefined, waiting: undefined });
});

test("listeners hear a change once, and not a repeat", () => {
  const later = new LaterDialogs();
  let calls = 0;
  const stop = later.subscribe(() => calls++);
  later.putOff("a");
  later.putOff("a");
  later.bringBack("a");
  later.bringBack("a");
  assert.equal(calls, 2);
  stop();
  later.putOff("b");
  assert.equal(calls, 2);
  assert.equal(later.version(), 3);
});
