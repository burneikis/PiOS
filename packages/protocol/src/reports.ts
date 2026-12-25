import { parseJobResult } from "./jobs.ts";
import { parseSessionResult } from "./sub-sessions.ts";

/**
 * Whether a queued message is one the daemon wrote for the agent, a job's
 * result or a sub-session's answer, rather than one the user typed.
 */
export function isDaemonReport(text: string): boolean {
  return parseJobResult(text) !== null || parseSessionResult(text) !== null;
}
