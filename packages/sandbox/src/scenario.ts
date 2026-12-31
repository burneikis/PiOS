import type { EntrySeed } from "./transcript.ts";
import type { RepoSpec } from "./repo.ts";

/**
 * A scenario is data, not a script.
 *
 * Driving the stub through a conversation to reach the state a bug needs is
 * slow and fragile; declaring the end state means one flag reproduces it, and
 * the same declaration doubles as a regression fixture.
 */
export interface SessionSpec {
  /** Stable id: also the session file name, so seeds land where pi looks. */
  id: string;
  name: string;
  /**
   * Git fixture for this session's cwd. Omitted means a clean repo; `false`
   * means a plain directory, which is what the "not a repository" UI needs.
   */
  repo?: RepoSpec | false;
  /** Works in the folder of this session, listed before it, rather than in one of its own. */
  sharesFolderOf?: string;
  /** How long ago its last message was. Omitted means just now. */
  minutesAgo?: number;
  /** In pi's store only, as one started in the TUI is: the daemon has not run it. */
  onDisk?: boolean;
  entries?: EntrySeed[];
  /** Prompts sent once the daemon is up, for what only it can make, as the store behind a card. */
  say?: string[];
  /**
   * Defaults to true: a user's day-to-day projects are trusted, so the
   * untrusted banner would otherwise sit in every screenshot.
   */
  trusted?: boolean;
}

/** What the stub does with a prompt, where it would otherwise echo it. */
export interface Turn {
  /** The whole prompt. */
  prompt: string;
  /** Magic words to act on in its place, so the chat shows only the prompt. */
  acts?: string;
  says: string;
}

export interface Scenario {
  name: string;
  description: string;
  sessions: SessionSpec[];
  /** What was said in pilot's chat, a day apart: one list for each pi session behind it, oldest first. */
  pilot?: EntrySeed[][];
  /** Scripted answers, for a chat that has to read like a real one. */
  turns?: Turn[];
  /** Prompts sent once everything runs, one after the other: for state no file holds, such as an open question. */
  sends?: { to: string | "pilot"; text: string }[];
  /** Plan usage, in percent, for the status line. */
  usage?: { session: number; weekly: number };
  /** Session the app opens on, when the client has no opinion of its own. */
  active?: string;
  /**
   * Idle time before a session's process is reaped. Tiny values make the cold
   * path, which is the normal resting state, reachable in a screenshot.
   */
  sessionIdleMs?: number;
}

export function scenario(name: string, spec: Omit<Scenario, "name">): Scenario {
  return { name, ...spec };
}
