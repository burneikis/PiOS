import { test } from "node:test";
import assert from "node:assert/strict";
import { answerText, decodeAnswers, encodeAnswers, encodeQuestions, isAnswered, questionsOf } from "../src/index.ts";

const card = (placeholder?: string) => ({ method: "input" as const, placeholder });

test("questions ride in an input's placeholder and come back out", () => {
  const questions = [{ question: "Which store?", options: ["Redis", "SQLite"] }, { question: "Platforms?", options: ["macOS", "Linux"], multi: true }, { question: "Anything else?" }];
  assert.deepEqual(questionsOf(card(encodeQuestions(questions))), questions);
});

test("any other dialog is not a question card", () => {
  assert.equal(questionsOf(card("type here")), null);
  assert.equal(questionsOf(card()), null);
  assert.equal(questionsOf({ method: "select", placeholder: encodeQuestions([{ question: "x" }]) }), null);
  assert.equal(questionsOf(card("pios-questions:{not json")), null);
  assert.equal(questionsOf(card(encodeQuestions([]))), null);
});

test("blank options are dropped and at most five questions are kept", () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ question: `q${i}`, options: ["a", " "] }));
  const read = questionsOf(card(encodeQuestions(many)))!;
  assert.equal(read.length, 5);
  assert.deepEqual(read[0], { question: "q0", options: ["a"] });
});

test("answers round trip, and an empty one reads as skipped", () => {
  const value = encodeAnswers([{ picks: ["Redis"] }, { picks: ["macOS"], text: " FreeBSD " }, { picks: [], text: "  " }, null]);
  assert.deepEqual(decodeAnswers(value), [{ picks: ["Redis"] }, { picks: ["macOS"], text: "FreeBSD" }, null, null]);
});

test("plain typed text is not card answers", () => {
  assert.equal(decodeAnswers("Redis, and macOS"), null);
  assert.equal(decodeAnswers("pios-answers:[oops"), null);
});

test("an answer reads as one line", () => {
  assert.equal(answerText({ picks: ["macOS", "Linux"], text: "FreeBSD" }), 'macOS, Linux, Other: "FreeBSD"');
  assert.equal(answerText({ picks: [], text: "in memory" }), '"in memory"');
  assert.equal(answerText(null), null);
  assert.equal(isAnswered({ picks: [] }), false);
});
