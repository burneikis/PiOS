import { randomUUID } from "node:crypto";

/** One of the pi sessions a chat runs over, and what it was told on starting. */
export interface Stretch {
  id: string;
  handover?: string;
}

/**
 * A chat that steers sessions and does no work itself: pilot, or a project's.
 *
 * It has an id the daemon keeps for good. Behind it is a chain of ordinary pi
 * sessions, the first under that same id: after a quiet spell the next message
 * starts a new one, so the agent's context never grows into months of chat.
 * Only the daemon knows; clients see one session. It has no process, and no
 * file, until its first message.
 */
export abstract class SteeringChat {
  readonly id: string;
  /** What it is called wherever a session's name shows, notifications included. */
  abstract readonly name: string;
  abstract readonly cwd: string;
  protected readonly stretches: Stretch[];

  constructor(stretches: Stretch[] = []) {
    this.stretches = stretches.length ? stretches : [{ id: randomUUID() }];
    this.id = this.stretches[0]!.id;
  }

  protected abstract save(): void;

  /** The pi sessions behind the chat, oldest first. */
  get fileIds(): string[] {
    return this.stretches.map((stretch) => stretch.id);
  }

  get current(): Stretch {
    return this.stretches.at(-1)!;
  }

  /** Whether an id is the chat's, or one of the pi sessions behind it. */
  owns(sessionId: string): boolean {
    return this.stretches.some((stretch) => stretch.id === sessionId);
  }

  /** Moves the chat on to a new pi session. */
  begin(handover: string): Stretch {
    this.stretches.push({ id: randomUUID(), handover });
    this.save();
    return this.current;
  }

  /** Takes back a `begin` that could not go ahead. */
  undo(): void {
    if (this.stretches.length < 2) return;
    this.stretches.pop();
    this.save();
  }
}

export function readStretches(raw: unknown): Stretch[] {
  return (Array.isArray(raw) ? raw : []).filter(
    (stretch): stretch is Stretch => typeof stretch?.id === "string" && Boolean(stretch.id),
  );
}
