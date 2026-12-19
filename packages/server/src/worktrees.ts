import { existsSync, mkdirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { checkRef, git, GitError, repoRoot } from "./git.ts";

export interface Workspace {
  /** Where pi runs: the folder itself, or the same folder inside a worktree. */
  cwd: string;
  branch: string | null;
  worktreePath: string | null;
}

/**
 * Picks the folder a new session runs in.
 *
 * Another branch never switches the folder's own checkout, which may be in
 * use by an editor or another session: it gets a worktree instead. A new
 * branch starts from the current HEAD.
 */
export async function prepareWorkspace(options: {
  cwd: string;
  branch?: string;
  worktree: boolean;
  shortId: string;
  worktreesRoot: string;
}): Promise<Workspace> {
  const root = await repoRoot(options.cwd);
  if (!root) {
    if (options.worktree || options.branch) throw new GitError(`${options.cwd} is not a git repository`);
    return { cwd: options.cwd, branch: null, worktreePath: null };
  }
  const current = await currentBranch(root);
  const wanted = options.branch?.trim() || null;
  if (!options.worktree && (!wanted || wanted === current)) {
    return { cwd: options.cwd, branch: current, worktreePath: null };
  }

  const branch = checkRef(wanted ?? `picode/${options.shortId}`);
  // Short ids can collide; a second worktree must never land in the first.
  let path = join(options.worktreesRoot, basename(root), options.shortId);
  for (let n = 2; existsSync(path); n++) path = join(options.worktreesRoot, basename(root), `${options.shortId}-${n}`);
  mkdirSync(join(options.worktreesRoot, basename(root)), { recursive: true, mode: 0o700 });
  const args = (await branchExists(root, branch))
    ? ["worktree", "add", path, branch]
    : ["worktree", "add", "-b", branch, path, "HEAD"];
  await git(root, args);
  // A session started in a subfolder keeps that subfolder in the worktree.
  return { cwd: join(path, relative(root, options.cwd)), branch, worktreePath: path };
}

export async function currentBranch(cwd: string): Promise<string | null> {
  try {
    const name = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    return name && name !== "HEAD" ? name : null;
  } catch {
    return null;
  }
}

async function branchExists(root: string, branch: string): Promise<boolean> {
  try {
    await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}
