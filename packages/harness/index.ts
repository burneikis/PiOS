/**
 * The tools pios adds to the sessions it starts.
 *
 * Tools only, no system-prompt text: the model learns about them from their
 * descriptions alone, so the harness costs a few dozen tokens a turn.
 *
 * `ask_user` is built on pi's own extension dialogs (`select`, or `input`
 * without options), so every client that already renders dialogs renders
 * it, and the answer comes back from whichever client answers first.
 *
 * `bash_background` and `background_job` run commands on the daemon, which
 * hands the result back to the session when the command ends. Only a session
 * the daemon started has the address and token for that, so pi run from the
 * TUI gets neither tool.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Appended to a multi-answer question; a client that knows it allows several picks. */
export const MULTI_MARKER = " (pick any)";
/**
 * Last option of every choice: an answer of your own. A client that knows it
 * shows a text box there and answers with what was typed; any other client
 * answers with the option itself, and is asked again for the text.
 */
export const OTHER_OPTION = "Other (type an answer)";
const DEFAULT_TIMEOUT_HOURS = 24;

export const askUserParameters = Type.Object({
  question: Type.String(),
  options: Type.Optional(Type.Array(Type.String())),
  multi: Type.Optional(Type.Boolean()),
});

export const ASK_USER_DESCRIPTION = "Ask the user a question and wait for their answer.";

export const bashBackgroundParameters = Type.Object({
  command: Type.String({ description: "The shell command, run with bash in the session's directory." }),
  cwd: Type.Optional(Type.String({ description: "Directory to run it in, relative to the session's directory." })),
  timeout_minutes: Type.Optional(
    Type.Number({ description: "Stop it after this long. Defaults to 60, at most 1440." }),
  ),
});

export const BASH_BACKGROUND_DESCRIPTION =
  "Run a shell command in the background and carry on with other work. Use it for commands that take more " +
  "than about 30 seconds, such as test suites, builds, installs or deploys, when there is something else to do " +
  "meanwhile. Do not poll: when the command ends you get a message with its exit code, run time, last lines of " +
  "output and the path of its full log, even if your turn has ended by then. Not for servers or watchers that " +
  "never exit; those run until their time limit.";

export const backgroundJobParameters = Type.Object({
  job_id: Type.String(),
  action: Type.Union([Type.Literal("status"), Type.Literal("stop")], {
    description: "status: whether it is still running, and its latest output. stop: end it now.",
  }),
});

export const BACKGROUND_JOB_DESCRIPTION =
  "Check on or stop a job started with bash_background. Its result reaches you by itself when it ends, so " +
  "only check when you need its output early.";

export default function piosHarness(pi: ExtensionAPI): void {
  const jobs = jobsClient(process.env);
  if (jobs) registerJobTools(pi, jobs);

  pi.registerTool({
    name: "ask_user",
    label: "Ask user",
    description: ASK_USER_DESCRIPTION,
    parameters: askUserParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const timeout = askTimeoutMs(process.env);
      const options = params.options?.filter((o) => o.trim()) ?? [];
      const type = () => ctx.ui.input(params.question, undefined, { timeout, signal });
      let answer: string | undefined;
      if (options.length > 0) {
        const title = params.multi ? `${params.question}${MULTI_MARKER}` : params.question;
        answer = await ctx.ui.select(title, [...options, OTHER_OPTION], { timeout, signal });
        if (answer === OTHER_OPTION) answer = await type();
      } else {
        answer = await type();
      }
      const text = answer?.trim() ? answer : "no answer";
      return { content: [{ type: "text", text }], details: { answer: answer ?? null } };
    },
  });
}

/**
 * How long a question waits: `PIOS_ASK_TIMEOUT_HOURS`, else a day. A question
 * is asked of someone who may be asleep, so minutes would be too short.
 */
export function askTimeoutMs(env: Record<string, string | undefined>): number {
  const hours = Number(env.PIOS_ASK_TIMEOUT_HOURS ?? DEFAULT_TIMEOUT_HOURS);
  const valid = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_TIMEOUT_HOURS;
  return Math.max(60_000, Math.round(valid * 3_600_000));
}

export interface JobsClient {
  call(path: "start" | "status" | "stop", body: Record<string, unknown>, signal?: AbortSignal): Promise<JobView>;
}

export interface JobView {
  id: string;
  command: string;
  cwd: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  logPath: string;
  tail: string[];
}

/** The daemon's job routes, when this pi was started by the daemon. */
export function jobsClient(
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): JobsClient | null {
  const base = env.PIOS_JOBS_URL;
  const token = env.PIOS_JOBS_TOKEN;
  if (!base || !token) return null;
  return {
    async call(path, body, signal) {
      const response = await fetcher(new URL(`/jobs/${path}`, base), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      const data = (await response.json().catch(() => ({}))) as { job?: JobView; message?: string; error?: string };
      if (!response.ok || !data.job) throw new Error(data.message ?? data.error ?? `pios answered ${response.status}`);
      return data.job;
    },
  };
}

export function registerJobTools(pi: ExtensionAPI, jobs: JobsClient): void {
  pi.registerTool({
    name: "bash_background",
    label: "Background bash",
    description: BASH_BACKGROUND_DESCRIPTION,
    parameters: bashBackgroundParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const job = await jobs.call(
        "start",
        {
          sessionId: ctx.sessionManager.getSessionId(),
          command: params.command,
          cwd: params.cwd,
          timeoutMinutes: params.timeout_minutes,
        },
        signal,
      );
      const text =
        `Started background job ${job.id} in ${job.cwd}. Carry on with other work; ` +
        "its result will reach you as a message when it ends.";
      return { content: [{ type: "text", text }], details: { jobId: job.id, command: job.command } };
    },
  });

  pi.registerTool({
    name: "background_job",
    label: "Background job",
    description: BACKGROUND_JOB_DESCRIPTION,
    parameters: backgroundJobParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const job = await jobs.call(
        params.action,
        { sessionId: ctx.sessionManager.getSessionId(), jobId: params.job_id },
        signal,
      );
      return { content: [{ type: "text", text: describeJob(job) }], details: { jobId: job.id, status: job.status } };
    },
  });
}

/** A job's state and latest output, as the model reads it. */
export function describeJob(job: JobView): string {
  const state =
    job.status === "running"
      ? `is still running (${Math.round((Date.now() - job.startedAt) / 1000)}s so far)`
      : `ended: ${job.status}${job.exitCode !== undefined ? `, exit code ${job.exitCode}` : ""}`;
  const lines = [`Job ${job.id} ${state}: ${job.command}`, `Full log: ${job.logPath}`];
  if (job.tail.length) lines.push(`Last ${job.tail.length} lines:`, ...job.tail);
  return lines.join("\n");
}

