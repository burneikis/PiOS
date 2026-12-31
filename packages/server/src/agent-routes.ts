import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { readTranscript } from "@pios/pi-host";
import { TodoChangeSchema } from "@pios/protocol";
import { bearerToken } from "./auth.ts";
import { json, readJson } from "./http-io.ts";
import type { RouteContext } from "./http-routes.ts";
import { JobLimitError, type JobHost, type JobRecord } from "./jobs.ts";
import type { AgentChats } from "./server.ts";
import { findSession, shortId, type FoundSession } from "./session-lookup.ts";
import type { ChatRunner } from "./steering.ts";
import { SubSessionLimitError, transcriptText, type SubSessionHost } from "./sub-sessions.ts";

/**
 * Routes the harness calls from inside a session's pi, which holds the
 * daemon's job token rather than a device's. The session asking names itself.
 */

const JOBS_PREFIX = "/jobs/";
const SESSIONS_PREFIX = "/agent/sessions/";
/** A prompt, a command or a project's notes: generous, but bounded. */
const BODY_BYTES = 64 * 1024;

const MAX_WAIT_SECONDS = 600;
const WAIT_POLL_MS = 500;
const DEFAULT_LAST_MESSAGES = 20;
const MAX_LAST_MESSAGES = 100;
const JOB_TAIL_LINES = 30;

interface Reply {
  status: number;
  body: unknown;
}

export function isAgentRoute(url: URL): boolean {
  return url.pathname.startsWith(JOBS_PREFIX) || url.pathname.startsWith(SESSIONS_PREFIX);
}

export async function agentRoute(ctx: RouteContext, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const reply = await answer(ctx, url, req);
  json(res, reply.status, reply.body);
}

async function answer(ctx: RouteContext, url: URL, req: IncomingMessage): Promise<Reply> {
  const forJobs = url.pathname.startsWith(JOBS_PREFIX);
  const { jobs, subSessions: host, startSubSession } = ctx;
  if (!jobs || (!forJobs && (!host || !startSubSession))) return refusal(404, "not_found");
  if (!jobs.checkToken(bearerToken(req.headers.authorization))) return refusal(401, "unauthorized");
  if (req.method !== "POST") return refusal(405, "method_not_allowed");
  const args = new Args(await readJson(req, BODY_BYTES));
  const sessionId = args.string("sessionId");
  if (!sessionId) return refusal(400, "bad_request", "sessionId is required");

  if (forJobs) {
    const route = JOB_ROUTES.get(url.pathname.slice(JOBS_PREFIX.length));
    return await (route ?? unknownJobRoute)({ ctx, jobs, sessionId, args });
  }
  const route = SESSION_ROUTES.get(url.pathname.slice(SESSIONS_PREFIX.length));
  if (!route) return refusal(404, "not_found");
  const runner = ctx.chats?.find(sessionId);
  return await route({ ctx, host: host!, sessionId: runner?.chat.id ?? sessionId, runner, args });
}

/** The fields of a request body, each read as the type it should have. */
class Args {
  readonly body: Record<string, unknown> | null;

  constructor(body: Record<string, unknown> | null) {
    this.body = body;
  }

  /** As sent, or empty when it is missing or no string. */
  string(key: string): string {
    const value = this.body?.[key];
    return typeof value === "string" ? value : "";
  }

  text(key: string): string {
    return this.string(key).trim();
  }

  optionalText(key: string): string | undefined {
    return this.text(key) || undefined;
  }

  number(key: string): number | undefined {
    const value = this.body?.[key];
    return typeof value === "number" ? value : undefined;
  }
}

function ok(body: unknown): Reply {
  return { status: 200, body };
}

function refusal(status: number, error: string, message?: string): Reply {
  return { status, body: { error, message } };
}

