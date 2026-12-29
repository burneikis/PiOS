import { useEffect, useState, type ReactNode } from "react";
import type { GitFile } from "@pios/protocol";
import { messageOf } from "../../format.ts";
import { fileMark, patchLines } from "../../git.ts";
import { ChevronRightIcon, FolderIcon } from "../icons.tsx";
import { SkeletonLines, SkeletonRows } from "../ui.tsx";

/** Pieces shared by the git view's tabs. Nothing here fetches on its own. */

/**
 * A tiny keyed store for what a tab drew last.
 *
 * Bounded, because the key is a commit id: an hour of committing would
 * otherwise keep every list the session ever rendered.
 */
export function lastSeen<T>(limit = 4) {
  const entries = new Map<string, T>();
  return {
    get: (key: string) => entries.get(key),
    set(key: string, value: T) {
      entries.delete(key);
      entries.set(key, value);
      for (const stale of [...entries.keys()].slice(0, entries.size - limit)) entries.delete(stale);
    },
  };
}

export function GitSection({ title, action, children }: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="git-block">
      <h3 className="git-section">
        <span>{title}</span>
        {action}
      </h3>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted git-empty">{children}</p>;
}

/** A list on its way: rows in its shape, the same wait in every tab. */
export function Loading({ rows = 4 }: { rows?: number }) {
  return (
    <ul className="skeleton-list" role="status" aria-label="Loading">
      <SkeletonRows count={rows} />
    </ul>
  );
}

/**
 * One changed file: a wide tap target for the diff, then its controls.
 *
 * The controls are siblings of the row, not children: a button inside a
 * button is not a thing the DOM has.
 */
export function FileRow({ file, label, depth = 0, onSelect, controls }: {
  file: GitFile;
  /** What the row reads; the whole path when left out. */
  label?: string;
  /** How many folders deep it sits in a tree, for the indent. */
  depth?: number;
  onSelect: () => void;
  controls: ReactNode;
}) {
  const { mark, tone } = fileMark(file);
  return (
    <div className="git-row">
      <button
        type="button"
        className="list-row iconic"
        style={depth ? { paddingLeft: indent(depth) } : undefined}
        title={file.path}
        onClick={onSelect}
      >
        <span className={`row-icon git-mark ${tone}`}>{mark}</span>
        <span className="row-main line">
          {label ?? (file.from ? `${file.from} → ${file.path}` : file.path)}
        </span>
      </button>
      {controls}
    </div>
  );
}

/** Left padding for a row `depth` folders deep: the row's own 12px plus a step. */
function indent(depth: number): number {
  return 12 + depth * 16;
}

/**
 * A folder in the changes list: folds what is inside it.
 *
 * It has no controls of its own, so its files keep their stage and discard
 * buttons in the same column as before.
 */
export function FolderRow({ label, depth, count, open, onToggle }: {
  label: string;
  depth: number;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="git-row">
      <button
        type="button"
        className="list-row iconic git-folder"
        style={depth ? { paddingLeft: indent(depth) } : undefined}
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="row-icon git-fold">
          <ChevronRightIcon className={open ? "open" : undefined} />
          <FolderIcon />
        </span>
        <span className="row-main line">{label}</span>
        <span className="row-trail git-count-muted">{count}</span>
      </button>
    </div>
  );
}

export function IconButton({ label, disabled, danger, onClick, children }: {
  label: string;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={danger ? "ghost icon danger" : "ghost icon"}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** A named consequence with a way out. Used for everything destructive. */
export function ConfirmBar({ text, confirmLabel, onConfirm, onCancel, alt }: {
  text: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** A harsher variant of the same intent, offered rather than hidden. */
  alt?: { label: string; onClick: () => void };
}) {
  return (
    <div className="banner warn git-confirm">
      <span className="git-confirm-text">{text}</span>
      <span className="row wrap">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        {alt ? (
          <button type="button" className="danger" onClick={alt.onClick}>
            {alt.label}
          </button>
        ) : null}
        <button type="button" className="primary" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </span>
    </div>
  );
}

/**
 * A patch, loaded once per subject.
 *
 * The loader is keyed by `subject` rather than by identity: a caller building
 * a closure per render would otherwise refetch on every keystroke elsewhere.
 */
export function DiffPane({ subject, load }: { subject: string; load: () => Promise<string> }) {
  const [patch, setPatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPatch(null);
    setError(null);
    load()
      .then((text) => !cancelled && setPatch(text))
      .catch((cause: unknown) => !cancelled && setError(messageOf(cause)));
    return () => {
      cancelled = true;
    };
  }, [subject]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <p className="banner error">{error}</p>;
  if (patch === null) return <SkeletonLines />;
  if (patch.trim() === "") return <Empty>No changes to show.</Empty>;

  return (
    <pre className="diff">
      {patchLines(patch).map((line, index) => (
        <div key={index} className={line.kind === "meta" ? "diff-meta" : `diff-${line.kind}`}>
          {line.text || " "}
        </div>
      ))}
    </pre>
  );
}
