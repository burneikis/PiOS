import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { PiSession } from "@pios/pi-host";
import {
  messageText,
  turnFailure,
  type AgentMessage,
  type AgentState,
  type AgentSummary,
  type ClientFrame,
} from "@pios/protocol";
import type { SessionMeta } from "./metadata.ts";
import type { PicodeDeps, SessionService } from "./session-service.ts";

export type AgentRequest = Omit<Extract<ClientFrame, { type: "agent" }>, "v" | "type" | "commandId">;

export interface AgentReport {
  agents: AgentSummary[];
  text?: string;
  offset?: number;
  total?: number;
}

/** What one report may add to the parent's context. */
const ANSWER_CHARS = 2000;

/** A request the calling model got wrong, worded for it to correct. */
export class AgentRequestError extends Error {}

/**
 * Sessions started by another session's `agent` tool.
 *
 * A child is an ordinary session, so the user can open, steer or stop it. The
 * parent only ever reaches its own children, and sees their final answer
 * rather than their transcript.
 */
export class Agents {
  private readonly sessions: SessionService;
  private readonly picode: PicodeDeps;
  /** Children working right now, each with what resolves once it settles. */
  private readonly runs = new Map<string, Promise<void>>();

  constructor(sessions: SessionService, picode: PicodeDeps) {
    this.sessions = sessions;
    this.picode = picode;
  }

  async handle(request: AgentRequest): Promise<AgentReport> {
    if (request.action === "spawn") return this.spawn(request);
    if (request.action === "status" && !request.sessionId) return this.list(request.parentId);
    const child = this.child(request);
    switch (request.action) {
      case "send":
        await this.prompt(await this.wake(child), requirePrompt(request));
        break;
      case "stop":
        await this.sessions.live(child.id)?.interrupt();
        await this.runs.get(child.id);
        break;
      case "result":
        if (request.wait) await this.runs.get(child.id);
        return this.answer(child.id, request.offset);
    }
    return { agents: [await this.summary(child.id)] };
  }

  private async spawn(request: AgentRequest): Promise<AgentReport> {
    const prompt = requirePrompt(request);
    const parent = this.sessions.live(request.parentId);
    if (!parent) throw new AgentRequestError(`no session ${request.parentId}`);
    const parentMeta = this.picode.metadata.get(request.parentId);
    if (parentMeta?.parentId) throw new AgentRequestError("an agent cannot start agents of its own");

    const model = parent.info.model;
    const child = await this.sessions.start(this.picode, {
      id: randomUUID(),
      parentId: request.parentId,
      origin: "subagent",
      mode: request.mode,
      cwd: resolve(parent.info.cwd, request.cwd ?? "."),
      worktree: request.worktree,
      model: model && `${model.provider}/${model.modelId}`,
      // The parent already runs there; pi was never asked about its worktree.
      trusted: request.cwd ? undefined : parent.info.trusted,
    });
    await this.prompt(child, prompt);
    return { agents: [await this.summary(child.id)] };
  }

  private async list(parentId: string): Promise<AgentReport> {
    const children = this.picode.metadata.childrenOf(parentId);
    return { agents: await Promise.all(children.map((child) => this.summary(child.id))) };
  }

  private child(request: AgentRequest): SessionMeta {
    const meta = request.sessionId ? this.picode.metadata.get(request.sessionId) : undefined;
    if (meta?.parentId !== request.parentId) {
      throw new AgentRequestError(`no agent ${request.sessionId ?? "given"}; status lists yours`);
    }
    return meta;
  }

  private async wake(child: SessionMeta): Promise<PiSession> {
    const session = await this.sessions.wake(child.id);
    if (!session) throw new AgentRequestError(`agent ${child.id} has nothing to resume`);
    return session;
  }

  private async prompt(session: PiSession, text: string): Promise<void> {
    // Followed before the prompt goes out, so a run too short to notice is not missed.
    const run = settled(session);
    this.runs.set(session.id, run.done);
    void run.done.then(() => {
      if (this.runs.get(session.id) === run.done) this.runs.delete(session.id);
    });
    try {
      await this.sessions.prompt(session, text, { streamingBehavior: "steer" });
    } catch (error) {
      run.cancel();
      throw error;
    }
    await this.picode.inbox.refresh(session.id);
  }

  private async answer(id: string, offset: number): Promise<AgentReport> {
    const agent = await this.summary(id);
    if (agent.state === "running" || agent.state === "needs_user") return { agents: [agent] };
    const last = await this.sessions.lastAssistantMessage(id);
    const text = last ? [messageText(last).trim(), turnFailure(last)].filter(Boolean).join("\n") : "";
    // Its parent has read it, so it need not wait for the user to.
    this.picode.metadata.seen(id);
    await this.picode.inbox.refresh(id);
    return { agents: [agent], text: text.slice(offset, offset + ANSWER_CHARS), offset, total: text.length };
  }

  private async summary(id: string): Promise<AgentSummary> {
    const row = await this.picode.inbox.refresh(id);
    return { sessionId: id, title: row?.title ?? "", state: await this.state(id) };
  }

  private async state(id: string): Promise<AgentState> {
    const session = this.sessions.live(id);
    if (session?.pendingDialogs.length) return "needs_user";
    if (this.runs.has(id) || session?.info.status === "running") return "running";
    const last = await this.sessions.lastAssistantMessage(id);
    return last ? endState(last) : "stopped";
  }
}

function endState(last: AgentMessage): AgentState {
  if (turnFailure(last)) return "failed";
  return last.role === "assistant" && last.stopReason === "aborted" ? "stopped" : "done";
}

function requirePrompt(request: AgentRequest): string {
  if (!request.prompt?.trim()) throw new AgentRequestError(`${request.action} needs a prompt`);
  return request.prompt;
}

/** Resolves when the session's work ends, including by losing its process. */
function settled(session: PiSession): { done: Promise<void>; cancel(): void } {
  let finish = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  let started = false;
  const off = session.subscribe(({ event }) => {
    started ||= event.type === "agent_event" && event.event.type === "agent_start";
    const ended =
      (event.type === "agent_event" && event.event.type === "agent_settled") ||
      // Waking a sleeping session looks the same, but comes before the run.
      (event.type === "session_recovered" && started) ||
      (event.type === "status" && (event.status === "crashed" || event.status === "disposed"));
    if (ended) finish();
  });
  void done.then(off);
  return { done, cancel: finish };
}
