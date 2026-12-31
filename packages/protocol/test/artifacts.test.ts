import { test } from "node:test";
import assert from "node:assert/strict";
import { artifactKind, parseSessionResult, sessionResultMessage, shownArtifact, type ArtifactRef } from "../src/index.ts";

const ref: ArtifactRef = { id: "a1b2c3d4", version: 2, title: "Checkout", name: "checkout.html", kind: "page", bytes: 1200 };

test("a file's name says how it is shown", () => {
  const kinds = ["plan.md", "page.HTML", "logo.svg", "shot.jpeg", "fix.patch", "main.rs", "Makefile"].map(artifactKind);
  assert.deepEqual(kinds, ["markdown", "page", "page", "image", "diff", "text", "text"]);
});

test("a card is read from the call's details, and only from ones that say enough", () => {
  assert.deepEqual(shownArtifact({ content: [], details: { artifact: ref } }), ref);
  assert.equal(shownArtifact({ content: [], details: { artifact: { id: "a1b2c3d4" } } }), null);
  assert.equal(shownArtifact({ content: [] }), null);
  assert.equal(shownArtifact({ details: { artifact: { ...ref, kind: "hologram" } } })?.kind, "text", "a newer kind opens as text");
});

test("an answer carries what was made, whatever its title holds", () => {
  const artifacts = [{ ...ref, title: 'The "new" <checkout> & cart' }, { ...ref, id: "ffff0000", kind: "markdown" as const, name: "plan.md" }];
  const result = { handle: "s1", name: "design", status: "done" as const, duration: "6m 10s", answer: "Two mockups." };
  const message = sessionResultMessage({ ...result, artifacts, headline: "Session s1 finished." });
  const parsed = parseSessionResult(message)!;
  assert.equal(parsed.answer, "Two mockups.");
  assert.deepEqual(parsed.artifacts?.map((a) => [a.id, a.title]), [["a1b2c3d4", 'The "new"  checkout  & cart'], ["ffff0000", "Checkout"]]);
  assert.equal(parseSessionResult(sessionResultMessage({ ...result, headline: "Done." }))!.artifacts, undefined);
  assert.equal(parseSessionResult(message.replace(/artifacts="[^"]*"/, 'artifacts="[oops"'))!.artifacts, undefined, "one it can't read costs the row, not the card");
});
