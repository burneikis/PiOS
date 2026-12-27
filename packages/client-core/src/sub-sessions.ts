import type { ServerFrame, SubSession } from "@pios/protocol";
import { Listeners } from "./listeners.ts";
import { readVersioned, writeVersioned, type StorageAdapter } from "./storage.ts";

const KEY = "pios.subSessions";
const VERSION = 1;

/**
 * Sessions that other sessions started, as the daemon last reported them:
 * which session started each, and what each is doing now.
 *
 * Remembered across launches: the cards in a chat are drawn from these, and
 * without them it opens on other rows and jumps once the socket is up.
 */
export class SubSessionStore {
  private sessions: SubSession[];
  private readonly storage: StorageAdapter;
  private readonly handlers = new Listeners<[readonly SubSession[]]>();

  constructor(storage: StorageAdapter) {
    this.storage = storage;
    this.sessions = readVersioned<SubSession[]>(storage, KEY, VERSION, []);
  }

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
    writeVersioned(this.storage, KEY, VERSION, this.sessions);
    this.handlers.emit(this.sessions);
    return true;
  }
}
