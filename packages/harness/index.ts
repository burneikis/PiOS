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
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Todo } from "@pios/protocol";
import { registerAskUser } from "./ask-user.ts";
import { jobsClient, sessionsClient, type JobsClient, type SessionsClient, type StoppedView, type SubSessionView } from "./daemon.ts";
import {
  describeArtifact,
  describeJob,
  describeListing,
  describeProjects,
  describeSession,
  describeStop,
  describeTodos,
  type ListedProject,
  type SessionListing,
  type ShownArtifact,
} from "./describe.ts";
import { reply } from "./reply.ts";
import * as spec from "./tool-specs.ts";

export default function piosHarness(pi: ExtensionAPI): void {
  const sessions = sessionsClient(process.env);
  if (process.env.PIOS_PILOT === "1") {
    if (sessions) registerPilotTools(pi, sessions);
  } else if (process.env.PIOS_PROJECT === "1") {
    if (sessions) registerProjectTools(pi, sessions);
  } else {
    const jobs = jobsClient(process.env);
    if (jobs) registerJobTools(pi, jobs);
    // One level only: a session another session started gets no way to start its own.
    if (sessions && process.env.PIOS_SUB_SESSION !== "1") registerSessionTools(pi, sessions);
    if (sessions && process.env.PIOS_PROJECT_NOTES === "1") registerNotesTool(pi, sessions);
    if (sessions) registerArtifactTool(pi, sessions);
  }

  registerAskUser(pi);
}

export function registerJobTools(pi: ExtensionAPI, jobs: JobsClient): void {
  pi.registerTool({
    name: "bash_background",
    label: "Background bash",
    description: spec.BASH_BACKGROUND_DESCRIPTION,
    parameters: spec.bashBackgroundParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const job = await jobs.call(
        "start",
        {
          sessionId: ownId(ctx),
          command: params.command,
          cwd: params.cwd,
          timeoutMinutes: params.timeout_minutes,
        },
        signal,
      );
      const text =
        `Started background job ${job.id} in ${job.cwd}. Carry on with other work; ` +
        "its result will reach you as a message when it ends.";
      return reply(text, { jobId: job.id, command: job.command });
    },
  });

  pi.registerTool({
    name: "background_job",
    label: "Background job",
    description: spec.BACKGROUND_JOB_DESCRIPTION,
    parameters: spec.backgroundJobParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const job = await jobs.call(
        params.action,
        { sessionId: ownId(ctx), jobId: params.job_id },
        signal,
      );
      return reply(describeJob(job), { jobId: job.id, status: job.status });
    },
  });
}

export function registerArtifactTool(pi: ExtensionAPI, sessions: SessionsClient): void {
  pi.registerTool({
    name: "artifact",
    label: "Artifact",
    description: spec.ARTIFACT_DESCRIPTION,
    parameters: spec.artifactParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const shown = await sessions.call<ShownArtifact>(
        "artifact",
        { sessionId: ownId(ctx), path: params.path, title: params.title, update: params.update },
        signal,
      );
      return reply(describeArtifact(shown), { artifact: shown.artifact });
    },
  });
}

export function registerSessionTools(pi: ExtensionAPI, sessions: SessionsClient): void {
  pi.registerTool({
    name: "session_start",
    label: "Start session",
    description: spec.SESSION_START_DESCRIPTION,
    parameters: spec.sessionStartParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session } = await sessions.call<{ session: SubSessionView }>(
        "start",
        { sessionId: ownId(ctx), prompt: params.prompt, name: params.name, cwd: params.cwd },
        signal,
      );
      const text =
        `Started session ${session.handle} ("${session.name}") in ${session.cwd}. Carry on with other work; ` +
        "its answer will reach you as a message when it finishes.";
      return reply(text, { sessionId: session.sessionId, handle: session.handle, name: session.name });
    },
  });

  registerFollowTools(pi, sessions);
}

/** Checking on a session and reading one, which a chat that steers does as any session does. */
function registerFollowTools(pi: ExtensionAPI, sessions: SessionsClient): void {
  pi.registerTool({
    name: "session_result",
    label: "Session result",
    description: spec.SESSION_RESULT_DESCRIPTION,
    parameters: spec.sessionResultParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session } = await sessions.call<{ session: SubSessionView }>(
        "result",
        { sessionId: ownId(ctx), id: params.id, waitSeconds: params.wait_seconds },
        signal,
      );
      return reply(describeSession(session), { sessionId: session.sessionId, handle: session.handle, status: session.status });
    },
  });

  pi.registerTool({
    name: "session_read",
    label: "Read session",
    description: spec.SESSION_READ_DESCRIPTION,
    parameters: spec.sessionReadParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const read = await sessions.call<{ session: { id: string; handle?: string; name?: string; cwd: string }; text: string }>(
        "read",
        { sessionId: ownId(ctx), target: params.session, lastMessages: params.last_messages },
        signal,
      );
      const label = read.session.handle ?? read.session.id;
      const head = `Session ${label}${read.session.name ? ` ("${read.session.name}")` : ""} in ${read.session.cwd}:`;
      return reply(`${head}\n\n${read.text || "(no messages yet)"}`, { session: label, name: read.session.name });
    },
  });
}

