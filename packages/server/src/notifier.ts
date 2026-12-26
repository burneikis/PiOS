import type { BufferedEvent, PiSession } from "@pios/pi-host";
import {
  isDialogRequest,
  messageText,
  parseSessionQuestion,
  questionsOf,
  turnFailure,
  type ExtensionUiRequest,
} from "@pios/protocol";
import type { PushMessage } from "./push.ts";

/** Kept short: a lock screen shows two lines and iOS truncates the rest. */
const BODY_LIMIT = 180;

/**
 * Turns `agent_settled` into one push per session, and a question the agent
 * stops on into one more.
 *
 * `agent_settled`, not `agent_end`: a turn can be followed by a retry, a
 * compaction, or a queued continuation, and a phone that buzzed three times
 * for one prompt is worse than one that buzzed late.
 *
 * A settle with no turn behind it is silent. Restarts, trust changes, and
 * resubscribes can all end in a settle without the agent ever having run, and
 * a notification for those is pure noise.
 *
 * A session that pilot started is silent while pilot is still owed its answer:
 * pilot tells the user what came of it, and one event is one notification.
 */

export interface Notification {
  sessionId: string;
  message: PushMessage;
  /** Devices already watching the session, so a push would tell them nothing. */
  skipDeviceIds: Set<string>;
}

export interface NotifierDeps {
  send(notification: Notification): void | Promise<void>;
  /** Devices whose client is watching the session right now. */
  watchers(sessionId: string): Set<string>;
  /** Whether pilot speaks for this session, so nothing is sent about it directly. */
  spokenFor?(sessionId: string): boolean;
  /** A turn ended, and whether a device was showing it. */
  ended?(sessionId: string, watched: boolean): void;
  now?: () => number;
}

interface TurnState {
  startedAt: number | null;
  /** What the agent actually said last, which is the point of the alert. */
  lastText: string | null;
  errored: boolean;
  /** The provider error that ended the turn, once pi has stopped retrying it. */
  failure: string | null;
  /**
   * Every prompt in this turn was a session's question passed on to pilot. The
   * user was notified of the question itself, so the turn adds nothing.
   */
  onlyQuestions: boolean | null;
}

export class SettleNotifier {
  private readonly deps: NotifierDeps;
  private readonly now: () => number;
  private readonly turns = new Map<string, TurnState>();
  private readonly detach = new Map<string, () => void>();

  constructor(deps: NotifierDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  attach(session: PiSession): void {
    this.detach.get(session.id)?.();
    // Only live events matter: replaying the ring buffer would notify for
    // turns that settled before this daemon ever saw them.
    this.detach.set(
      session.id,
      session.subscribe((buffered) => this.onEvent(session, buffered)),
    );
  }

  release(sessionId: string): void {
    this.detach.get(sessionId)?.();
    this.detach.delete(sessionId);
    this.turns.delete(sessionId);
  }

  releaseAll(): void {
    for (const id of [...this.detach.keys()]) this.release(id);
  }

  private onEvent(session: PiSession, buffered: BufferedEvent): void {
    // The agent stopped on a question: it won't settle until someone
    // answers, so waiting for the settle would say nothing for hours.
    if (buffered.event.type === "extension_ui_request") {
      const request = buffered.event.request;
      if (!isDialogRequest(request) || this.deps.spokenFor?.(session.id)) return;
      void this.deps.send({
        sessionId: session.id,
        message: pushFor(session.info, { text: askedText(request), fallback: "Needs input" }),
        skipDeviceIds: this.deps.watchers(session.id),
      });
      return;
    }
    if (buffered.event.type !== "agent_event") return;
    const event = buffered.event.event;
    const turn = this.turns.get(session.id) ?? {
      startedAt: null,
      lastText: null,
      errored: false,
      failure: null,
      onlyQuestions: null,
    };
    this.turns.set(session.id, turn);

    switch (event.type) {
      case "agent_start":
        turn.startedAt ??= this.now();
        turn.lastText = null;
        turn.errored = false;
        turn.failure = null;
        return;
      case "message_end": {
        if (event.message.role === "user") {
          turn.onlyQuestions = turn.onlyQuestions !== false && parseSessionQuestion(messageText(event.message)) !== null;
        }
        // Only the assistant's prose: a tool call or a thinking block is not
        // what the agent came back to say.
        if (event.message.role !== "assistant") return;
        turn.failure = turnFailure(event.message);
        const text = messageText(event.message).trim();
        if (text) turn.lastText = text;
        return;
      }
      case "agent_end":
        if (event.reason && event.reason !== "done") turn.errored = true;
        return;
      case "agent_settled": {
        this.turns.delete(session.id);
        if (turn.startedAt === null) return;
        const watchers = this.deps.watchers(session.id);
        this.deps.ended?.(session.id, watchers.size > 0);
        if (this.deps.spokenFor?.(session.id) || (turn.onlyQuestions && !turn.failure)) return;
        void this.deps.send({
          sessionId: session.id,
          message: compose(session, turn, this.now()),
          skipDeviceIds: watchers,
        });
        return;
      }
      default:
        return;
    }
  }
}

/** The question itself, which is what decides whether to pick the phone up. */
function askedText(request: ExtensionUiRequest): string {
  const card = questionsOf(request);
  if (card) {
    const more = card.length - 1;
    return `Asks: ${card[0]!.question}${more ? ` (and ${more} more)` : ""}`;
  }
  const question = request.title?.trim() || request.message?.trim() || "";
  return question ? `Asks: ${question}` : "Needs input";
}

function compose(session: PiSession, turn: TurnState, now: number): PushMessage {
  const info = session.info;
  const elapsed = turn.startedAt === null ? null : formatElapsed(now - turn.startedAt);
  return pushFor(info, {
    text: turn.lastText,
    failure: turn.failure,
    fallback: [info.awaitingInput ? "Needs input" : turn.errored ? "Stopped" : "Finished", elapsed]
      .filter((part): part is string => Boolean(part))
      .join(" - "),
  });
}

/** What a notification is about: enough to name it the way the list does. */
export interface PushTarget {
  id: string;
  name?: string;
  preview?: string;
  cwd: string;
}

/** One settled turn as a notification, wherever the turn ran. */
export function pushFor(
  target: PushTarget,
  outcome: { text?: string | null; failure?: string | null; fallback: string },
): PushMessage {
  return {
    // The same label the session list shows, so the notification and the row
    // it opens name the same thing.
    title: target.name?.trim() || target.preview?.trim() || shortenPath(target.cwd),
    // A failure outranks whatever was said before it: the turn did not finish.
    body: outcome.failure
      ? summarise(`Failed: ${outcome.failure}`)
      : outcome.text
      ? summarise(outcome.text)
      : outcome.fallback,
    url: `/?session=${encodeURIComponent(target.id)}`,
    // One live notification per session: a second settle replaces the first.
    tag: `session:${target.id}`,
  };
}

/**
 * Opening of the agent's closing message.
 *
 * Markdown reads badly in a notification, so the heaviest markers are
 * stripped and the text is flattened to one paragraph.
 */
function summarise(text: string): string {
  const flat = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/[*_`>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= BODY_LIMIT) return flat || "Finished";
  // Cut on a word so the ellipsis does not land mid-identifier.
  const clipped = flat.slice(0, BODY_LIMIT);
  const lastSpace = clipped.lastIndexOf(" ");
  return `${clipped.slice(0, lastSpace > 80 ? lastSpace : BODY_LIMIT).trimEnd()}...`;
}

/** Mirrors the session list: the last two path segments are enough to place it. */
function shortenPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length <= 2 ? path : `.../${parts.slice(-2).join("/")}`;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
