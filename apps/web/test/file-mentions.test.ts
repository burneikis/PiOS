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

  it("goes on into a directory, whose quotes don't end it", () => {
    const into = applyMention(typed, mention, "notes/");
    assert.equal(into.text, "look at @notes/, please");
    assert.equal(mentionAt(into.text, into.caret)?.query, "notes/");

    const quoted = applyMention(typed, mention, "~/My Docs/");
    assert.equal(quoted.text, 'look at @"~/My Docs/", please');
    const next = mentionAt(quoted.text, quoted.caret)!;
    assert.equal(next.query, "~/My Docs/");
    assert.equal(applyMention(quoted.text, next, "~/My Docs/plan.md").text, 'look at @"~/My Docs/plan.md" , please');
  });
});

describe("the @ being typed", () => {
  const query = (text: string, caret = text.length) => mentionAt(text, caret)?.query ?? null;

  it("starts at a word and ends at a space", () => {
    assert.equal(query("@"), "");
    assert.equal(query("see\n@../src/ma"), "../src/ma");
    assert.equal(query("@~/Code @/etc/ho"), "/etc/ho");
    assert.equal(query("node_modules @node_modules/@types/no"), "node_modules/@types/no");
    assert.equal(query("me@example.com"), null);
    assert.equal(query("@src/app.ts "), null);
  });

  it("holds spaces in quotes, until they close on a file", () => {
    assert.equal(query('read @"my no'), "my no");
    assert.equal(query('@"My Docs/"pl'), "My Docs/pl");
    assert.equal(query('@"my notes.txt"'), null);
    assert.equal(query('@"My Docs/" and @src'), "src");
    assert.equal(query('@"My Docs/" and'), null);
  });

  it("takes the closing quote with it when the caret is put back inside", () => {
    const text = 'read @"My Docs/" now';
    const mention = mentionAt(text, 'read @"My Docs/'.length)!;
    assert.equal(applyMention(text, mention, "My Docs/plan.md").text, 'read @"My Docs/plan.md"  now');
  });
});
