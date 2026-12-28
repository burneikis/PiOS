import { test } from "node:test";
import assert from "node:assert/strict";
import type { ToolExecution } from "@pios/protocol";
import { framedPage, newestShown, tappedLink } from "../src/artifacts.ts";

test("only a plain web address counts as a tapped link", () => {
  assert.equal(tappedLink({ artifactLink: "https://example.com/a?b=1" }), "https://example.com/a?b=1");
  for (const href of ["javascript:alert(1)", "file:///etc/passwd", "pios://x", "https://bank.example@evil.example/", "nonsense", `https://a.example/${"x".repeat(3000)}`, 7]) {
    assert.equal(tappedLink({ artifactLink: href }), null, String(href).slice(0, 40));
  }
  for (const data of [null, undefined, "https://example.com", { type: "link" }]) assert.equal(tappedLink(data), null);
});

test("a newer version shown in the chat is noticed, and another artifact's is not", () => {
  const shown = (id: string, version: number): ToolExecution => ({
    toolCallId: `${id}${version}`,
    toolName: "artifact",
    args: {},
    isError: false,
    status: "done",
    result: { details: { artifact: { id, version, title: "t", name: "t.md", kind: "markdown", bytes: 1 } } },
  });
  assert.equal(newestShown([shown("a", 1), shown("b", 9), shown("a", 3), shown("a", 2)], "a"), 3);
  assert.equal(newestShown([], "a"), 0);
});

test("a drawing gets a page round it, and a page is left as it is", () => {
  assert.equal(framedPage("m.html", "<p>hi"), "<p>hi");
  assert.match(framedPage("logo.svg", "<svg></svg>"), /^<!doctype html>.*<svg><\/svg>$/);
});
