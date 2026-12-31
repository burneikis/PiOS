import { z } from "zod";
import { parseTagged, taggedMessage } from "./tagged.ts";

/**
 * Pilot: one pinned chat per machine that starts, watches and reports on
 * sessions, and never edits anything itself.
 */

/** Wraps the message pilot gets when a session it started asks the user something. */
export const SESSION_QUESTION_TAG = "pios-session-question";

const ASKS_MARK = "It asks:";

export interface SessionQuestion {
  /** The session's handle under pilot: "s1". */
  handle: string;
  name: string;
  /**
   * The dialog's id. A client finds the open question with it, on the
   * session's row in `sub_sessions`; once it is not there, it is settled.
   */
  requestId: string;
  /** The question as text, for a reader without the card. */
  text: string;
}

export function sessionQuestionMessage(question: SessionQuestion): string {
  return taggedMessage(
    SESSION_QUESTION_TAG,
    { handle: question.handle, name: question.name, request: question.requestId },
    [
      `Session ${question.handle} ("${question.name}") stopped to ask the user a question.`,
      "The user sees it in this chat as a card and can answer it there; the answer goes straight to the session. Just say which session is waiting.",
      ASKS_MARK,
      question.text,
    ],
  );
}

/** The session question a message carries, when it is one. */
export function parseSessionQuestion(text: string): SessionQuestion | null {
  const tagged = parseTagged(SESSION_QUESTION_TAG, text);
  if (!tagged?.attrs.handle || !tagged.attrs.request) return null;
  const at = tagged.body.indexOf(`\n${ASKS_MARK}\n`);
  return {
    handle: tagged.attrs.handle,
    name: tagged.attrs.name ?? "",
    requestId: tagged.attrs.request,
    text: at >= 0 ? tagged.body.slice(at + ASKS_MARK.length + 2).trim() : "",
  };
}

/** Wraps what pilot passes on from the user to a project's own chat. */
export const PILOT_MESSAGE_TAG = "pios-pilot-message";

export function pilotMessage(text: string): string {
  return taggedMessage(PILOT_MESSAGE_TAG, { from: "pilot" }, [text]);
}

/** The words pilot passed on, when a message is that. */
export function parsePilotMessage(text: string): string | null {
  return parseTagged(PILOT_MESSAGE_TAG, text)?.body.trim() ?? null;
}

/**
 * One row of what `sessions_list` found. Kept in the call's details, where the
 * apps find it; the model reads the same list as text.
 */
export const ListedSessionSchema = z.object({
  sessionId: z.string(),
  /** Set when pilot started it. */
  handle: z.string().optional(),
  /** The project whose task it is, when that isn't the chat that asked. */
  project: z.string().optional(),
  name: z.string(),
  cwd: z.string(),
  state: z.enum(["needs_you", "running", "unread", "idle"]),
  /** What it asks, what it is doing, or the last thing it said. */
  detail: z.string().optional(),
  /** Background jobs that run in it, or in the sessions it started. */
  jobs: z.number().optional(),
  /** Sessions it started that are at work. */
  under: z.number().optional(),
  /** Daemon epoch ms: when it was last prompted if running, else when it last changed. */
  at: z.number(),
});
export type ListedSession = z.infer<typeof ListedSessionSchema>;

/** The rows a `sessions_list` result carries, or null when it has none to show. */
export function listedSessions(result: unknown): ListedSession[] | null {
  const details = (result as { details?: { sessions?: unknown } } | null | undefined)?.details;
  const parsed = z.array(ListedSessionSchema).safeParse(details?.sessions);
  return parsed.success ? parsed.data : null;
}
