/**
 * Background jobs: commands an agent in a Full session runs on the machine
 * while it carries on, whose result comes back to the session as a message.
 */

export type JobStatus = "running" | "done" | "failed" | "stopped" | "timed_out" | "interrupted";

export interface BackgroundJob {
  jobId: string;
  sessionId: string;
  command: string;
  status: JobStatus;
  /** Daemon epoch ms. */
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  stoppedBy?: "user" | "agent";
  /** The last lines of output while it runs; empty once it has ended. */
  tail: string[];
}

/** Wraps the message a session gets when a job ends. */
export const JOB_RESULT_TAG = "pios-job";

export interface JobResult {
  jobId: string;
  status: JobStatus;
  exitCode?: number;
  /** "4m 12s", as the daemon wrote it. */
  duration: string;
  command: string;
  /** The output's last lines, as the agent got them. */
  tail: string[];
}

/**
 * The job result a message carries, when it is one. The daemon writes these
 * into the session as a prompt, so a client shows them as a result rather
 * than as something the user typed.
 */
export function parseJobResult(text: string): JobResult | null {
  const open = new RegExp(`^<${JOB_RESULT_TAG} ([^>]*)>\\n`).exec(text);
  if (!open || !text.trimEnd().endsWith(`</${JOB_RESULT_TAG}>`)) return null;
  const attrs = Object.fromEntries([...open[1]!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
  if (!attrs.id || !attrs.status) return null;
  const body = text.slice(open[0].length, text.trimEnd().length - `</${JOB_RESULT_TAG}>`.length).split("\n");
  if (body.at(-1) === "") body.pop();
  const headline = body[0] ?? "";
  // A command can run over several lines (a heredoc, a loop): it ends where
  // the daemon's "Full log:" line starts. Only the output's header or the end
  // follows that line, which tells it from the same words in the command.
  const isTailHeader = (line: string) => /^Last \d+ lines:$/.test(line);
  const logLine = body.findIndex(
    (line, i) => line.startsWith("Full log: ") && (i === body.length - 1 || isTailHeader(body[i + 1]!)),
  );
  const command = [headline.slice(headline.indexOf(": ") + 2), ...body.slice(1, logLine > 0 ? logLine : 1)].join("\n");
  const tailStart = body.findIndex((line, i) => i > logLine && isTailHeader(line));
  return {
    jobId: attrs.id,
    status: attrs.status as JobStatus,
    exitCode: attrs.exit !== undefined ? Number(attrs.exit) : undefined,
    duration: attrs.duration ?? "",
    command,
    tail: tailStart >= 0 ? body.slice(tailStart + 1) : [],
  };
}
