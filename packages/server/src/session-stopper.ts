import type { SessionRegistry } from "@pios/pi-host";
import type { JobHost } from "./jobs.ts";
import type { SubSessionHost } from "./sub-sessions.ts";

export interface SessionStopperDeps {
  registry: SessionRegistry;
  jobs: JobHost;
  subSessions: SubSessionHost;
  isChat: (sessionId: string) => boolean;
}

export interface Stopped {
  /** Whether the session itself was at work, not only what it left running. */
  working: boolean;
  /** Background jobs stopped, those of the sessions it started among them. */
  jobs: number;
  /** Sessions it started that were stopped with it. */
  sessions: number;
}

/**
 * Stops a session with all it has going: its turn, its background jobs, and
 * the sessions it started with theirs. It can be written to again afterwards.
 *
 * None of what goes down with it reports back to it: a job's result or a
 * sub-session's answer would wake it to go on with the work.
 */
export class SessionStopper {
  private readonly deps: SessionStopperDeps;

  constructor(deps: SessionStopperDeps) {
    this.deps = deps;
  }

  /** `askedBy` is the chat whose agent does it, and so needs no telling. Without it the user did it in an app. */
  async stop(sessionId: string, askedBy?: string): Promise<Stopped | { error: string }> {
    const { isChat, subSessions } = this.deps;
    if (isChat(sessionId)) return { error: "That is a chat, not a session it started." };
    const by = askedBy === undefined ? "user" : "agent";
    if (askedBy !== undefined && subSessions.get(sessionId)?.parentId === askedBy) subSessions.mute(sessionId);
    const silence = () => {
      const children = subSessions.startedBy(sessionId);
      for (const id of children) subSessions.mute(id);
      return children;
    };
    silence();
    // Itself first, so that it starts nothing more while the rest goes down.
    const own = await this.halt(sessionId, by);
    const under = await Promise.all(silence().map((id) => this.halt(id, by)));
    const stopped = {
      working: own.working,
      jobs: [own, ...under].reduce((sum, one) => sum + one.jobs, 0),
      sessions: under.filter((one) => one.working).length,
    };
    if (!stopped.working && !stopped.jobs && !stopped.sessions) return { error: "That session isn't running, and has nothing running." };
    return stopped;
  }

  private async halt(sessionId: string, by: "user" | "agent"): Promise<{ working: boolean; jobs: number }> {
    const { registry, jobs, subSessions } = this.deps;
    const before = jobs.stopAll(sessionId, by);
    const session = registry.get(sessionId);
    const live = session !== undefined && (session.info.status === "running" || session.pendingDialogs.length > 0);
    if (live) await session.interrupt();
    const working = live || subSessions.cancel(sessionId);
    // One may have been on its way as the turn ended.
    return { working, jobs: before + jobs.stopAll(sessionId, by) };
  }
}
