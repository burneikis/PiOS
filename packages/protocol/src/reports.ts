import { parseJobResult } from "./jobs.ts";
import { parseSessionQuestion } from "./pilot.ts";
import { parseSessionResult } from "./sub-sessions.ts";

/**
 * Whether a queued message is one the daemon wrote for the agent, a job's
 * result, a sub-session's answer or a session's question to the user, rather
 * than one the user typed.
 */
export function isDaemonReport(text: string): boolean {
  return parseJobResult(text) !== null || parseSessionResult(text) !== null || parseSessionQuestion(text) !== null;
}
