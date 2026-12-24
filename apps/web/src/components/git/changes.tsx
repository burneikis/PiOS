import { useState } from "react";
import { summarise, type Git } from "../../git.ts";
import { fileTree, toggleFolder } from "../../git-tree.ts";
import type { GitRun } from "../git-view.tsx";
import { MinusIcon, PlusIcon, TrashIcon } from "../icons.tsx";
import { Empty, FileRow, FolderRow, GitSection, IconButton } from "./parts.tsx";

/**
 * Folders folded in each list, kept outside the tab so opening a diff and
 * coming back does not unfold them all again.
 */
const folded = { staged: new Set<string>(), changed: new Set<string>() };

/** A commit being written, held by the view so a diff or a tab switch keeps it. */
export interface CommitDraft {
  message: string;
  amend: boolean;
}

/**
 * The working tree: what is staged, what is not, and the commit that ends it.
 *
 * The message field sits above the file list because it is what the commit
 * button acts on, and a long list must not push the two apart.
 */
export function ChangesTab({ git, run, draft, onDraft, onOpenDiff }: {
  git: Git;
  run: GitRun;
  draft: CommitDraft;
  onDraft: (draft: CommitDraft) => void;
  onOpenDiff: (path: string, staged: boolean) => void;
}) {
  const status = git.status;
  const { message, amend } = draft;
  const [closed, setClosed] = useState(folded);

  if (!status) return null;

  const fold = (list: "staged" | "changed", path: string) => {
    const next = { ...closed, [list]: toggleFolder(closed[list], path) };
    folded.staged = next.staged;
    folded.changed = next.changed;
    setClosed(next);
  };

  const staged = status.files.filter((f) => f.index !== "." && !f.unmerged);
  const changed = status.files.filter((f) => f.index === "." || f.unmerged);
  const canCommit = (status.staged > 0 || amend) && (message.trim().length > 0 || amend);

  // The message survives a failed commit: it is the only copy of it.
  async function commit() {
    if (!(await run({ type: "commit", message, amend }))) return;
    onDraft({ message: "", amend: false });
  }

  return (
    <>
      <div className="git-commit">
        <textarea
          className="git-message"
          rows={2}
          value={message}
          placeholder={amend ? "Amend message (blank keeps the old one)" : "Commit message"}
          onChange={(event) => onDraft({ message: event.target.value, amend })}
        />
        <div className="row spread git-commit-row">
          <label className="check">
            <input
              type="checkbox"
              checked={amend}
              onChange={(event) => onDraft({ message, amend: event.target.checked })}
            />
            Amend
          </label>
          <span className="row">
            <button
              type="button"
              disabled={git.busy || status.staged + status.unstaged + status.untracked === 0}
              onClick={() => void run({ type: "stage_all" })}
            >
              Stage all
            </button>
            <button
              type="button"
              className="primary"
              disabled={git.busy || !canCommit}
              onClick={() => void commit()}
            >
              {git.pending === "commit" ? "Committing…" : "Commit"}
            </button>
          </span>
        </div>
      </div>

      <div className="scroll-y">
        <p className="muted git-summary line">{summarise(status)}</p>

        <GitSection
          title={`Staged (${staged.length})`}
          action={
            staged.length > 0 ? (
              <button type="button" className="link" disabled={git.busy} onClick={() => void run({ type: "unstage_all" })}>
                Unstage all
              </button>
            ) : null
          }
        >
          {staged.length === 0 ? <Empty>Nothing staged.</Empty> : null}
          {fileTree(staged, closed.staged).map((row) => row.kind === "folder" ? (
            <FolderRow key={`staged:${row.key}`} label={row.label} depth={row.depth} count={row.count} open={row.open} onToggle={() => fold("staged", row.path)} />
          ) : (
            <FileRow
              key={`staged:${row.key}`}
              file={row.file}
              label={row.label}
              depth={row.depth}
              onSelect={() => onOpenDiff(row.file.path, true)}
              controls={
                <IconButton
                  label={`unstage ${row.file.path}`}
                  disabled={git.busy}
                  onClick={() => void run({ type: "unstage", paths: [row.file.path] })}
                >
                  <MinusIcon />
                </IconButton>
              }
            />
          ))}
        </GitSection>

        <GitSection
          title={`Changes (${changed.length})`}
          action={
            // Git refuses to stash mid-merge, and offering it during one would
            // only produce an error the user cannot act on.
            changed.length > 0 && !status.operation ? (
              <button type="button" className="link" disabled={git.busy} onClick={() => void run({ type: "stash" })}>
                Stash all
              </button>
            ) : null
          }
        >
          {changed.length === 0 ? <Empty>Working tree clean.</Empty> : null}
          {fileTree(changed, closed.changed).map((row) => row.kind === "folder" ? (
            <FolderRow key={`changed:${row.key}`} label={row.label} depth={row.depth} count={row.count} open={row.open} onToggle={() => fold("changed", row.path)} />
          ) : (
            <FileRow
              key={`changed:${row.key}`}
              file={row.file}
              label={row.label}
              depth={row.depth}
              onSelect={() => onOpenDiff(row.file.path, false)}
              controls={
                <>
                  {row.file.unmerged ? null : (
                    <IconButton
                      label={`discard ${row.file.path}`}
                      danger
                      disabled={git.busy}
                      onClick={() => void run({ type: "discard", paths: [row.file.path] })}
                    >
                      <TrashIcon />
                    </IconButton>
                  )}
                  <IconButton
                    label={`stage ${row.file.path}`}
                    disabled={git.busy}
                    onClick={() => void run({ type: "stage", paths: [row.file.path] })}
                  >
                    <PlusIcon />
                  </IconButton>
                </>
              }
            />
          ))}
        </GitSection>

        {status.truncated ? (
          <Empty>Too many changes to list; the counts above are exact.</Empty>
        ) : null}
      </div>
    </>
  );
}
