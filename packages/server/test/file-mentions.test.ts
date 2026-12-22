import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseMention, searchMentions } from "../src/file-mentions.ts";

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "pios-mentions-"));
  for (const path of ["app/src/index.ts", "app/src/other.ts", "lib/notes.md"]) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), "");
  }
  return dir;
}

test("a query splits into where to look and what to match", () => {
  assert.deepEqual(parseMention("inx", "/p"), { dir: "/p", name: "inx", prefix: "" });
  assert.deepEqual(parseMention("src/inx", "/p"), { dir: "/p/src", name: "inx", prefix: "src/" });
  assert.deepEqual(parseMention("../q/", "/p/a"), { dir: "/p/q", name: "", prefix: "../q/" });
  assert.deepEqual(parseMention("~/Code/x", "/p"), { dir: join(homedir(), "Code"), name: "x", prefix: "~/Code/" });
  assert.deepEqual(parseMention("~", "/p"), { dir: homedir(), name: "", prefix: "~/" });
  assert.deepEqual(parseMention("/etc/h", "/p"), { dir: "/etc", name: "h", prefix: "/etc/" });
});

test("letters need not be next to each other, with fzf or without", async () => {
  const dir = project();
  const path = process.env.PATH;
  const home = process.env.HOME;
  try {
    assert.equal((await searchMentions(dir, "inxts", 10))[0], "app/src/index.ts");
    process.env.PATH = "";
    process.env.HOME = dir;
    assert.equal((await searchMentions(dir, "inxts", 10))[0], "app/src/index.ts");
  } finally {
    process.env.PATH = path;
    process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty name lists one level, and a directory can be walked into", async () => {
  const dir = project();
  try {
    assert.deepEqual(await searchMentions(dir, "", 10), ["app/", "lib/"]);
    assert.deepEqual(await searchMentions(dir, "app/src/", 10), ["app/src/index.ts", "app/src/other.ts"]);
    assert.deepEqual(await searchMentions(join(dir, "lib"), "../app/", 10), ["../app/src/"]);
    assert.deepEqual(await searchMentions(dir, "nowhere/", 10), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
