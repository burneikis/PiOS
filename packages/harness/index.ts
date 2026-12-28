/**
 * The tools pios adds to the sessions it starts.
 *
 * Tools only, no system-prompt text: the model learns about them from their
 * descriptions alone, so the harness costs a few dozen tokens a turn.
 *
 * `ask_user` asks one to five questions at once. They travel as one of pi's
 * own `input` dialogs, so the answer comes back from whichever client answers
 * first: pios clients show the questions as a card in the chat, and any other
 * client shows a text box titled with the questions.
 *
 * `bash_background` and `background_job` run commands on the daemon, which
 * hands the result back to the session when the command ends. Only a session
 * the daemon started has the address and token for that, so pi run from the
 * TUI gets neither tool.
 *
 * `artifact` hands the daemon a file to keep and show the user, as a card in
 * the chat that opens it.
 *
 * Pilot, the machine's one chat that steers the others, gets the session
 * tools with a folder to start in, a list of every session and a way to pass
 * on the user's answer, and none of the tools that do work. A project's chat
 * gets the same for its own project, and pilot alone those for the projects.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import {
  answerText,
  decodeAnswers,
  encodeQuestions,
  MAX_QUESTIONS,
  type ArtifactRef,
  type AskQuestion,
  type ListedSession,
  type Todo,
} from "@pios/protocol";
import { Type } from "typebox";

const DEFAULT_TIMEOUT_HOURS = 24;

export const askUserParameters = Type.Object({
  questions: Type.Array(
    Type.Object({
      question: Type.String(),
      options: Type.Optional(Type.Array(Type.String())),
      multi: Type.Optional(Type.Boolean()),
    }),
    { minItems: 1, maxItems: MAX_QUESTIONS },
  ),
});

export const ASK_USER_DESCRIPTION =
  "Ask the user one or more questions and wait for the answers. Put related questions in one call.";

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

export const sessionStartParameters = Type.Object({
  prompt: Type.String({
    description:
      "The task, as the user would type it: the goal, and what was decided here that matters. A few sentences are " +
      "usually enough. The session sees none of this conversation, but it has the project's files, AGENTS.md and " +
      "instructions of its own, so leave those out.",
  }),
  name: Type.Optional(Type.String({ description: "A short name for the session list, such as \"ios git folders\"." })),
  cwd: Type.Optional(Type.String({ description: "Directory to work in, relative to yours. Defaults to yours." })),
});

export const SESSION_START_DESCRIPTION =
  "Start another pios session that works on its own, beside you, and get its id at once. Use it to run " +
  "independent pieces of work in parallel, such as the same change on two platforms. The user sees it under " +
  "your session and can open and message it. Do not poll: when its first turn ends, its last answer reaches " +
  "you as a message, even if your turn has ended by then. Two sessions editing the same files will clash, so " +
  "split the work by file.";

export const sessionResultParameters = Type.Object({
  id: Type.String({ description: "The session's handle, as session_start gave it: s1, s2." }),
  wait_seconds: Type.Optional(
    Type.Number({ description: "Wait up to this long for it to finish, at most 600. Defaults to 0: just check." }),
  ),
});

export const SESSION_RESULT_DESCRIPTION =
  "Check on a session you started with session_start, or wait for it to finish, and get its answer once it has. " +
  "Its answer reaches you by itself when it finishes, so only wait when you can do nothing else until then.";

export const sessionReadParameters = Type.Object({
  session: Type.String({
    description: "One of your sub-sessions by handle (s1), any session by the start of its id (8 characters), or its exact name.",
  }),
  last_messages: Type.Optional(Type.Number({ description: "How many of its last messages to read. Defaults to 20, at most 100." })),
});

export const SESSION_READ_DESCRIPTION =
  "Read the last messages of another pios session on this machine, such as one you started or one the user " +
  "names: what was asked, what it answered, and which tools it called, without their output.";

const worktree = Type.Optional(Type.String({
  description: "A branch to work on in a git worktree of the folder, so it can't clash with other work there. The branch " +
    "and the worktree are made if need be, and used again if they exist.",
}));

export const pilotStartParameters = Type.Object({
  project: Type.Optional(Type.String({
    description: "The project it is for, by name, if one of the user's fits. The projects tool lists them, and a folder of " +
      "one is enough to find it. It works in the project's folder, and its answer and questions go to the project's chat, " +
      "not to you.",
  })),
  folder: Type.Optional(Type.String({
    description: "The project folder to work in, as the user named it, such as \"pios\", or its path. pios must already have " +
      "sessions in it; if the name fits none or several, the error says which folders there are. Leave it out only for " +
      "work that belongs nowhere, which gets an empty folder of its own, or with project, to work in that project's folder.",
  })),
  worktree,
  prompt: sessionStartParameters.properties.prompt,
  name: sessionStartParameters.properties.name,
  todo: Type.Optional(Type.Number({ description: "The number of the user's todo this works on, if it is one." })),
});

export const projectStartParameters = Type.Object({
  folder: Type.Optional(Type.String({ description: "Another folder to work in, relative to the project's or a whole path. Defaults to the project's." })),
  worktree,
  prompt: sessionStartParameters.properties.prompt,
  name: sessionStartParameters.properties.name,
  todo: pilotStartParameters.properties.todo,
});

export const projectListParameters = Type.Object({ show: Type.Optional(sessionsListShow()) });

export const PROJECT_LIST_DESCRIPTION =
  "List this project's sessions: the ones waiting on the user, running, finished unread, and the latest idle ones, " +
  "each with what it asks, does or last said.";

export const projectsParameters = Type.Object({
  action: Type.Union(["list", "create", "rename", "archive", "restore"].map((action) => Type.Literal(action))),
  project: Type.Optional(Type.String({ description: "The name of the one to rename, archive or restore." })),
  name: Type.Optional(Type.String({ description: "The name to give it, for create and rename." })),
  folder: Type.Optional(Type.String({
    description: "For create: an existing folder to use, as the user named it or its path. Leave it out for a new, empty one.",
  })),
});

export const PROJECTS_DESCRIPTION =
  "The user's projects: folders with a chat, tasks and todos of their own, which the user sees in the Projects tab. Each " +
  "is kept apart, so you see how its tasks stand but not what is in them. Returns the list, after any change. Change " +
  "only what the user asks you to. Archiving one keeps its folder.";

export const projectMessageParameters = Type.Object({
  project: Type.String({ description: "The project's name." }),
  message: Type.String({ description: "What the user wants, in their words where you can. The chat sees none of this conversation." }),
});

export const PROJECT_MESSAGE_DESCRIPTION =
  "Pass something on from the user to a project's own chat, which knows its sessions and todos and can start work there. " +
  "It answers the user in its own chat, not here.";

export const PILOT_START_DESCRIPTION =
  "Start a pios session and get its id at once. It works on its own, and can start more sessions under it; the " +
  "user sees it in the Tasks tab, and can open and message it. Do not poll: when its first turn ends, its last answer reaches you as a " +
  "message, and so does any question it asks the user. Two sessions editing the same files will clash, so " +
  "split work in one folder by file.";

export const sessionsListParameters = Type.Object({
  folder: Type.Optional(Type.String({ description: "Only this folder: its path, or the end of it. Defaults to every folder." })),
  show: Type.Optional(sessionsListShow()),
});

function sessionsListShow() {
  return Type.Boolean({
    description:
      "Also show the user the list, as a card, so your reply needn't repeat it. Only when they ask what is going " +
      "on, what needs them or which sessions there are, not when you look something up for yourself.",
  });
}

export const SESSIONS_LIST_DESCRIPTION =
  "List the pios sessions on this machine, in every folder: the ones waiting on the user, running, finished " +
  "unread, and the latest idle ones, each with what it asks, does or last said. Not needed before " +
  "session_start, which finds the folder itself.";

export const sessionAnswerParameters = Type.Object({
  session: Type.String({ description: "The session that asked: its handle (s1), the start of its id, or its exact name." }),
  answers: Type.Array(Type.String(), {
    minItems: 1,
    maxItems: MAX_QUESTIONS,
    description: "One answer per question, in the order asked: an option's text, or the user's own words. Empty to skip one.",
  }),
});

export const todosParameters = Type.Object({
  add: Type.Optional(Type.Array(Type.String())),
  update: Type.Optional(
    Type.Array(Type.Object({ number: Type.Number(), done: Type.Optional(Type.Boolean()), text: Type.Optional(Type.String()) })),
  ),
  remove: Type.Optional(Type.Array(Type.Number())),
  show: Type.Optional(
    Type.Boolean({ description: "Also show the user the list, as a card, so your reply needn't repeat it. Only when they ask to see it." }),
  ),
});

export const TODOS_DESCRIPTION =
  "The user's own todo list, which they also edit in the Todos tab. Returns it, after making any changes you give. " +
  "Change only what the user asks you to: to work on a todo is not to finish it.";

export const chatHistoryParameters = Type.Object({
  query: Type.Optional(Type.String({ description: "Only messages with all of these words in them. A few distinctive ones find the most." })),
  before: Type.Optional(Type.Number({ description: "Only messages numbered below this, to page back." })),
  around: Type.Optional(Type.Number({ description: "The message with this number and those either side of it, as for one the user replies to." })),
  limit: Type.Optional(Type.Number({ description: "How many messages, newest last. Defaults to 20, at most 50. Fewer show more of each." })),
});

export const CHAT_HISTORY_DESCRIPTION =
  "Read back in this chat, past what you can see of it: numbered, dated messages from the user, from you and from " +
  "the sessions you started. Use it when the user means something you can't see, before you ask them.";

export const projectNotesParameters = Type.Object({
  write: Type.Optional(Type.String({ description: "The notes as they should be from now on, whole. Leave out to read them." })),
});

export const PROJECT_NOTES_DESCRIPTION =
  "Notes that this project's sessions share, for what a later one would need and couldn't find in the folder. " +
  "Reads them, or replaces them. Read them before each write.";

export const artifactParameters = Type.Object({
  path: Type.String({ description: "The file to show, relative to the session's directory or a whole path." }),
  title: Type.Optional(Type.String({ description: "What to call it, in a few words. Defaults to the file's own title or name." })),
  update: Type.Optional(
    Type.String({ description: "The id of an artifact to add a version to, when another session or another file made it." }),
  ),
});

export const ARTIFACT_DESCRIPTION =
  "Show the user a file, as a card in the chat that opens it on any of their devices. Use it without being asked when " +
  "what you made is for them to look at: a plan, a mockup, a report, a chart, a picture. Not for each file you edit, " +
  "nor for a short answer, which belongs in the chat. Write the file first, outside the project unless it is part of " +
  "it, and show the same path again after changing it to add a version. Markdown (.md) reads as a document, .html and " +
  ".svg run as a page, images and .diff files are drawn, and other text shows as code. A page must be one file with " +
  "its scripts, styles, images and fonts inside it: it has no network, no storage and no other files, and must fit a " +
  "phone. At most 10 MB.";

export const SESSION_ANSWER_DESCRIPTION =
  "Answer the question a session is stopped on, with what the user told you to answer. Only when they have: " +
  "never choose for them.";

export default function piosHarness(pi: ExtensionAPI): void {
  const sessions = sessionsClient(process.env);
  if (process.env.PIOS_PILOT === "1") {
    if (sessions) registerPilotTools(pi, sessions);
  } else if (process.env.PIOS_PROJECT === "1") {
    if (sessions) registerChatTools(pi, sessions, true);
  } else {
    const jobs = jobsClient(process.env);
    if (jobs) registerJobTools(pi, jobs);
    // One level only: a session another session started gets no way to start its own.
    if (sessions && process.env.PIOS_SUB_SESSION !== "1") registerSessionTools(pi, sessions);
    if (sessions && process.env.PIOS_PROJECT_NOTES === "1") registerNotesTool(pi, sessions);
    if (sessions) registerArtifactTool(pi, sessions);
  }

  pi.registerTool({
    name: "ask_user",
    label: "Ask user",
    description: ASK_USER_DESCRIPTION,
    parameters: askUserParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const questions = cleanQuestions(params.questions);
      if (questions.length === 0) {
        return { content: [{ type: "text", text: "ask_user needs at least one question." }], details: { answer: null } };
      }
      const value = await ctx.ui.input(askTitle(questions), encodeQuestions(questions), {
        timeout: askTimeoutMs(process.env),
        signal,
      });
      const text = formatAnswers(questions, value);
      return { content: [{ type: "text", text }], details: { answer: value ?? null } };
    },
  });
}

export function cleanQuestions(questions: AskQuestion[]): AskQuestion[] {
  return questions
    .filter((q) => q.question?.trim())
    .slice(0, MAX_QUESTIONS)
    .map((q) => {
      const options = q.options?.map((o) => o.trim()).filter(Boolean) ?? [];
      return { question: q.question.trim(), ...(options.length ? { options } : {}), ...(q.multi && options.length ? { multi: true } : {}) };
    });
}

/** What a client that doesn't know the card shows: every question, numbered when there are several. */
export function askTitle(questions: AskQuestion[]): string {
  const line = (q: AskQuestion) => (q.options?.length ? `${q.question} (${q.options.join(" / ")})` : q.question);
  return questions.length === 1 ? line(questions[0]!) : questions.map((q, i) => `${i + 1}. ${line(q)}`).join("\n");
}

