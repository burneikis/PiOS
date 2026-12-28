import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { git, GitError } from "./git.ts";
import { slug } from "./pilot.ts";

/**
 * Git worktrees for tasks: a second checkout of a repository on a branch of
 * its own, so work in one can't disturb the files of another.
 *
 * They live in the daemon's own directory rather than in or beside the
 * repository, where they would show up as untracked files or strange
 * neighbours. Nothing here removes one: it may hold work not committed yet.
 */
export class Worktrees {
  readonly dir: string;
  /** One at a time: two tasks asking for the same new branch should share it. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.dir = dir;
  }

  /** The folder to work in on a branch: the worktree that has it checked out, or a new one. */
  async open(folder: string, branch: string): Promise<{ cwd: string; branch: string } | { error: string }> {
    const mine = this.last.then(() => this.make(folder, branch.trim()));
    this.last = mine.catch(() => {});
    try {
      return { cwd: await mine, branch: branch.trim() };
    } catch (error) {
      if (error instanceof GitError) return { error: `No worktree for "${branch.trim()}": ${error.message}` };
      throw error;
    }
  }

  private async make(folder: string, branch: string): Promise<string> {
    const top = (await git(folder, ["rev-parse", "--show-toplevel"])).trim();
    // A folder inside the repository stays that folder in the worktree.
    const inside = (await git(folder, ["rev-parse", "--show-prefix"])).trim().replace(/\/$/, "");
    if (branch.startsWith("-")) throw new GitError("that is not a branch name");
    await git(top, ["check-ref-format", "--branch", branch]);

    const known = await checkouts(top);
    const existing = known.find((tree) => tree.branch === branch);
    if (existing && existsSync(existing.path)) return join(existing.path, inside);
    // Its folder is gone, and git would refuse the branch as still in use.
    if (existing) await git(top, ["worktree", "prune"]);

    const main = known[0]?.path ?? top;
    const base = join(this.dir, `${slug(basename(main)) || "repo"}-${slug(branch) || "branch"}`);
    let path = base;
    for (let n = 2; existsSync(path); n++) path = `${base}-${n}`;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const refs = await git(top, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`, `refs/remotes/*/${branch}`]);
    // For a branch only a remote has, git makes the local one that tracks it.
    await git(top, refs.trim() ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path], { slow: true });
    return join(path, inside);
  }
}

/** Every checkout of a repository, the main one first. */
async function checkouts(top: string): Promise<{ path: string; branch?: string }[]> {
  const text = await git(top, ["worktree", "list", "--porcelain"]);
  return text
    .split("\n\n")
    .filter((block) => block.trim())
    .map((block) => ({
      path: /^worktree (.*)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.*)$/m.exec(block)?.[1],
    }));
}
