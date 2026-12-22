import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fuzzyScore, searchFiles } from "./file-index.ts";

/**
 * Paths for an `@` being typed, matched the way pi-fzfp does in pi's own TUI:
 * fd lists, `fzf --filter` ranks, and `~/`, `/` and `../` reach outside the
 * project. Only names are returned, and only to a device that could open a
 * shell and list them itself.
 *
 * Without fd or fzf on the machine the built-in matcher answers instead.
 */

const LIST_TIMEOUT_MS = 5_000;
/** Short enough that a file the agent just wrote shows up. */
const CACHE_TTL_MS = 5_000;
const cache = new Map<string, { at: number; paths: Promise<string[]> }>();

export interface MentionQuery {
  /** Where to look. */
  dir: string;
  /** What to match below it; empty lists the directory itself. */
  name: string;
  /** What was typed before `name`, kept as typed in the completion. */
  prefix: string;
}

export function parseMention(query: string, cwd: string): MentionQuery {
  if (query === "~") return { dir: homedir(), name: "", prefix: "~/" };
  const slash = query.lastIndexOf("/");
  if (slash === -1) return { dir: cwd, name: query, prefix: "" };
  const prefix = query.slice(0, slash + 1);
  const dir = prefix.startsWith("~/")
    ? resolve(homedir(), prefix.slice(2))
    : resolve(cwd, prefix);
  return { dir, name: query.slice(slash + 1), prefix };
}

/** Best match first; directories end in a slash. */
export async function searchMentions(cwd: string, query: string, limit: number): Promise<string[]> {
  const { dir, name, prefix } = parseMention(query, cwd);
  const ignored = ignorePatterns();
  if (!name) return (await children(dir, ignored)).slice(0, limit).map((path) => prefix + path);

  const fd = findBinary(["fd", "fdfind"]);
  const fzf = findBinary(["fzf"]);
  if (!fd || !fzf) return (await searchFiles(dir, name, limit)).map((match) => prefix + match.path);

  const matches = await run(fzf, ["--filter", name], (await listTree(fd, dir, ignored)).join("\n"));
  return matches.slice(0, limit).map((path) => prefix + path);
}

export interface FoundDir {
  path: string;
  /** With `~` for this machine's home, which a remote client can't know. */
  label: string;
}

/**
 * Folders to start a session in: below home for a plain query, or below
 * whatever folder a typed path (`~/x/`, `/x/`) names, that one included.
 * Hidden ones only when asked for by their dot.
 */
export async function searchDirs(query: string, limit: number): Promise<FoundDir[]> {
  const { dir, name } = parseMention(query, homedir());
  const ignored = ignorePatterns();
  const found = name ? await dirsBelow(dir, name, ignored) : await childDirs(dir, ignored);
  if (query && !name && (await isDir(dir))) found.unshift("");
  return found.slice(0, limit).map((below) => {
    const path = join(dir, below).replace(/(.)\/$/, "$1");
    return { path, label: tilde(path) };
  });
}

async function dirsBelow(dir: string, name: string, ignored: string[]): Promise<string[]> {
  const fd = findBinary(["fd", "fdfind"]);
  const fzf = findBinary(["fzf"]);
  if (fd && fzf) {
    const dirs = (await listTree(fd, dir, ignored, name.startsWith(".") ? "hidden dirs" : "dirs")).map(unslash);
    return run(fzf, ["--filter", name], dirs.join("\n"));
  }
  // One level: walking a home directory by hand would take too long.
  const scored = (await childDirs(dir, ignored)).map((child) => ({ child, score: fuzzyScore(child, name) }));
  return scored
    .filter((match) => match.score !== null)
    .sort((a, b) => b.score! - a.score!)
    .map((match) => match.child);
}

async function childDirs(dir: string, ignored: string[]): Promise<string[]> {
  return (await children(dir, ignored)).filter((path) => path.endsWith("/")).map(unslash);
}

const unslash = (path: string) => path.replace(/\/$/, "");

async function isDir(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isDirectory(), () => false);
}

function tilde(path: string): string {
  const home = homedir();
  if (path === home) return "~";
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

const TREE_ARGS = {
  all: ["--type", "f", "--type", "d", "--hidden"],
  dirs: ["--type", "d"],
  "hidden dirs": ["--type", "d", "--hidden"],
};

function listTree(fd: string, dir: string, ignored: string[], what: keyof typeof TREE_ARGS = "all"): Promise<string[]> {
  const key = `${what}:${dir}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.paths;
  const excludes = [".git", ...ignored].flatMap((pattern) => ["--exclude", pattern]);
  const paths = run(fd, ["--base-directory", dir, ...TREE_ARGS[what], ...excludes]);
  cache.set(key, { at: Date.now(), paths });
  return paths;
}

/** One level only: `@~/` must not walk a whole home directory. */
async function children(dir: string, ignored: string[]): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.name !== ".git" && !ignored.includes(entry.name))
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort((a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || a.localeCompare(b));
  } catch {
    return [];
  }
}

/** pi-fzfp's own ignore file, so both pickers hide the same things. */
function ignorePatterns(): string[] {
  try {
    return readFileSync(join(homedir(), ".pi", "agent", ".fzfpignore"), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
  } catch {
    return [];
  }
}

/** PATH, then where pi keeps the copies it downloads. */
function findBinary(names: string[]): string | undefined {
  const dirs = [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), join(homedir(), ".pi", "agent", "bin")];
  return names.flatMap((name) => dirs.map((dir) => join(dir, name))).find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Output lines. A tool that runs out of time gives what it had found. */
function run(command: string, args: string[], input?: string): Promise<string[]> {
  return new Promise((done) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], timeout: LIST_TIMEOUT_MS });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    // fzf may stop reading early; a failed spawn has no stdin to write to.
    child.stdin.on("error", () => undefined);
    child.on("error", () => done([]));
    child.on("close", () => done(Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean)));
    child.stdin.end(input);
  });
}
