import { test } from "node:test";
import assert from "node:assert/strict";
import { answeredCount, emptyDraft, finalAnswers, pickOption, QuestionDrafts, typeAnswer } from "../src/question-drafts.ts";

const store = { question: "Which store?", options: ["Redis", "SQLite"] };
const platforms = { question: "Which platforms?", options: ["macOS", "Linux", "iOS", "Android"], multi: true };

test("a single choice keeps one pick, and typing your own replaces it", () => {
  let d = pickOption(emptyDraft(2), store, 0, "Redis");
  d = pickOption(d, store, 0, "SQLite");
  assert.deepEqual(d.answers[0], { picks: ["SQLite"] });
  d = typeAnswer(d, store, 0, "in memory");
  assert.deepEqual(d.answers[0], { picks: [], text: "in memory" });
  d = pickOption(d, store, 0, "Redis");
  assert.deepEqual(d.answers[0], { picks: ["Redis"] });
});

test("a multi choice takes any number of picks and a typed one beside them", () => {
  let d = emptyDraft(2);
  for (const p of ["macOS", "Linux", "iOS", "Android"]) d = pickOption(d, platforms, 1, p);
  d = pickOption(d, platforms, 1, "Linux");
  d = typeAnswer(d, platforms, 1, "FreeBSD");
  assert.deepEqual(d.answers[1], { picks: ["macOS", "iOS", "Android"], text: "FreeBSD" });
});

test("only answered questions count, and the rest go as skipped", () => {
  let d = typeAnswer(emptyDraft(3), store, 0, "  ");
  d = pickOption(d, platforms, 1, "macOS");
  assert.equal(answeredCount(d), 1);
  assert.deepEqual(finalAnswers(d), [null, { picks: ["macOS"] }, null]);
});

test("drafts outlive the card and are dropped once sent", () => {
  const drafts = new QuestionDrafts();
  let heard = 0;
  drafts.subscribe(() => heard++);
  drafts.set("q", { step: 2, answers: [null] });
  assert.equal(drafts.get("q", 1).step, 2);
  drafts.forget("q");
  assert.equal(drafts.get("q", 1).step, 0);
  assert.equal(heard, 2);
});
