import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { untilde } from "./paths.ts";

/**
 * Fuzzy file lookup for the composer's `@` picker.
 *
 * The index is a flat list of paths relative to the session cwd. `git
 * ls-files` is preferred because it is the only cheap way to honour
 * `.gitignore`; a directory walk is the fallback, with a hardcoded skip list
 * so a stray `node_modules` cannot turn one keystroke into a minute of IO.
 */

export interface FileMatch {
  /** Relative to the session cwd, forward-slashed, ready to paste. */
  path: string;
  score: number;
}

/** Enough to cover a large repo without holding a pathological tree in memory. */
const MAX_INDEXED = 20_000;
const WALK_TIMEOUT_MS = 5_000;
const GIT_TIMEOUT_MS = 5_000;
const MAX_OUTPUT = 8 * 1024 * 1024;

/**
 * Typing `@src/co` is one request per keystroke, and the tree barely changes
 * between them; rebuilding per keystroke would be the whole cost of the
 * feature. Short enough that a file the agent just wrote shows up.
 */
const CACHE_TTL_MS = 5_000;
const cache = new Map<string, { at: number; files: Promise<string[]> }>();

/** Directories nobody searches in. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  ".next",
  ".cache",
  ".turbo",
  "vendor",
]);

export function invalidateFileIndex(cwd?: string): void {
  if (cwd) cache.delete(cwd);
  else cache.clear();
}

/** Ranked matches for a query; an empty query returns the head of the index. */
export async function searchFiles(cwd: string, query: string, limit = 30): Promise<FileMatch[]> {
  const files = await indexFiles(cwd);
  const needle = query.trim();
  if (!needle) return files.slice(0, limit).map((path) => ({ path, score: 0 }));
  return rank(files, needle).slice(0, limit);
}

/** Paths that match, best first. */
function rank(paths: string[], needle: string): FileMatch[] {
  const matches: FileMatch[] = [];
  for (const path of paths) {
    // A directory's trailing slash would hide its name from the scoring.
    const score = fuzzyScore(path.replace(/\/$/, ""), needle);
    if (score !== null) matches.push({ path, score });
  }
  // Score first, then shorter path, then alphabetical: a stable order matters
  // because the list is keyboard-navigable while it refreshes underneath.
  return matches.sort(
    (a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path),
  );
}

/**
 * What an `@` can name: files and directories, a directory with a trailing
 * slash. In the project they come from the index. A path that says where it
 * starts (`../`, `./`, `~/`, `/`) is read one directory at a time instead,
 * since nothing bounds a search of the whole machine.
 */
export async function searchPaths(cwd: string, query: string, limit = 30): Promise<string[]> {
  const split = query.lastIndexOf("/") + 1;
  const base = query.slice(0, split);
  const name = query.slice(split);
  // `..` and a lone `~` are the start of a path, not of a name.
  if (name === ".." || query === "~") return [`${query}/`];
  if (/^(\.{0,2}|~)\//.test(base) || base.includes("/../")) {
    return (await listPaths(resolve(cwd, untilde(base)), name)).slice(0, limit).map((entry) => base + entry);
  }

  const files = await indexFiles(cwd);
  const paths = [...directoriesOf(files), ...files];
  const inside = base ? paths.filter((path) => path.startsWith(base) && path !== base) : [];
  // What is in the directory named so far, then what the query finds anywhere:
  // `src/` is also how someone starts on `apps/web/src/`.
  const matches = [
    ...(name ? rank(inside.map((path) => path.slice(base.length)), name).map((match) => base + match.path) : byDepth(inside)),
    ...(query ? rank(paths, query).map((match) => match.path) : byDepth(paths)),
  ];
  return [...new Set(matches)].filter((path) => path !== base).slice(0, limit);
}

/** Every directory that holds one of the files, with a trailing slash. */
function directoriesOf(files: string[]): string[] {
  const found = new Set<string>();
  for (const file of files) {
    for (let at = file.lastIndexOf("/"); at > 0; at = file.lastIndexOf("/", at - 1)) {
      const directory = file.slice(0, at + 1);
      if (found.has(directory)) break;
      found.add(directory);
    }
  }
  return [...found];
}

