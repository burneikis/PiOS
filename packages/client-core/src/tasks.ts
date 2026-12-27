import { questionsOf, type SubSession } from "@pios/protocol";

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
    const worker = [session, ...children].find((s) => s.busy ?? s.status === "running");
    const failed = !worker && session.status !== "done" && session.status !== "running";
    const task = { session, under: children.length, failed };
    if (asker) {
      const question = asker.dialog && (questionsOf(asker.dialog)?.[0]?.question ?? asker.dialog.title);
      tasks.needsYou.push({ ...task, detail: question ? `asks: ${question}` : `${asker === session ? "" : `${asker.name} `}asks a question` });
    } else if (worker) {
      tasks.working.push({ ...task, detail: worker.activity });
    } else if (now - (session.endedAt ?? session.startedAt) < SHOWN_MS) {
      tasks.finished.push({ ...task, detail: failed ? ENDED[session.status] : session.outcome });
    }
  }
  tasks.finished.sort((a, b) => (b.session.endedAt ?? 0) - (a.session.endedAt ?? 0));
  return tasks;
}

const ENDED: Partial<Record<SubSession["status"], string>> = {
  failed: "stopped on an error",
  stopped: "stopped by you",
  interrupted: "stopped by a restart",
};