/** One line per question, in the order asked, so the model reads the answers beside what it asked. */
export function formatAnswers(questions: AskQuestion[], value: string | undefined): string {
  if (value === undefined || !value.trim()) return "no answer";
  const answers = decodeAnswers(value);
  if (!answers) return questions.length === 1 ? value : `The user answered in their own words:\n${value}`;
  if (answers.every((a) => a === null)) return "no answer";
  if (questions.length === 1) {
    const only = answers[0];
    return only && only.picks.length === 0 && only.text ? only.text : (answerText(only) ?? "no answer");
  }
  return questions.map((q, i) => `${q.question} -> ${answerText(answers[i]) ?? "(skipped)"}`).join("\n");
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

export interface SubSessionView {
  /** "s1": what the model calls it. */
  handle: string;
  /** The full id, kept in the call's details for the apps, never in the text. */
  sessionId: string;
  name: string;
  cwd: string;
  status: string;
  waitingOnUser?: boolean;
  activity?: string;
  startedAt: number;
  endedAt?: number;
  answer?: string;
  /** Set when pilot started it for a project, whose chat it answers to. */
  project?: string;
}

export interface SessionsClient {
  call<T>(
    path: "start" | "result" | "read" | "list" | "answer" | "history" | "todos" | "projects" | "message" | "notes" | "artifact",
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T>;
}

/** The daemon's sub-session routes, when this pi was started by the daemon. */
export function sessionsClient(
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): SessionsClient | null {
  const base = env.PIOS_JOBS_URL;
  const token = env.PIOS_JOBS_TOKEN;
  if (!base || !token) return null;
  return {
    async call<T>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
      const response = await fetcher(new URL(`/agent/sessions/${path}`, base), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      const data = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
      if (!response.ok) throw new Error(data.message ?? data.error ?? `pios answered ${response.status}`);
      return data as T;
    },
  };
}

export function registerSessionTools(pi: ExtensionAPI, sessions: SessionsClient): void {
  pi.registerTool({
    name: "session_start",
    label: "Start session",
    description: SESSION_START_DESCRIPTION,
    parameters: sessionStartParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session } = await sessions.call<{ session: SubSessionView }>(
        "start",
        { sessionId: ctx.sessionManager.getSessionId(), prompt: params.prompt, name: params.name, cwd: params.cwd },
        signal,
      );
      const text =
        `Started session ${session.handle} ("${session.name}") in ${session.cwd}. Carry on with other work; ` +
        "its answer will reach you as a message when it finishes.";
      return {
        content: [{ type: "text", text }],
        details: { sessionId: session.sessionId, handle: session.handle, name: session.name },
      };
    },
  });

  registerFollowTools(pi, sessions);
}

