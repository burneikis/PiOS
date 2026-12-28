import { parseJobResult } from "./jobs.ts";
import { parsePilotMessage, parseSessionQuestion } from "./pilot.ts";
import { parseSessionResult } from "./sub-sessions.ts";

/**
 * Whether a queued message is one the daemon wrote for the agent, a job's
 * result, a sub-session's answer, a session's question to the user or what
 * pilot passed on, rather than one the user typed.
 */
export function isDaemonReport(text: string): boolean {
  return [parseJobResult, parseSessionResult, parseSessionQuestion, parsePilotMessage].some((parse) => parse(text) !== null);
}
