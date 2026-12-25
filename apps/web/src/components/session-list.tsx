import type { TransportHealth } from "@pios/client-core";
import type { SessionSummary } from "@pios/protocol";
import { useEffect, useMemo, useRef } from "react";
import { relativeTime, shortenPath } from "../format.ts";
import { isUnseen } from "../seen.ts";
import { emptyListText, needsBadge, needsYou, sessionState } from "../session-status.ts";
import type { Draft } from "../drafts.ts";
import { PlusIcon, TerminalIcon } from "./icons.tsx";
import { ListRowButton, SearchField, SkeletonRows } from "./ui.tsx";
import { JobsMark } from "./job-cards.tsx";
import { useJobs } from "../client-provider.tsx";

/**
 * Every session on the machine, running or not.
 *
 * One list, because a conversation is a conversation: whether the daemon
 * happens to have pi up for it is a detail the user cannot see and should not
 * have to look in a second place for.
 */
export function SessionList({
  sessions,
  drafts,
  activeId,
  seen,
  shells,
  query,
  transport,
  hasMore,
  onQuery,
  onSelect,
  onCreate,
  onLoadMore,
}: {
  sessions: SessionSummary[];
  /** Composers with no session behind them yet, newest first. */
  drafts: Draft[];
  activeId: string | null;
  /** Last `updatedAt` the user saw, by session id. */
  seen: Record<string, number>;
  /** Sessions with a shell running, which keeps going until it is closed. */
  shells: ReadonlySet<string>;
  query: string;
  transport: TransportHealth;
  hasMore: boolean;
  onQuery: (query: string) => void;
  onSelect: (sessionId: string) => void;
  onCreate: () => void;
  onLoadMore: () => void;
}) {
  // The daemon's order: by the last thing the user did, so an agent left
  // running does not bury the conversation that was just open.
  const ordered = [...sessions].sort((a, b) => activeAt(b) - activeAt(a));
  // A finished turn can still have a job running, and the row is where that
  // shows without opening the session.
  const jobs = useJobs();
  const runningJobs = (sessionId: string) =>
    jobs.filter((job) => job.sessionId === sessionId && job.status === "running").length;
  // The search these rows answer, not the one being typed: clearing a search
  // with no match must not claim an empty machine until the rows are back.
  const answered = useMemo(() => query, [sessions]); // eslint-disable-line react-hooks/exhaustive-deps
  const emptyText = emptyListText(transport, answered);
  const waiting = ordered.filter(needsYou);
  const rest = waiting.length ? ordered.filter((s) => !needsYou(s)) : ordered;

  const row = (session: SessionSummary) => (
    <li key={session.sessionId} className={session.sessionId === activeId ? "active" : ""}>
      <ListRowButton className="session" onClick={() => onSelect(session.sessionId)}>
        {/* The opening message identifies a session far better than its
            directory, which every session in a project shares. */}
        <span className="name line">
          {session.name ?? session.preview ?? shortenPath(session.cwd)}
        </span>
        <span className="muted line">
          {shortenPath(session.cwd)} · {relativeTime(activeAt(session))}
        </span>
        <SessionBadge
          session={session}
          unseen={isUnseen(seen, session.sessionId, session.updatedAt)}
        />
        <span className="row-marks">
          <JobsMark count={runningJobs(session.sessionId)} />
          {shells.has(session.sessionId) ? <ShellMark /> : null}
        </span>
      </ListRowButton>
    </li>
  );

  return (
    <nav className="sessions">
      <div className="row spread section-head">
        <h2>Sessions</h2>
        <button type="button" className="ghost icon" aria-label="new session" onClick={onCreate}>
          <PlusIcon />
        </button>
      </div>

      {/* The list is the whole history on disk, so it is searched rather than
          scrolled: filtering happens on the daemon, across every page. */}
      <SearchField value={query} placeholder="Search sessions" onChange={onQuery} />

      {ordered.length === 0 && drafts.length === 0 ? (
        emptyText === null ? (
          <ul className="scroll-y">
            <SkeletonRows className="session" count={6} />
          </ul>
        ) : (
          <p className="muted">{emptyText}</p>
        )
      ) : (
        <ul className="scroll-y">
          {/* Only when something waits: otherwise the list looks as it always has. */}
          {waiting.length ? <li className="group-label">Needs you</li> : null}
          {waiting.map(row)}
          {waiting.length && (drafts.length || rest.length) ? (
            <li className="group-label">Recent</li>
          ) : null}
          {drafts.map((draft) => (
            <li key={draft.id} className={draft.id === activeId ? "active" : ""}>
              <ListRowButton className="session" onClick={() => onSelect(draft.id)}>
                <span className="name line">New session</span>
                <span className="muted line">{shortenPath(draft.cwd)}</span>
                <span className="row-marks">{shells.has(draft.id) ? <ShellMark /> : null}</span>
              </ListRowButton>
            </li>
          ))}
          {rest.map(row)}
          {hasMore ? <MoreRow onVisible={onLoadMore} /> : null}
        </ul>
      )}
    </nav>
  );
}

/**
 * The row's state, worded and coloured exactly as the open session's header
 * does it: a session waiting on a dialog has to be findable from the list.
 * Resting rows carry nothing, so the ones that want something stand out.
 */
function SessionBadge({ session, unseen }: { session: SessionSummary; unseen: boolean }) {
  const state = sessionState(session, { unseen });
  if (state.tone === "running") {
    return (
      <span className="row-spin" role="img" aria-label={state.label} title={state.label}>
        <span className="spinner" />
      </span>
    );
  }
  if (!needsBadge(state)) return null;
  return <span className={`badge ${state.tone}`}>{state.label}</span>;
}

/** A shell is still running here, whether or not anyone is looking at it. */
function ShellMark() {
  return (
    <span className="shell-mark" role="img" aria-label="shell running" title="Shell running">
      <TerminalIcon width={14} height={14} />
    </span>
  );
}

/** Asks for the next page once the end of the list is actually reached. */
function MoreRow({ onVisible }: { onVisible: () => void }) {
  const marker = useRef<HTMLLIElement>(null);

  useEffect(() => {
    const node = marker.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onVisible();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [onVisible]);

  return (
    <li ref={marker} className="muted more">
      Loading more…
    </li>
  );
}

function activeAt(session: SessionSummary): number {
  return session.activeAt ?? session.updatedAt;
}