/** Checking on a session and reading one, which a chat that steers does as any session does. */
function registerFollowTools(pi: ExtensionAPI, sessions: SessionsClient): void {
  pi.registerTool({
    name: "session_result",
    label: "Session result",
    description: SESSION_RESULT_DESCRIPTION,
    parameters: sessionResultParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session } = await sessions.call<{ session: SubSessionView }>(
        "result",
        { sessionId: ctx.sessionManager.getSessionId(), id: params.id, waitSeconds: params.wait_seconds },
        signal,
      );
      return {
        content: [{ type: "text", text: describeSession(session) }],
        details: { sessionId: session.sessionId, handle: session.handle, status: session.status },
      };
    },
  });

  pi.registerTool({
    name: "session_read",
    label: "Read session",
    description: SESSION_READ_DESCRIPTION,
    parameters: sessionReadParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const read = await sessions.call<{ session: { id: string; handle?: string; name?: string; cwd: string }; text: string }>(
        "read",
        { sessionId: ctx.sessionManager.getSessionId(), target: params.session, lastMessages: params.last_messages },
        signal,
      );
      const label = read.session.handle ?? read.session.id;
      const head = `Session ${label}${read.session.name ? ` ("${read.session.name}")` : ""} in ${read.session.cwd}:`;
      return {
        content: [{ type: "text", text: `${head}\n\n${read.text || "(no messages yet)"}` }],
        details: { session: label, name: read.session.name },
      };
    },
  });
}

