import { homedir } from "node:os";
import type { ArtifactRef, ListedSession, Todo } from "@pios/protocol";
import type { JobView, StoppedView, SubSessionView } from "./daemon.ts";

/** What the daemon answers, as the model reads it. */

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
      lines.push(`- "${s.name}" [${id}] in ${where}, ${ago(now - s.at)}${s.detail ? `; ${group.detail(s.detail)}` : ""}${stillRunning(s)}`);
    }
    if (group.state === "idle" && listing.moreIdle) lines.push(`- and ${listing.moreIdle} older`);
  }
  if (!lines.length) lines.push("No sessions.");
  if (listing.folders.length) lines.push(`Folders you can start a session in: ${listing.folders.slice(0, 40).map(tilde).join(", ")}`);
  return lines.join("\n");
}

function stillRunning({ jobs, under }: ListedSession): string {
  const parts = [jobs && count(jobs, "background job"), under && `${count(under, "session")} it started`].filter(Boolean);
  return parts.length ? `; running under it: ${parts.join(", ")}` : "";
}

function count(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

/** What went down with a session, as the model reads it. */
export function describeStop(label: string, { working, jobs, sessions }: StoppedView): string {
  const parts = [jobs && count(jobs, "background job"), sessions && `${count(sessions, "session")} it started`].filter(Boolean).join(" and ");
  if (!working) return `${label} was not at work itself. Stopped ${parts}.`;
  return `Stopped ${label}${parts ? `, with ${parts}` : ""}.`;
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
