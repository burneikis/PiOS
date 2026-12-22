import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { PiSession } from "@pios/pi-host";
import type { ClientFrame } from "@pios/protocol";
import type { PicodeDeps, SessionService } from "./session-service.ts";

export type TriggerRequest = Omit<Extract<ClientFrame, { type: "trigger" }>, "v" | "type" | "commandId">;

export interface TriggerOutcome {
  sessionId: string;
  cwd: string;
  created: boolean;
  /** The event was already delivered, so nothing was sent this time. */
  duplicate: boolean;
}

/**
 * Turns events from outside picode into sessions: the first event for a key
 * starts one, later events for it are follow-ups in the same conversation.
 *
 * Callers poll and crash, so an event id is remembered on disk once its
 * prompt was accepted, and firing it again is harmless.
 */
export class Triggers {
  private readonly sessions: SessionService;
  private readonly picode: PicodeDeps;
  /** The last event per key: two at once must not start two sessions. */
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(sessions: SessionService, picode: PicodeDeps) {
    this.sessions = sessions;
    this.picode = picode;
  }

  fire(request: TriggerRequest): Promise<TriggerOutcome> {
    const lane = JSON.stringify([request.source, request.key]);
    const previous = this.tails.get(lane) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.deliver(request));
    this.tails.set(lane, run);
    const forget = () => {
      if (this.tails.get(lane) === run) this.tails.delete(lane);
    };
    run.then(forget, forget);
    return run;
  }

  private async deliver(request: TriggerRequest): Promise<TriggerOutcome> {
    const { metadata, inbox } = this.picode;
    const { source, key, eventId } = request;
    const delivered = eventId ? metadata.deliveredTo(source, eventId) : undefined;
    if (delivered) {
      return { sessionId: delivered, cwd: metadata.get(delivered)?.cwd ?? request.cwd, created: false, duplicate: true };
    }

    const existing = await this.existing(source, key);
    const session = existing ?? (await this.start(request));
    await this.sessions.prompt(session, request.prompt, { streamingBehavior: "followUp" });
    if (eventId) metadata.recordDelivery(source, eventId, session.id);
    await inbox.refresh(session.id);
    return { sessionId: session.id, cwd: session.info.cwd, created: !existing, duplicate: false };
  }

  /** A session whose folder was cleaned up cannot run again; it gets a successor. */
  private async existing(source: string, key: string): Promise<PiSession | undefined> {
    const meta = this.picode.metadata.findByKey(source, key);
    if (!meta?.cwd || !existsSync(meta.cwd)) return undefined;
    return this.sessions.wake(meta.id);
  }

  private start(request: TriggerRequest): Promise<PiSession> {
    return this.sessions.start(this.picode, {
      id: randomUUID(),
      origin: "hook",
      cwd: request.cwd,
      branch: request.branch,
      worktree: request.worktree,
      mode: request.mode,
      title: request.title,
      source: request.source,
      key: request.key,
    });
  }
}