export function registerPilotTools(pi: ExtensionAPI, sessions: SessionsClient): void {
  registerChatTools(pi, sessions, false);

  pi.registerTool({
    name: "projects",
    label: "Projects",
    description: PROJECTS_DESCRIPTION,
    parameters: projectsParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { projects } = await sessions.call<{ projects: ListedProject[] }>(
        "projects",
        { sessionId: ctx.sessionManager.getSessionId(), ...params },
        signal,
      );
      return { content: [{ type: "text", text: describeProjects(projects) }], details: {} };
    },
  });

  pi.registerTool({
    name: "project_message",
    label: "Message project",
    description: PROJECT_MESSAGE_DESCRIPTION,
    parameters: projectMessageParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { project } = await sessions.call<{ project: { projectId: string; name: string } }>(
        "message",
        { sessionId: ctx.sessionManager.getSessionId(), project: params.project, text: params.message },
        signal,
      );
      const text = `Passed on to the chat of "${project.name}", which answers the user there.`;
      return { content: [{ type: "text", text }], details: project };
    },
  });
}

/** For a project's chat, its tasks, and what those start. */
export function registerNotesTool(pi: ExtensionAPI, sessions: SessionsClient): void {
  pi.registerTool({
    name: "project_notes",
    label: "Project notes",
    description: PROJECT_NOTES_DESCRIPTION,
    parameters: projectNotesParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      if (params.write !== undefined) {
        await sessions.call("notes", { sessionId, write: params.write }, signal);
        return { content: [{ type: "text", text: "Saved." }], details: {} };
      }
      const { notes } = await sessions.call<{ notes: string }>("notes", { sessionId }, signal);
      return { content: [{ type: "text", text: notes || "(nothing written yet)" }], details: {} };
    },
  });
}

