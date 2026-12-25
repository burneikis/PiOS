import type { ServerFrame, SubSession } from "@pios/protocol";
import { Listeners } from "./listeners.ts";

/**
 * Sessions that other sessions started, as the daemon last reported them:
 * which session started each, and what each is doing now.
 */
export class SubSessionStore {
  private sessions: SubSession[] = [];
  private readonly handlers = new Listeners<[readonly SubSession[]]>();

  all(): readonly SubSession[] {
    return this.sessions;
  }

  get(sessionId: string): SubSession | undefined {
    return this.sessions.find((s) => s.sessionId === sessionId);
  }

  /** The sessions one session started, oldest first, as it started them. */
  childrenOf(parentId: string): SubSession[] {
    return this.sessions.filter((s) => s.parentId === parentId).sort((a, b) => a.startedAt - b.startedAt);
  }

  subscribe(handler: (sessions: readonly SubSession[]) => void): () => void {
    return this.handlers.add(handler);
  }

  /** True when the frame was the sub-session list. */
  onFrame(frame: ServerFrame): boolean {
    if (frame.type !== "sub_sessions") return false;
    const skew = frame.now === undefined ? 0 : Date.now() - frame.now;
    this.sessions = frame.sessions.map((s) => ({
      ...s,
      startedAt: s.startedAt + skew,
      endedAt: s.endedAt === undefined ? undefined : s.endedAt + skew,
    }));
    this.handlers.emit(this.sessions);
    return true;
  }
}
