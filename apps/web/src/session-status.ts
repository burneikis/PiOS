import type { TransportHealth } from "@pios/client-core";
import type { SessionSummary } from "@pios/protocol";

/**
 * The one place a session's state becomes a word and a tone.
 *
 * The list and the open session read the same fields, so they must not decide
 * this separately: a row that says "running" beside a header that says
 * "waiting" is a bug the user has to resolve by guessing.
 */
export interface SessionState {
  /** Also the CSS modifier, on both `.badge` and `.status`. */
  tone: string;
  label: string;
}

export function sessionState(
  session: SessionSummary | undefined,
  live?: { running?: boolean; interrupting?: boolean; blocked?: boolean; unseen?: boolean },
): SessionState {
  // Untrusted comes first: nothing else the session reports is meaningful
  // until the user decides whether its project may load code. Except when the
  // session is cold: nothing is loaded, nothing is running, and labelling a
  // whole history "untrusted" says something about the future, not the row.
  if (session && !session.trusted && session.status !== "cold") {
    return { tone: "untrusted", label: "untrusted" };
  }
  // Blocked on a dialog beats running. The agent has a turn in flight, but it
  // is stopped on a human, and only "waiting" tells the user to act.
  if (live?.blocked || session?.awaitingInput) return { tone: "waiting", label: "waiting" };
  if (live?.interrupting) return { tone: "running", label: "stopping" };
  if (live?.running) return { tone: "running", label: "running" };
  const status = session?.status ?? "idle";
  // Work that ended while the user was elsewhere. Idle and complete are the
  // same session state to the daemon; only the unread one asks to be opened.
  if (status === "idle" && live?.unseen) return { tone: "complete", label: "complete" };
  return { tone: status, label: status };
}

/**
 * Whether the list badges this state. Only what asks for the user does: with a
 * badge on every row, the one that says "waiting" no longer stands out. A
 * running session shows the header's spinner instead, and a resting one shows
 * nothing.
 */
export function needsBadge(state: SessionState): boolean {
  return (
    state.tone === "waiting" ||
    state.tone === "complete" ||
    state.tone === "crashed" ||
    state.tone === "untrusted"
  );
}

/**
 * Stopped on a question only someone at a client can answer. These lead the
 * list, so a phone opened for anything else still shows what is waiting.
 * A cold session holds no open question: its process, and the dialog with
 * it, are gone.
 */
export function needsYou(session: SessionSummary): boolean {
  return session.awaitingInput && session.status !== "cold";
}

/**
 * What a list with no rows says, or null while rows may still be on their way.
 * The daemon sends the sessions as it accepts the connection, so once
 * connected, no rows means there are none.
 */
export function emptyListText(transport: TransportHealth, query: string): string | null {
  if (transport === "connected") return query.trim() ? "No matches." : "No sessions yet.";
  if (transport === "offline" || transport === "blocked") return "Not connected.";
  return null;
}
