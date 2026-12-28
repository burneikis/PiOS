import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyMention, mentionAt } from "../src/components/file-mentions.ts";

describe("a file picked for an @", () => {
  const typed = "look at @no, please";
  const mention = mentionAt(typed, "look at @no".length)!;

  it("takes the token's place, with the caret after it", () => {
    const { text, caret } = applyMention(typed, mention, "notes.txt");
    assert.equal(text, "look at @notes.txt , please");
    assert.equal(text.slice(0, caret), "look at @notes.txt ");
  });

  it("puts the caret after the quotes a path with a space gets", () => {
    const { text, caret } = applyMention(typed, mention, "my notes.txt");
    assert.equal(text, 'look at @"my notes.txt" , please');
    assert.equal(text.slice(0, caret), 'look at @"my notes.txt" ');
  });
});