/** What an operation came to: its result, or why it was refused. */
function outcome(result: object): Reply {
  return "error" in result ? refusal(409, "refused", String(result.error)) : ok(result);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Background jobs. A job belongs to the session that started it, and only
 * that session can see or stop it.
 */
interface JobCall {
  ctx: RouteContext;
  jobs: JobHost;
  sessionId: string;
  args: Args;
}

const JOB_ROUTES = new Map<string, (call: JobCall) => Promise<Reply> | Reply>([
  ["start", startJob],
  ["status", (call) => withOwnJob(call, (job) => ok({ job: jobView(call.jobs, job) }))],
  ["stop", (call) => withOwnJob(call, (job) => stopJob(call, job))],
]);

async function startJob({ ctx, jobs, sessionId, args }: JobCall): Promise<Reply> {
  const command = args.text("command");
  if (!command) return refusal(400, "bad_request", "command is required");
  const home = ctx.registry.get(sessionId)?.info.cwd || (await ctx.index.find(sessionId))?.cwd;
  if (!home) return refusal(404, "unknown_session");
  try {
    const cwd = args.text("cwd") ? resolvePath(home, args.text("cwd")) : home;
    const job = jobs.start({ sessionId, command, cwd, timeoutMinutes: args.number("timeoutMinutes") });
    return ok({ job: jobView(jobs, job) });
  } catch (error) {
    if (error instanceof JobLimitError) return refusal(429, "too_many_jobs", error.message);
    throw error;
  }
}

function stopJob({ jobs }: JobCall, job: JobRecord): Reply {
  jobs.stop(job.id, "agent");
  return ok({ job: jobView(jobs, job) });
}

function unknownJobRoute(call: JobCall): Reply {
  return withOwnJob(call, () => refusal(404, "not_found"));
}

function withOwnJob({ jobs, sessionId, args }: JobCall, reply: (job: JobRecord) => Reply): Reply {
  const id = args.string("jobId");
  const job = jobs.get(id);
  if (!job || job.sessionId !== sessionId) return refusal(404, "unknown_job", `no job ${id} in this session`);
  return reply(job);
}

function jobView(jobs: JobHost, job: JobRecord) {
  return {
    id: job.id,
    command: job.command,
    cwd: job.cwd,
    status: job.status,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    exitCode: job.exitCode,
    logPath: job.logPath,
    tail: jobs.tail(job.id, JOB_TAIL_LINES),
  };
}

interface SessionCall {
  ctx: RouteContext;
  host: SubSessionHost;
  /** The session asking, or the chat when it is one of the pi sessions behind a chat. */
  sessionId: string;
  /** Set when a chat asks. */
  runner?: ChatRunner;
  args: Args;
}

interface PilotCall extends SessionCall {
  chats: AgentChats;
}

interface ChatCall extends PilotCall {
  runner: ChatRunner;
}

const SESSION_ROUTES = new Map<string, (call: SessionCall) => Promise<Reply>>([
  ["start", startSession],
  ["result", sessionResult],
  ["read", readSession],
  ["notes", projectNotes],
  ["artifact", showArtifact],
  ["projects", forPilot(projects)],
  ["message", forPilot(messageProject)],
  ["list", forChats(listSessions)],
  ["answer", forChats(answerSession)],
  ["stop", forChats(stopSession)],
  ["history", forChats(chatHistory)],
  ["todos", forChats(changeTodos)],
]);

function forPilot(route: (call: PilotCall) => Promise<Reply>) {
  return async (call: SessionCall): Promise<Reply> => {
    const { chats } = call.ctx;
    if (!chats || call.sessionId !== chats.pilotId) return refusal(403, "forbidden", "only pilot can do that");
    return await route({ ...call, chats });
  };
}

function forChats(route: (call: ChatCall) => Promise<Reply>) {
  return async (call: SessionCall): Promise<Reply> => {
    const { ctx, runner } = call;
    if (!ctx.chats || !runner || !ctx.answerSession) {
      return refusal(403, "forbidden", "only pilot and a project's chat can do that");
    }
    return await route({ ...call, chats: ctx.chats, runner });
  };
}

async function startSession({ ctx, host, sessionId, args }: SessionCall): Promise<Reply> {
  const prompt = args.text("prompt");
  if (!prompt) return refusal(400, "bad_request", "prompt is required");
  try {
    const record = await ctx.startSubSession!(sessionId, {
      prompt,
      name: args.optionalText("name"),
      cwd: args.optionalText("cwd"),
      worktree: args.optionalText("worktree"),
      todo: args.number("todo"),
      project: args.optionalText("project"),
    });
    const project = record.byPilot ? ctx.chats?.projectOf(record.id) : undefined;
    return ok({ session: { ...subSessionView(host, record.id), project } });
  } catch (error) {
    if (error instanceof SubSessionLimitError) return refusal(429, "refused", error.message);
    throw error;
  }
}

async function sessionResult({ host, sessionId, args }: SessionCall): Promise<Reply> {
  const asked = args.text("id");
  const record = host.find(sessionId, asked);
  if (!record) return refusal(404, "unknown_session", `no sub-session ${asked} started by this session`);
  const deadline = Date.now() + clamp(args.number("waitSeconds") ?? 0, 0, MAX_WAIT_SECONDS) * 1000;
  while (host.get(record.id)?.status === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
  }
  return ok({ session: subSessionView(host, record.id) });
}

async function showArtifact({ ctx, sessionId, args }: SessionCall): Promise<Reply> {
  const record = ctx.registry.get(sessionId)?.info ?? (await ctx.index.find(sessionId));
  if (!record?.cwd) return refusal(404, "unknown_session", "this session is not one pios knows");
  const path = args.text("path");
  if (!path) return refusal(400, "bad_request", "path is required");
  return outcome(
    await ctx.artifacts.show({
      sessionId,
      cwd: record.cwd,
      path: resolvePath(record.cwd, path.replace(/^~(?=\/|$)/, homedir())),
      title: args.optionalText("title"),
      update: args.optionalText("update"),
      mayChange: (owner) => (ctx.chats?.sight(sessionId, owner) ?? "all") === "all",
    }),
  );
}

async function readSession({ ctx, host, sessionId, args }: SessionCall): Promise<Reply> {
  const last = clamp(Math.round(args.number("lastMessages") ?? DEFAULT_LAST_MESSAGES), 1, MAX_LAST_MESSAGES);
  const found = await findSession(ctx, host, sessionId, args.text("target"));
  if ("error" in found) return refusal(404, "unknown_session", found.error);
  const transcript = found.file ? readTranscript(found.file) : null;
  const entries = transcript?.entries ?? (await ctx.registry.get(found.id)?.getEntries())?.entries ?? [];
  return ok({
    session: { ...sessionLabel(host, sessionId, found), cwd: found.cwd },
    text: transcriptText(entries, last),
  });
}

async function projectNotes({ ctx, sessionId, args }: SessionCall): Promise<Reply> {
  const notes = ctx.chats?.notes(sessionId);
  if (!notes) return refusal(403, "forbidden", "this session is part of no project");
  if (typeof args.body?.write !== "string") return ok({ notes: await notes.read(sessionId) });
  return outcome(await notes.write(sessionId, args.body.write));
}

/** Pilot's hand on the projects: it makes and names them, and is told how each stands. */
async function projects({ chats, host, args }: PilotCall): Promise<Reply> {
  const refused = await changeProjects(chats, args);
  return outcome(refused ?? { projects: projectListing(chats, host) });
}

async function changeProjects(chats: AgentChats, args: Args): Promise<{ error: string } | undefined> {
  const action = args.text("action");
  if (!action || action === "list") return undefined;
  if (action === "create") {
    const made = await chats.createProject({ name: args.text("name"), folder: args.optionalText("folder") });
    return "error" in made ? made : undefined;
  }
  const name = args.text("project");
  const found = action === "restore" ? findArchived(chats, name) : chats.projects.find(name);
  if ("error" in found) return found;
  const change = { rename: { name: args.text("name") }, archive: { archived: true }, restore: { archived: false } }[action];
  if (!change) return { error: `There is no action "${action}".` };
  const result = chats.projects.update(found.id, change);
  return "error" in result ? result : undefined;
}

function findArchived(chats: AgentChats, name: string) {
  const wanted = name.toLowerCase();
  const found = chats.projects.list().find((project) => project.archivedAt && project.name.toLowerCase() === wanted);
  return found ?? { error: "No archived project has that name." };
}

function projectListing(chats: AgentChats, host: SubSessionHost) {
  const tasks = host.list();
  return chats.projects.list().map((project) => {
    const own = tasks.filter((task) => task.parentId === project.id);
    return {
      projectId: project.id,
      name: project.name,
      cwd: project.cwd,
      archived: project.archivedAt !== undefined,
      waiting: own.filter((task) => task.waiting).length,
      running: own.filter((task) => task.busy && !task.waiting).length,
    };
  });
}

async function messageProject({ chats, args }: PilotCall): Promise<Reply> {
  const text = args.text("text");
  if (!text) return outcome({ error: "There is no message to pass on." });
  const project = chats.projects.find(args.text("project"));
  if ("error" in project) return outcome(project);
  const result = await chats.passOn(project, text);
  return outcome("error" in result ? result : { project: { projectId: project.id, name: project.name } });
}

async function listSessions({ chats, runner, args }: ChatCall): Promise<Reply> {
  const listing = await chats.list(runner.chat, { folder: args.optionalText("folder") });
  return "error" in listing ? refusal(404, "unknown_folder", listing.error) : ok(listing);
}

async function answerSession({ ctx, host, sessionId, args }: ChatCall): Promise<Reply> {
  const given = args.body?.answers;
  const answers = Array.isArray(given) ? given.filter((a): a is string => typeof a === "string") : [];
  if (!answers.some((a) => a.trim())) return refusal(400, "bad_request", "answers is required");
  const found = await findSession(ctx, host, sessionId, args.text("target"));
  if ("error" in found) return refusal(404, "unknown_session", found.error);
  const result = ctx.answerSession!(found.id, answers);
  if ("error" in result) return refusal(409, "not_answered", result.error);
  return ok({ session: sessionLabel(host, sessionId, found) });
}

async function stopSession({ ctx, host, sessionId, args }: ChatCall): Promise<Reply> {
  const found = await findSession(ctx, host, sessionId, args.text("target"), { unseen: true });
  if ("error" in found) return refusal(404, "unknown_session", found.error);
  const stopped = await ctx.stopSession!(found.id, sessionId);
  if ("error" in stopped) return refusal(409, "not_stopped", stopped.error);
  return ok({ session: sessionLabel(host, sessionId, found), stopped });
}

async function chatHistory({ runner, args }: ChatCall): Promise<Reply> {
  const text = await runner.history({
    query: args.text("query"),
    before: args.number("before"),
    around: args.number("around"),
    limit: args.number("limit"),
  });
  return ok({ text });
}

async function changeTodos({ chats, runner, args }: ChatCall): Promise<Reply> {
  const change = TodoChangeSchema.safeParse(args.body);
  if (!change.success) return refusal(400, "bad_request", "that is not a change to the todos");
  const { add, update, remove } = change.data;
  const todos = chats.todos(runner.chat);
  const changes = Boolean(add?.length || update?.length || remove?.length);
  const result = changes ? todos.apply(change.data) : { changed: [] };
  if ("error" in result) return refusal(404, "unknown_todo", result.error);
  return ok({ todos: todos.list(), changed: result.changed });
}

/** How the agent that asked can name a session from here on. */
function sessionLabel(host: SubSessionHost, askerId: string, found: FoundSession) {
  return { id: shortId(found.id), handle: host.find(askerId, found.id)?.handle, name: found.name };
}

function subSessionView(host: SubSessionHost, id: string) {
  const record = host.get(id)!;
  const live = host.list().find((s) => s.sessionId === id);
  return {
    handle: record.handle,
    // For the harness to keep with the call, where the apps find it; the
    // model only ever sees the handle.
    sessionId: record.id,
    name: record.name,
    cwd: record.cwd,
    status: record.status,
    waitingOnUser: live?.waiting ?? false,
    activity: live?.activity,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    answer: record.status === "running" ? undefined : record.answer ?? "",
  };
}
