import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitFile } from "@pios/protocol";
import { fileTree, toggleFolder, type TreeRow } from "../src/git-tree.ts";

const f = (path: string, extra: Partial<GitFile> = {}): GitFile => ({ path, index: ".", work: "M", ...extra });

const shape = (rows: TreeRow[]): string[] =>
  rows.flatMap((r) => {
    const indent = "  ".repeat(r.depth);
    return r.kind === "folder" ? [`${indent}${r.label}/ (${r.count})`, ...shape(r.rows)] : [`${indent}${r.label}`];
  });

test("files sit indented under their folders, folders first", () => {
  const rows = fileTree([
    f("README.md"),
    f("packages/harness/index.ts"),
    f("packages/harness/test/ask-user.test.ts"),
    f("packages/protocol/src/questions.ts", { untracked: true }),
    f("plan.md"),
  ]);
  assert.deepEqual(shape(rows), [
    "packages/ (3)",
    "  harness/ (2)",
    "    test/ (1)",
    "      ask-user.test.ts",
    "    index.ts",
    "  protocol/src/ (1)",
    "    questions.ts",
    "README.md",
    "plan.md",
  ]);
});

test("a folder holding only one folder shares its row", () => {
  const rows = fileTree([f("apps/web/src/components/card.tsx"), f("apps/web/src/styles.css")]);
  assert.deepEqual(shape(rows), ["apps/web/src/ (2)", "  components/ (1)", "    card.tsx", "  styles.css"]);
  assert.equal(rows[0]!.kind === "folder" && rows[0]!.path, "apps/web/src");
  const inner = rows[0]!.kind === "folder" ? rows[0]!.rows[0]! : undefined;
  assert.equal(inner?.kind === "folder" && inner.path, "apps/web/src/components");
});

test("a closed folder keeps its row and count but hides what is inside", () => {
  const files = [f("a/one.ts"), f("a/b/two.ts"), f("c.ts")];
  const closed = toggleFolder(new Set(), "a");
  assert.deepEqual(shape(fileTree(files, closed)), ["a/ (2)", "c.ts"]);
  const top = fileTree(files, closed)[0]!;
  assert.equal(top.kind === "folder" && top.open, false);
  assert.deepEqual(shape(fileTree(files, toggleFolder(closed, "a"))), ["a/ (2)", "  b/ (1)", "    two.ts", "  one.ts", "c.ts"]);
});

test("a rename is placed by its new path and names the old one", () => {
  const rows = fileTree([f("src/new.ts", { index: "R", work: ".", from: "lib/old.ts" })]);
  assert.deepEqual(shape(rows), ["src/ (1)", "  lib/old.ts → new.ts"]);
});