export function registerPilotTools(pi: ExtensionAPI, sessions: SessionsClient): void {
  registerChatTools(pi, sessions, PILOT_SPECS);

  pi.registerTool({
    name: "projects",
    label: "Projects",
    description: spec.PROJECTS_DESCRIPTION,
    parameters: spec.projectsParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { projects } = await sessions.call<{ projects: ListedProject[] }>(
        "projects",
        { sessionId: ownId(ctx), ...params },
        signal,
      );
      return reply(describeProjects(projects), {});
    },
  });

  pi.registerTool({
    name: "project_message",
    label: "Message project",
    description: spec.PROJECT_MESSAGE_DESCRIPTION,
    parameters: spec.projectMessageParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { project } = await sessions.call<{ project: { projectId: string; name: string } }>(
        "message",
        { sessionId: ownId(ctx), project: params.project, text: params.message },
        signal,
      );
      const text = `Passed on to the chat of "${project.name}", which answers the user there.`;
      return reply(text, project);
    },
  });
}

/** For a project's chat, its tasks, and what those start. */
export function registerNotesTool(pi: ExtensionAPI, sessions: SessionsClient): void {
  pi.registerTool({
    name: "project_notes",
    label: "Project notes",
    description: spec.PROJECT_NOTES_DESCRIPTION,
    parameters: spec.projectNotesParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const sessionId = ownId(ctx);
      if (params.write !== undefined) {
        await sessions.call("notes", { sessionId, write: params.write }, signal);
        return reply("Saved.", {});
      }
      const { notes } = await sessions.call<{ notes: string }>("notes", { sessionId }, signal);
      return reply(notes || "(nothing written yet)", {});
    },
  });
}

function registerProjectTools(pi: ExtensionAPI, sessions: SessionsClient): void {
  registerNotesTool(pi, sessions);
  registerChatTools(pi, sessions, PROJECT_SPECS);
}

/** Where a chat's tools differ: only pilot can name a project, or list another folder. */
interface ChatSpecs {
  listDescription: string;
  listParameters: typeof spec.sessionsListParameters;
  startParameters: typeof spec.pilotStartParameters;
}

const PILOT_SPECS: ChatSpecs = {
  listDescription: spec.SESSIONS_LIST_DESCRIPTION,
  listParameters: spec.sessionsListParameters,
  startParameters: spec.pilotStartParameters,
};

// A project's chat has fewer fields to fill in, and those it lacks are optional.
const PROJECT_SPECS: ChatSpecs = {
  listDescription: spec.PROJECT_LIST_DESCRIPTION,
  listParameters: spec.projectListParameters as unknown as typeof spec.sessionsListParameters,
  startParameters: spec.projectStartParameters as unknown as typeof spec.pilotStartParameters,
};

/** What pilot and a project's chat share. */
function registerChatTools(pi: ExtensionAPI, sessions: SessionsClient, specs: ChatSpecs): void {
  pi.registerTool({
    name: "sessions_list",
    label: "List sessions",
    description: specs.listDescription,
    parameters: specs.listParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const listing = await sessions.call<SessionListing>(
        "list",
        { sessionId: ownId(ctx), folder: params.folder },
        signal,
      );
      // The card is drawn from these, so a look-up of its own leaves none.
      return reply(describeListing(listing), params.show ? { sessions: listing.sessions } : {});
    },
  });

  pi.registerTool({
    name: "session_start",
    label: "Start session",
    description: spec.PILOT_START_DESCRIPTION,
    parameters: specs.startParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session } = await sessions.call<{ session: SubSessionView }>(
        "start",
        {
          sessionId: ownId(ctx),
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
      return reply(text, { sessionId: session.sessionId, handle: session.handle, name: session.name });
    },
  });

  registerFollowTools(pi, sessions);

  pi.registerTool({
    name: "chat_history",
    label: "Chat history",
    description: spec.CHAT_HISTORY_DESCRIPTION,
    parameters: spec.chatHistoryParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { text } = await sessions.call<{ text: string }>(
        "history",
        { sessionId: ownId(ctx), ...params },
        signal,
      );
      return reply(text, {});
    },
  });

  pi.registerTool({
    name: "todos",
    label: "Todos",
    description: spec.TODOS_DESCRIPTION,
    parameters: spec.todosParameters,
    async execute(_toolCallId, { show, ...change }, signal, _onUpdate, ctx) {
      const { todos, changed } = await sessions.call<{ todos: Todo[]; changed: Todo[] }>(
        "todos",
        { sessionId: ownId(ctx), ...change },
        signal,
      );
      const card = show ? todos : changed;
      return reply(describeTodos(todos), card.length ? { todos: card } : {});
    },
  });

  pi.registerTool({
    name: "session_answer",
    label: "Answer session",
    description: spec.SESSION_ANSWER_DESCRIPTION,
    parameters: spec.sessionAnswerParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session } = await sessions.call<{ session: { id: string; handle?: string; name?: string } }>(
        "answer",
        { sessionId: ownId(ctx), target: params.session, answers: params.answers },
        signal,
      );
      const text = `Answered ${labelled(session)}; it is working again.`;
      return reply(text, { session: session.handle ?? session.id, name: session.name });
    },
  });

  pi.registerTool({
    name: "session_stop",
    label: "Stop session",
    description: spec.SESSION_STOP_DESCRIPTION,
    parameters: spec.sessionStopParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { session, stopped } = await sessions.call<{ session: { id: string; handle?: string; name?: string }; stopped: StoppedView }>(
        "stop",
        { sessionId: ownId(ctx), target: params.session },
        signal,
      );
      return reply(describeStop(labelled(session), stopped), { session: session.handle ?? session.id, name: session.name });
    },
  });
}

function labelled(session: { id: string; handle?: string; name?: string }): string {
  return `${session.handle ?? session.id}${session.name ? ` ("${session.name}")` : ""}`;
}

function ownId(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionId();
}