export function registerArtifactTool(pi: ExtensionAPI, sessions: SessionsClient): void {
  pi.registerTool({
    name: "artifact",
    label: "Artifact",
    description: ARTIFACT_DESCRIPTION,
    parameters: artifactParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const shown = await sessions.call<ShownArtifact>(
        "artifact",
        { sessionId: ctx.sessionManager.getSessionId(), path: params.path, title: params.title, update: params.update },
        signal,
      );
      return { content: [{ type: "text", text: describeArtifact(shown) }], details: { artifact: shown.artifact } };
    },
  });
}

export interface ShownArtifact {
  artifact: ArtifactRef;
  /** The file was as it was when last shown. */
  unchanged: boolean;
  /** What a page asks for that it can't load. */
  blocked: string[];
}

/** What came of showing a file, as the model reads it. */
export function describeArtifact({ artifact, unchanged, blocked }: ShownArtifact): string {
  const lines = [
    unchanged
      ? `"${artifact.title}" hasn't changed, so it is still version ${artifact.version} (artifact ${artifact.id}).`
      : `The user can open "${artifact.title}" from the chat: version ${artifact.version} (artifact ${artifact.id}). Don't repeat what is in it.`,
  ];
  if (blocked.length) {
    lines.push(`The page can't load these, as it has no network and no other files. Put them in the file and show it again: ${blocked.join(", ")}`);
  }
  return lines.join("\n");
}

