/**
 * Sub-sessions: sessions an agent in a Full session starts to work beside
 * it, one level deep. Each runs like any other session and can be opened and
 * messaged; when its first turn ends, its last answer goes back to the
 * session that started it.
 *
 * Pilot starts sessions the same way. Those are top-level sessions, shown in
 * their own folder with a "from pilot" tag, and may start sub-sessions.
 */

import { parseArtifactList, type ArtifactRef } from "./artifacts.ts";
import type { ExtensionUiRequest } from "./events.ts";
import { parseTagged, taggedMessage } from "./tagged.ts";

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
  cwd?: string;
  /** The question it is stopped on. Only for tasks, which pilot or a project's chat started and shows the questions of. */
  dialog?: ExtensionUiRequest;
  /** It works right now, in its first turn or a later one. */
  busy?: boolean;
  /** Its folder is one pios made for it, since it belongs to no project. */
  scratch?: boolean;
  /** The branch it is on, when it was started in a git worktree. */
  branch?: string;
  /** The todo pilot started it for. */
  todo?: number;
  /** The start of its last answer, once it has one. Only for tasks. */
  outcome?: string;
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
  /** What it made for the user to look at, each at its latest version. */
  artifacts?: ArtifactRef[];
}

const ANSWER_MARK = "Its last answer:";

/** The sub-session answer a message carries, when it is one. */
export function parseSessionResult(text: string): SubSessionResult | null {
  const tagged = parseTagged(SESSION_RESULT_TAG, text);
  if (!tagged?.attrs.handle || !tagged.attrs.status) return null;
  const { attrs, body } = tagged;
  const at = body.indexOf(`\n${ANSWER_MARK}\n`);
  const answer = at >= 0 ? body.slice(at + ANSWER_MARK.length + 2) : "";
  const artifacts = parseArtifactList(attrs.artifacts);
  return {
    handle: attrs.handle!,
    name: attrs.name ?? "",
    status: attrs.status as SubSessionStatus,
    duration: attrs.duration ?? "",
    answer: answer.trim(),
    ...(artifacts.length ? { artifacts } : {}),
  };
}

export function sessionResultMessage(result: SubSessionResult & { headline: string; footer?: string }): string {
  const { handle, name, status, duration, artifacts } = result;
  const attrs = { handle, name, status, duration, ...(artifacts?.length ? { artifacts: JSON.stringify(artifacts) } : {}) };
  return taggedMessage(SESSION_RESULT_TAG, attrs, [
    result.headline,
    ...(result.footer ? [result.footer] : []),
    ANSWER_MARK,
    result.answer || "(it gave no answer)",
  ]);
}
