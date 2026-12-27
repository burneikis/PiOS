import type { ServerFrame, SessionSummary } from "@pios/protocol";
import { Listeners } from "./listeners.ts";
import { readVersioned, writeVersioned, type StorageAdapter } from "./storage.ts";

export interface Pilot {
  sessionId: string;
  cwd: string;
  /** The chat's state, worded like any session's. */
  session: SessionSummary;
  /** The last thing worth a notification, on the daemon's clock. */
  alert?: { text: string; at: number };
  /** False while all there is of it is what the last run remembered. */
  live: boolean;
}

interface Saved {
  sessionId: string;
  cwd: string;
  summary?: SessionSummary;
}

const KEY = "pios.pilot";
const VERSION = 1;

/**
 * The machine's pilot chat, or null while it is not known to have one.
 *
 * Remembered across launches, so the way in is there before the socket is. A
 * daemon that has no pilot sends nothing about it, so one that connected and
 * then answered for its sessions without a word of pilot has none.
 */
export class PilotStore {
  private pilot: Pilot | null;
  private saved: string;
  private confirmed = true;
  private readonly storage: StorageAdapter;
  private readonly handlers = new Listeners<[Pilot | null]>();

  constructor(storage: StorageAdapter) {
    this.storage = storage;
    const saved = readVersioned<Saved | null>(storage, KEY, VERSION, null);
    this.saved = JSON.stringify(saved);
    this.pilot = saved
      ? {
          sessionId: saved.sessionId,
          cwd: saved.cwd,
          // Its model with it, so the composer reads the same from the start.
          // Not what it was doing, which nobody knows yet.
          session: summaryOf(saved, saved.summary && { ...saved.summary, status: "cold", awaitingInput: false }),
          live: false,
        }
      : null;
  }

  get(): Pilot | null {
    return this.pilot;
  }

  subscribe(handler: (pilot: Pilot | null) => void): () => void {
    return this.handlers.add(handler);
  }

  onFrame(frame: ServerFrame): void {
    switch (frame.type) {
      case "welcome":
        this.confirmed = false;
        return;
      case "sessions":
        if (!this.confirmed && this.pilot) this.set(null);
        this.confirmed = true;
        return;
      case "pilot":
        this.confirmed = true;
        this.set({
          sessionId: frame.sessionId,
          cwd: frame.cwd,
          session: summaryOf(frame, frame.summary),
          alert: frame.alert,
          live: true,
        });
        return;
      case "session_state":
        if (!this.pilot || frame.sessionId !== this.pilot.sessionId) return;
        this.set({ ...this.pilot, session: summaryOf(this.pilot, frame.summary) });
        return;
      default:
        return;
    }
  }

  private set(next: Pilot | null): void {
    const saved: Saved | null = next && {
      sessionId: next.sessionId,
      cwd: next.cwd,
      summary: next.session,
    };
    const text = JSON.stringify(saved);
    if (text !== this.saved) writeVersioned(this.storage, KEY, VERSION, saved);
    this.saved = text;
    this.pilot = next;
    this.handlers.emit(next);
  }
}

function summaryOf({ sessionId, cwd }: { sessionId: string; cwd: string }, summary?: SessionSummary): SessionSummary {
  return chatSummary({ projectId: sessionId, name: "pilot", cwd }, summary);
}

/**
 * How a chat that steers stands, by its own name. It loads no project's
 * files, so whether its folder is trusted is no question to put to anyone.
 */
export function chatSummary(chat: { projectId: string; name: string; cwd: string }, summary?: SessionSummary): SessionSummary {
  if (summary) return { ...summary, name: chat.name, trusted: true };
  return {
    sessionId: chat.projectId,
    name: chat.name,
    cwd: chat.cwd,
    status: "cold",
    awaitingInput: false,
    trusted: true,
    leafId: null,
    lastSeq: 0,
    updatedAt: 0,
    thinkingLevels: [],
  };
}
