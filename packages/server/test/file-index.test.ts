import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fuzzyScore, invalidateFileIndex, searchFiles, searchPaths } from "../src/file-index.ts";

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pios-files-"));
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  invalidateFileIndex(dir);
  return dir;
}

test("a subsequence matches and a missing character does not", () => {
  assert.notEqual(fuzzyScore("apps/web/src/composer.tsx", "webcomp"), null);
  assert.equal(fuzzyScore("apps/web/src/composer.tsx", "zzz"), null);
});

test("a basename hit outranks a path-only hit", () => {
  const direct = fuzzyScore("src/composer.tsx", "composer")!;
  const indirect = fuzzyScore("composer/src/other-file.ts", "composer")!;
  assert.ok(direct > indirect, `${direct} !> ${indirect}`);
});

test("search walks a plain directory and skips noise", async () => {
  const dir = tree({
    "src/composer.tsx": "",
    "src/deep/notes.md": "",
    "node_modules/pkg/index.js": "",
    ".hidden/secret": "",
  });
  const paths = (await searchFiles(dir, "")).map((match) => match.path);
  assert.deepEqual(paths.sort(), ["src/composer.tsx", "src/deep/notes.md"]);
  rmSync(dir, { recursive: true, force: true });
});

test("search ranks the intended file first and honours the limit", async () => {
  const dir = tree({
    "src/composer.tsx": "",
    "src/compose-helpers.ts": "",
    "docs/composition.md": "",
  });
  const matches = await searchFiles(dir, "composer", 2);
  assert.equal(matches[0]!.path, "src/composer.tsx");
  assert.ok(matches.length <= 2);
  rmSync(dir, { recursive: true, force: true });
});

test("a repository listing respects gitignore", async () => {
  const dir = tree({ "kept.ts": "", "ignored.log": "", ".gitignore": "*.log\n" });
  execFileSync("git", ["init", "--quiet"], { cwd: dir, stdio: "ignore" });
  invalidateFileIndex(dir);

  const paths = (await searchFiles(dir, "")).map((match) => match.path);
  assert.ok(paths.includes("kept.ts"));
  assert.ok(!paths.includes("ignored.log"));
  rmSync(dir, { recursive: true, force: true });
});

test("a mention finds directories as well as files, the project's top level first", async () => {
  const dir = tree({ "apps/web/src/composer.tsx": "", "docs/guide.md": "", "readme.md": "" });
  assert.deepEqual((await searchPaths(dir, "")).slice(0, 4), ["apps/", "docs/", "readme.md", "apps/web/"]);
  assert.equal((await searchPaths(dir, "doc"))[0], "docs/");
  assert.equal((await searchPaths(dir, "web"))[0], "apps/web/");
  assert.ok((await searchFiles(dir, "")).every((match) => !match.path.endsWith("/")), "a file search still finds files only");
  rmSync(dir, { recursive: true, force: true });
});

test("a mention goes into the directory named so far, then looks anywhere", async () => {
  const dir = tree({ "src/main.ts": "", "src/lib/util.ts": "", "apps/web/src/menu.ts": "" });
  assert.deepEqual((await searchPaths(dir, "src/")).slice(0, 3), ["src/lib/", "src/main.ts", "src/lib/util.ts"]);
  assert.deepEqual(await searchPaths(dir, "src/m"), ["src/main.ts", "apps/web/src/menu.ts"]);
  rmSync(dir, { recursive: true, force: true });
});

test("a mention outside the project is read one directory at a time", async () => {
  const dir = tree({
    "home/Code/app/main.ts": "",
    "home/Code/other/deep/notes.md": "",
    "home/My Docs/plan.md": "",
    "home/.config/x": "",
    "home/todo.txt": "",
  });
  const project = join(dir, "home/Code/app");
  symlinkSync(join(dir, "home/My Docs"), join(dir, "home/Code/docs"));
  const realHome = process.env.HOME;
  process.env.HOME = join(dir, "home");
  try {
    assert.deepEqual(await searchPaths(project, "~"), ["~/"]);
    assert.deepEqual(await searchPaths(project, "~/"), ["~/Code/", "~/My Docs/", "~/todo.txt"]);
    assert.deepEqual(await searchPaths(project, "~/.c"), ["~/.config/"]);
    assert.deepEqual(await searchPaths(project, "~/My Docs/pl"), ["~/My Docs/plan.md"]);
    assert.deepEqual(await searchPaths(project, ".."), ["../"]);
    assert.deepEqual(await searchPaths(project, "../"), ["../app/", "../docs/", "../other/"], "a link to a directory is one");
    assert.deepEqual(await searchPaths(project, "../.."), ["../../"]);
    assert.deepEqual(await searchPaths(project, "../../to"), ["../../todo.txt"]);
    assert.deepEqual(await searchPaths(project, "./"), ["./main.ts"]);
    assert.deepEqual(await searchPaths(project, `${dir}/ho`), [`${dir}/home/`]);
    assert.deepEqual(await searchPaths(project, "~/nowhere/"), []);
  } finally {
    process.env.HOME = realHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
