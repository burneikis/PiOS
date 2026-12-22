import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseMention, searchDirs, searchMentions } from "../src/file-mentions.ts";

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

const onPath = (name: string) => !spawnSync(name, ["--version"]).error;
/** The built-in matcher looks one level down, so nested matches need both. */
const hasFinders = (onPath("fd") || onPath("fdfind")) && onPath("fzf");

test("folders are found below home, by typed path, and hidden ones by their dot", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pios-dirs-"));
  for (const path of ["Code/site/src", "Code/api", "Documents", ".config/sway"]) mkdirSync(join(home, path), { recursive: true });
  writeFileSync(join(home, "Code", "site.txt"), "");
  const before = { HOME: process.env.HOME, PATH: process.env.PATH };
  const labels = async (query: string) => (await searchDirs(query, 10)).map((dir) => dir.label);
  try {
    process.env.HOME = home;
    await t.test("at any depth", { skip: !hasFinders && "needs fd and fzf" }, async () => {
      assert.deepEqual((await searchDirs("site", 10))[0], { path: join(home, "Code/site"), label: "~/Code/site" });
      assert.deepEqual(await labels(".conf"), ["~/.config", "~/.config/sway"]);
    });
    assert.deepEqual(await labels("sway"), []);
    assert.deepEqual(await labels("~/Code/"), ["~/Code", "~/Code/api", "~/Code/site"]);
    assert.deepEqual(await labels(`${home}/Code/ap`), ["~/Code/api"]);
    assert.deepEqual(await labels("~/nowhere/"), []);
    assert.equal((await labels("/"))[0], "/");
    process.env.PATH = "";
    assert.deepEqual(await labels("~/Code/st"), ["~/Code/site"]);
  } finally {
    Object.assign(process.env, before);
    rmSync(home, { recursive: true, force: true });
  }
});