/** Much faster than `localeCompare` on a whole index. */
const alphabetical = new Intl.Collator().compare;

/** Nearest first, and directories before the files beside them. */
function byDepth(paths: string[]): string[] {
  const depth = (path: string) => path.replace(/\/$/, "").split("/").length;
  return paths
    .map((path) => ({ path, depth: depth(path), file: path.endsWith("/") ? 0 : 1 }))
    .sort((a, b) => a.depth - b.depth || a.file - b.file || alphabetical(a.path, b.path))
    .map((entry) => entry.path);
}

/** One directory's entries that match, or none when it can't be read. */
async function listPaths(directory: string, name: string): Promise<string[]> {
  const dirents = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const entries = await Promise.all(
    dirents
      // Hidden by convention until a dot asks for them; a home is full of them.
      .filter((entry) => name.startsWith(".") || !entry.name.startsWith("."))
      .map(async (entry) => {
        const isDirectory = entry.isSymbolicLink()
          ? await stat(join(directory, entry.name)).then((target) => target.isDirectory(), () => false)
          : entry.isDirectory();
        return isDirectory ? `${entry.name}/` : entry.name;
      }),
  );
  return name ? rank(entries, name).map((match) => match.path) : byDepth(entries);
}

function indexFiles(cwd: string): Promise<string[]> {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.files;
  // The promise is cached, not its result, so concurrent keystrokes during a
  // cold build share one walk instead of racing several.
  const files = buildIndex(cwd);
  cache.set(cwd, { at: Date.now(), files });
  files.catch(() => cache.delete(cwd));
  return files;
}

async function buildIndex(cwd: string): Promise<string[]> {
  const tracked = await gitFiles(cwd);
  if (tracked) return tracked;
  return await walk(cwd);
}

/** Null when the directory is not a repository, or git is unavailable. */
function gitFiles(cwd: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotepath=false", "ls-files", "--cached", "--others", "--exclude-standard"],
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const files = stdout.split("\n").filter(Boolean).slice(0, MAX_INDEXED);
        resolve(files);
      },
    );
  });
}

async function walk(root: string): Promise<string[]> {
  const deadline = Date.now() + WALK_TIMEOUT_MS;
  const found: string[] = [];
  const queue = [root];

  while (queue.length > 0 && found.length < MAX_INDEXED && Date.now() < deadline) {
    const dir = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of dirents) {
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      const child = join(dir, entry.name);
      // Symlinks are not followed: a link back up the tree would make the
      // walk unbounded, and the target is reachable by its real path anyway.
      if (entry.isDirectory()) queue.push(child);
      else if (entry.isFile()) found.push(relative(root, child).split(sep).join("/"));
      if (found.length >= MAX_INDEXED) break;
    }
  }
  return found;
}

/**
 * Subsequence match, scored by how contiguous and how word-aligned it is.
 *
 * Null means no match at all. Matching runs over the whole relative path, so
 * `webcomp` finds `apps/web/src/components/...`, but the basename is weighted
 * because that is what someone is usually typing.
 */
export function fuzzyScore(path: string, query: string): number | null {
  const haystack = path.toLowerCase();
  const needle = query.toLowerCase();

  let score = 0;
  let at = 0;
  let previous = -1;
  for (const char of needle) {
    const found = haystack.indexOf(char, at);
    if (found === -1) return null;
    if (found === previous + 1) score += 6;
    // Start of a path segment or a word: the boundary someone aims at.
    const before = found > 0 ? haystack[found - 1]! : "/";
    if (/[/\-_. ]/.test(before)) score += 8;
    else if (found === 0) score += 8;
    score += 1;
    previous = found;
    at = found + 1;
  }

  const slash = haystack.lastIndexOf("/");
  // A run inside the basename is the strongest signal there is: it dominates
  // the per-character bonuses, which a long directory prefix can otherwise
  // accumulate more of than the file actually being looked for.
  if (haystack.indexOf(needle, slash + 1) !== -1) score += 60;
  else if (haystack.includes(needle)) score += 10;
  // Shallow, short paths win ties; deep ones are rarely what a short query meant.
  score -= Math.min(haystack.length, 120) / 12;
  return score;
}