/** What pilot and a project's chat share. Only the folders each may name differ. */
function registerChatTools(pi: ExtensionAPI, sessions: SessionsClient, project: boolean): void {
  if (project) registerNotesTool(pi, sessions);

  pi.registerTool({
    name: "sessions_list",
    label: "List sessions",
    description: project ? PROJECT_LIST_DESCRIPTION : SESSIONS_LIST_DESCRIPTION,
    parameters: (project ? projectListParameters : sessionsListParameters) as typeof sessionsListParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const listing = await sessions.call<SessionListing>(
        "list",
        { sessionId: ctx.sessionManager.getSessionId(), folder: params.folder },
        signal,
      );
      return {
        content: [{ type: "text", text: describeListing(listing) }],
        // The card is drawn from these, so a look-up of its own leaves none.
        details: params.show ? { sessions: listing.sessions } : {},
      };
    },
  });

  pi.registerTool({
    name: "session_start",
    label: "Start session",
    description: PILOT_START_DESCRIPTION,
    parameters: (project ? projectStartParameters : pilotStartParameters) as typeof pilotStartParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session } = await sessions.call<{ session: SubSessionView }>(
        "start",
        {
          sessionId: ctx.sessionManager.getSessionId(),
          prompt: params.prompt,
          name: params.name,
          cwd: params.folder,
          worktree: params.worktree,
          todo: params.todo,
          project: params.project,
        },
        signal,
      );
      // Its handle is one in the project's chat, and could be another session's here.
      const text = session.project
        ? `Started session "${session.name}" in ${session.cwd}. Its answer goes to the chat of the project "${session.project}".`
        : `Started session ${session.handle} ("${session.name}") in ${session.cwd}. Its answer will reach you as a message when it finishes.`;
      return {
        content: [{ type: "text", text }],
        details: { sessionId: session.sessionId, handle: session.handle, name: session.name },
      };
    },
  });

  registerFollowTools(pi, sessions);

  pi.registerTool({
    name: "chat_history",
    label: "Chat history",
    description: CHAT_HISTORY_DESCRIPTION,
    parameters: chatHistoryParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { text } = await sessions.call<{ text: string }>(
        "history",
        { sessionId: ctx.sessionManager.getSessionId(), ...params },
        signal,
      );
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "todos",
    label: "Todos",
    description: TODOS_DESCRIPTION,
    parameters: todosParameters,
    async execute(_toolCallId, { show, ...change }, signal, _onUpdate, ctx) {
      const { todos, changed } = await sessions.call<{ todos: Todo[]; changed: Todo[] }>(
        "todos",
        { sessionId: ctx.sessionManager.getSessionId(), ...change },
        signal,
      );
      const card = show ? todos : changed;
      return { content: [{ type: "text", text: describeTodos(todos) }], details: card.length ? { todos: card } : {} };
    },
  });

  pi.registerTool({
    name: "session_answer",
    label: "Answer session",
    description: SESSION_ANSWER_DESCRIPTION,
    parameters: sessionAnswerParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session } = await sessions.call<{ session: { id: string; handle?: string; name?: string } }>(
        "answer",
        { sessionId: ctx.sessionManager.getSessionId(), target: params.session, answers: params.answers },
        signal,
      );
      const label = session.handle ?? session.id;
      return {
        content: [{ type: "text", text: `Answered ${label}${session.name ? ` ("${session.name}")` : ""}; it is working again.` }],
        details: { session: label, name: session.name },
      };
    },
  });
}

