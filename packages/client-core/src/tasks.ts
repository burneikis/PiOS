import { questionsOf, type BackgroundJob, type SubSession } from "@pios/protocol";

/**
 * Tasks: the sessions pilot or a project's chat started, each with the
 * sessions under it.
 * How one stands is worked out from what they are doing, so it can't be wrong
 * for want of someone marking it.
 */
export interface PilotTask {
  session: SubSession;
  /** How many sessions it started itself. */
  under: number;
  /** What it asks, does or said last. */
  detail?: string;
  failed: boolean;
}

export interface PilotTasks {
  needsYou: PilotTask[];
  working: PilotTask[];
  /** The last week's, newest first. */
  finished: PilotTask[];
}

const SHOWN_MS = 7 * 24 * 60 * 60_000;

/** `chatIds` says whose tasks: pilot's own id, the projects', or both. */
export function pilotTasks(sessions: readonly SubSession[], chatIds: readonly string[], now = Date.now()): PilotTasks {
  const tasks: PilotTasks = { needsYou: [], working: [], finished: [] };
  const newest = sessions.filter((s) => chatIds.includes(s.parentId)).sort((a, b) => b.startedAt - a.startedAt);
  for (const session of newest) {
    const children = sessions.filter((s) => s.parentId === session.sessionId);
    const asker = [session, ...children].find((s) => s.waiting);
    const worker = [session, ...children].find(atWork);
    const failed = !worker && session.status !== "done" && session.status !== "running";
    const task = { session, under: children.length, failed };
    if (asker) {
      const question = questionOf(asker);
      tasks.needsYou.push({ ...task, detail: question ?? `${asker === session ? "" : `${asker.name} `}asks a question` });
    } else if (worker) {
      tasks.working.push({ ...task, detail: worker.activity });
    } else if (now - (session.endedAt ?? session.startedAt) < SHOWN_MS) {
      tasks.finished.push({ ...task, detail: failed ? ENDED[session.status] : session.outcome });
    }
  }
  tasks.finished.sort((a, b) => (b.session.endedAt ?? 0) - (a.session.endedAt ?? 0));
  return tasks;
}

/** A session under a chat that works now, or waits on the user in the middle of it. */
export interface RunningSession {
  session: SubSession;
  /** The task that started it, when it is not a task itself. */
  under?: string;
  /** What it asks or does. */
  detail?: string;
}

/** What runs under a chat: its tasks, each followed by the sessions it started. */
export function runningSessions(sessions: readonly SubSession[], chatId: string): RunningSession[] {
  return sessionsUnder(sessions, chatId)
    .filter(({ session }) => session.waiting || atWork(session))
    .map(({ session, under }) => ({
      session,
      under,
      detail: session.waiting ? (questionOf(session) ?? "asks a question") : session.activity,
    }));
}

/** A chat's tasks, newest first, each followed by the sessions it started. */
function sessionsUnder(sessions: readonly SubSession[], chatId: string): { session: SubSession; under?: string }[] {
  return sessions
    .filter((s) => s.parentId === chatId)
    .sort((a, b) => b.startedAt - a.startedAt)
    .flatMap((task) => [
      { session: task },
      ...sessions.filter((s) => s.parentId === task.sessionId).map((session) => ({ session, under: task.name })),
    ]);
}

export interface ListedJob {
  job: BackgroundJob;
  /** The session that runs it, where the list is of several sessions' jobs. */
  session?: string;
}

/** The jobs of a chat's tasks and of the sessions they started. */
export function jobsUnder(jobs: readonly BackgroundJob[], sessions: readonly SubSession[], chatId: string): ListedJob[] {
  const names = new Map(sessionsUnder(sessions, chatId).map(({ session }) => [session.sessionId, session.name]));
  return jobs.filter((job) => names.has(job.sessionId)).map((job) => ({ job, session: names.get(job.sessionId) }));
}

const JOBS_SHOWN = 8;

/** Every running job, and after those the latest ended ones there is room for. */
export function shownJobs(jobs: readonly ListedJob[]): ListedJob[] {
  const newest = [...jobs].sort((a, b) => b.job.startedAt - a.job.startedAt);
  const running = newest.filter(({ job }) => job.status === "running");
  const ended = newest.filter(({ job }) => job.status !== "running");
  return [...running, ...ended.slice(0, Math.max(0, JOBS_SHOWN - running.length))];
}

function atWork(session: SubSession): boolean {
  return session.busy ?? session.status === "running";
}

function questionOf({ dialog }: SubSession): string | undefined {
  const question = dialog && (questionsOf(dialog)?.[0]?.question ?? dialog.title);
  return question ? `asks: ${question}` : undefined;
}

const ENDED: Partial<Record<SubSession["status"], string>> = {
  failed: "stopped on an error",
  stopped: "stopped by you",
  interrupted: "stopped by a restart",
};
