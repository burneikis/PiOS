import { readFileSync } from "node:fs";
import { writePrivateJson } from "./private-file.ts";

/** Older than this many finished turns, a session is no news any more. */
const KEEP = 200;
const VERSION = 1;

/**
 * Sessions whose last turn ended with no device showing them.
 *
 * Each device keeps its own read marks for its list; this is the machine's
 * answer, for an agent asked what the user has not read yet.
 */
export class UnreadSessions {
  private readonly path: string;
  private readonly sessions = new Map<string, number>();

  constructor(path: string) {
    this.path = path;
    try {
      const data = JSON.parse(readFileSync(path, "utf8")) as { v?: unknown; sessions?: unknown };
      if (data.v !== VERSION || !data.sessions || typeof data.sessions !== "object") return;
      for (const [id, at] of Object.entries(data.sessions)) if (typeof at === "number") this.sessions.set(id, at);
    } catch {
      // Missing or unreadable: nothing is known to be unread.
    }
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** When its unread turn ended. */
  at(sessionId: string): number | undefined {
    return this.sessions.get(sessionId);
  }

  ended(sessionId: string, watched: boolean, at = Date.now()): void {
    const had = this.sessions.delete(sessionId);
    if (!watched) this.sessions.set(sessionId, at);
    for (const id of [...this.sessions.keys()].slice(0, Math.max(0, this.sessions.size - KEEP))) this.sessions.delete(id);
    if (!watched || had) this.save();
  }

  read(sessionIds: Iterable<string>): void {
    let changed = false;
    for (const id of sessionIds) changed = this.sessions.delete(id) || changed;
    if (changed) this.save();
  }

  private save(): void {
    writePrivateJson(this.path, { v: VERSION, sessions: Object.fromEntries(this.sessions) });
  }
}