export interface SessionListing {
  sessions: ListedSession[];
  /** Idle sessions beyond the ones listed. */
  moreIdle: number;
  folders: string[];
}

export interface ListedProject {
  projectId: string;
  name: string;
  cwd: string;
  archived: boolean;
  waiting: number;
  running: number;
}

/** The projects as the model reads them. */
export function describeProjects(projects: readonly ListedProject[]): string {
  if (!projects.length) return "There are no projects.";
  const line = (p: ListedProject) => {
    const tasks = [p.waiting && `${p.waiting} waiting on the user`, p.running && `${p.running} running`].filter(Boolean);
    return `- ${p.name}, in ${tilde(p.cwd)}${tasks.length ? `: ${tasks.join(", ")}` : ""}`;
  };
  const active = projects.filter((p) => !p.archived).map(line);
  const archived = projects.filter((p) => p.archived).map((p) => p.name);
  return [...active, ...(archived.length ? [`Archived: ${archived.join(", ")}`] : [])].join("\n");
}

const LIST_GROUPS = [
  { state: "needs_you", title: "Waiting on the user", detail: (text: string) => `asks: ${text}` },
  { state: "running", title: "Running", detail: (text: string) => `now: ${text}` },
  { state: "unread", title: "Finished, not read by the user yet", detail: (text: string) => `last said: ${text}` },
  { state: "idle", title: "Idle", detail: (text: string) => `last said: ${text}` },
] as const;

/** Every session worth telling about, as the model reads it. */
export function describeListing(listing: SessionListing, now = Date.now()): string {
  const lines: string[] = [];
  for (const group of LIST_GROUPS) {
    const rows = listing.sessions.filter((s) => s.state === group.state);
    if (!rows.length) continue;
    lines.push(`${group.title}:`);
    for (const s of rows) {
      const id = s.handle ? `${s.handle}, ${s.sessionId.slice(0, 8)}` : s.sessionId.slice(0, 8);
      const where = s.project ? `project ${s.project}` : tilde(s.cwd);
      lines.push(`- "${s.name}" [${id}] in ${where}, ${ago(now - s.at)}${s.detail ? `; ${group.detail(s.detail)}` : ""}`);
    }
    if (group.state === "idle" && listing.moreIdle) lines.push(`- and ${listing.moreIdle} older`);
  }
  if (!lines.length) lines.push("No sessions.");
  if (listing.folders.length) lines.push(`Folders you can start a session in: ${listing.folders.slice(0, 40).map(tilde).join(", ")}`);
  return lines.join("\n");
}

/** The todo list as the model reads it. */
export function describeTodos(todos: readonly Todo[]): string {
  if (!todos.length) return "The todo list is empty.";
  return todos.map((todo) => `${todo.number}. [${todo.done ? "x" : " "}] ${todo.text}`).join("\n");
}

function tilde(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function ago(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / (24 * 60))} days ago`;
}

/** A sub-session's state and answer, as the model reads it. */
export function describeSession(session: SubSessionView): string {
  if (session.status === "running") {
    const doing = session.waitingOnUser ? "is waiting on a question to the user" : session.activity ? `is working: ${session.activity}` : "is working";
    return `Session ${session.handle} ("${session.name}") ${doing}, ${Math.round((Date.now() - session.startedAt) / 1000)}s so far.`;
  }
  return `Session ${session.handle} ("${session.name}") ended: ${session.status}. Its last answer:\n${session.answer || "(none)"}`;
}

