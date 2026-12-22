import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_PANEL_LAYOUT } from "@pios/protocol";
import { MetadataStore, layoutOrDefault } from "../src/metadata.ts";
import { DEFAULT_MODES_TOML, loadModes } from "../src/modes.ts";
import { listenUnix } from "../src/unix-socket.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "picode-unit-"));

test("modes: defaults are written on first start and match the spec", () => {
  const path = join(tmp(), "modes.toml");
  const { modes } = loadModes(path, "/h/index.ts");
  assert.equal(readFileSync(path, "utf8"), DEFAULT_MODES_TOML);
  assert.deepEqual(modes.full, { args: ["-e", "/h/index.ts"], ephemeral: false });
  assert.deepEqual(modes.plain, { args: [], ephemeral: false });
  assert.deepEqual(modes.bare, {
    args: ["--no-tools", "--no-skills", "--no-extensions", "--no-context-files", "--no-session"],
    ephemeral: true,
  });
});

test("modes: a user's file overrides one mode and keeps the rest", () => {
  const path = join(tmp(), "modes.toml");
  writeFileSync(path, '[plain]\nflags = ["--no-context-files"]\n');
  const { modes, warning } = loadModes(path, "/h/index.ts");
  assert.equal(warning, undefined);
  assert.deepEqual(modes.plain.args, ["--no-context-files"]);
  assert.deepEqual(modes.full.args, ["-e", "/h/index.ts"]);
});

test("modes: a broken file keeps every default and says why", () => {
  const path = join(tmp(), "modes.toml");
  writeFileSync(path, "[full]\nflags = 3\n");
  const { modes, warning } = loadModes(path, "/h/index.ts");
  assert.match(warning ?? "", /flags must be a list/);
  assert.deepEqual(modes.full.args, ["-e", "/h/index.ts"]);
});

test("metadata: a fresh store is at the latest schema and round-trips a row", () => {
  let now = 1000;
  const store = new MetadataStore(join(tmp(), "picode.db"), { now: () => now });
  assert.equal(store.version, 5);
  store.create({ id: "a", origin: "alex", mode: "full", cwd: "/p", branch: "main", trusted: true });
  now = 2000;
  store.settled("a");
  store.setPanelLayout("a", { ...DEFAULT_PANEL_LAYOUT, active: "terminal" });
  const row = store.get("a")!;
  assert.equal(row.lastSettledAt, 2000);
  assert.equal(row.trusted, true);
  assert.equal(layoutOrDefault(row).active, "terminal");
  store.setUnread("a", true);
  store.seen("a", 3000);
  assert.equal(store.get("a")!.unread, false);
  assert.equal(store.get("a")!.done, true, "seen is not resolved");
  store.resolve("a");
  assert.equal(store.get("a")!.done, false);
  store.close();
});

test("metadata: a v1 database migrates forward without losing rows", () => {
  const path = join(tmp(), "picode.db");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, origin TEXT NOT NULL, parent_id TEXT, mode TEXT NOT NULL,
    worktree_path TEXT, unread INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, last_settled_at INTEGER,
    last_seen_at INTEGER, panel_layout TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO sessions (id, origin, mode, archived, panel_layout, created_at, updated_at) VALUES ('old', 'alex', 'plain', 1, 'not json', 1, 1);
    INSERT INTO sessions (id, origin, mode, last_settled_at, last_seen_at, created_at, updated_at)
      VALUES ('seen', 'alex', 'plain', 5, 6, 1, 1), ('unseen', 'alex', 'plain', 6, 5, 1, 1);
    PRAGMA user_version = 1;`);
  db.close();
  const store = new MetadataStore(path);
  assert.equal(store.version, 5);
  const row = store.get("old")!;
  assert.equal(row.archived, true);
  assert.equal(row.cwd, null);
  assert.deepEqual(["seen", "unseen"].map((id) => store.get(id)!.done), [false, true]);
  // A layout that no longer parses falls back rather than breaking the open.
  assert.deepEqual(layoutOrDefault(row), DEFAULT_PANEL_LAYOUT);
  store.close();
});

test("metadata: a database from a newer daemon is refused", () => {
  const path = join(tmp(), "picode.db");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 99");
  db.close();
  assert.throws(() => new MetadataStore(path), /newer than this daemon/);
});

test("socket: a stale file at the path is replaced", async () => {
  const path = join(tmp(), "run", "picode.sock");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "left over");
  const server = await listenUnix(path, () => {});
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
