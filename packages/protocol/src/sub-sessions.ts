/**
 * Sub-sessions: sessions an agent in a Full session starts to work beside
 * it, one level deep. Each runs like any other session and can be opened and
 * messaged; when its first turn ends, its last answer goes back to the
 * session that started it.
 */

export type SubSessionStatus = "running" | "done" | "failed" | "stopped" | "interrupted";

export interface SubSession {
  sessionId: string;
  parentId: string;
  /**
   * What the agent calls it: "s1", "s2", numbered per parent. A session id
   * is 36 characters the model would carry around and could miscopy.
   */
  handle: string;
  name: string;
  status: SubSessionStatus;
  /** Stopped on a question for the user. */
  waiting: boolean;
  /** Daemon epoch ms. */
  startedAt: number;
  endedAt?: number;
  /** What it is doing now, as "edit GitTabs.swift", while it runs. */
  activity?: string;
}

/** Wraps the message a parent gets when one of its sub-sessions answers. */
export const SESSION_RESULT_TAG = "pios-session";

export interface SubSessionResult {
  /** The sub-session's handle under the session the message is in. */
  handle: string;
  name: string;
  status: SubSessionStatus;
  /** "6m 10s", as the daemon wrote it. */
  duration: string;
  /** The sub-session's last answer, as the parent got it. */
  answer: string;
}

const ANSWER_MARK = "Its last answer:";

/** The sub-session answer a message carries, when it is one. */
export function parseSessionResult(text: string): SubSessionResult | null {
  const open = new RegExp(`^<${SESSION_RESULT_TAG} ([^>]*)>\\n`).exec(text);
  const close = `</${SESSION_RESULT_TAG}>`;
  if (!open || !text.trimEnd().endsWith(close)) return null;
  const attrs = Object.fromEntries([...open[1]!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
  if (!attrs.handle || !attrs.status) return null;
  const body = text.slice(open[0].length, text.trimEnd().length - close.length);
  const at = body.indexOf(`\n${ANSWER_MARK}\n`);
  const answer = at >= 0 ? body.slice(at + ANSWER_MARK.length + 2).replace(/\n$/, "") : "";
  return {
    handle: attrs.handle,
    name: unescapeAttr(attrs.name ?? ""),
    status: attrs.status as SubSessionStatus,
    duration: attrs.duration ?? "",
    answer: answer.trim(),
  };
}

export function sessionResultMessage(result: SubSessionResult & { headline: string; footer?: string }): string {
  const attrs = [
    `handle="${result.handle}"`,
    `name="${escapeAttr(result.name)}"`,
    `status="${result.status}"`,
    `duration="${result.duration}"`,
  ].join(" ");
  return [
    `<${SESSION_RESULT_TAG} ${attrs}>`,
    result.headline,
    ...(result.footer ? [result.footer] : []),
    ANSWER_MARK,
    result.answer || "(it gave no answer)",
    `</${SESSION_RESULT_TAG}>`,
  ].join("\n");
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/[<>\n]/g, " ");
}

function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}
