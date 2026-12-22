import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentSummary, ServerFrame } from "@pios/protocol";
import { Type, type Static } from "typebox";
import { askDaemon } from "./daemon.ts";

const oneOf = <T extends string>(...values: T[]) => Type.Unsafe<T>({ type: "string", enum: values });

export const agentParameters = Type.Object({
  action: oneOf("spawn", "status", "result", "send", "stop"),
  id: Type.Optional(Type.String()),
  prompt: Type.Optional(Type.String()),
  mode: Type.Optional(oneOf("plain", "full", "bare")),
  cwd: Type.Optional(Type.String()),
  worktree: Type.Optional(Type.Boolean()),
  wait: Type.Optional(Type.Boolean({ description: "default true" })),
  offset: Type.Optional(Type.Number()),
});

export const AGENT_DESCRIPTION =
  "Delegate a task to another agent, which sees only your prompt and replies with its final answer.";

type AgentReport = Extract<ServerFrame, { type: "agent_report" }>;

export function registerAgentTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "agent",
    label: "Agent",
    description: AGENT_DESCRIPTION,
    parameters: agentParameters,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const parentId = ctx.sessionManager.getSessionId();
      const ask = (request: Record<string, unknown>, abort?: AbortSignal) =>
        askDaemon({ type: "agent", parentId, ...request }, "agent_report", abort);

      let report = await ask(requestOf(params), params.action === "spawn" ? undefined : signal);
      const child = report.agents[0];
      if (child && waits(params)) {
        const progress = output(report);
        onUpdate?.(progress);
        try {
          report = await ask({ action: "result", sessionId: child.sessionId, wait: true, offset: params.offset }, signal);
        } catch (error) {
          // Interrupting the parent interrupts the work it was waiting for.
          if (signal?.aborted) await ask({ action: "stop", sessionId: child.sessionId });
          throw error;
        }
      }
      return output(report);
    },
  });
}

type AgentParams = Static<typeof agentParameters>;

function requestOf({ id, action, ...rest }: AgentParams): Record<string, unknown> {
  // Waiting is a second request, so the child's id is known if this one is interrupted.
  return { ...rest, sessionId: id, action, wait: false };
}

function waits({ action, wait }: AgentParams): boolean {
  return wait !== false && (action === "spawn" || action === "send" || action === "result");
}

function output(report: AgentReport) {
  return { content: [{ type: "text" as const, text: describe(report) }], details: { agents: report.agents } };
}

export function describe({ agents, text, offset = 0, total = 0 }: Pick<AgentReport, "agents" | "text" | "offset" | "total">): string {
  if (agents.length === 0) return "no agents";
  const lines = agents.map(headline);
  if (text) lines.push(text);
  const end = offset + (text?.length ?? 0);
  if (end < total) lines.push(`[${end} of ${total} characters; result with offset ${end} for more]`);
  return lines.join("\n");
}

function headline({ sessionId, state, title }: AgentSummary, _index: number, all: AgentSummary[]): string {
  return all.length > 1 ? `${sessionId} ${state}: ${title}` : `${sessionId} ${state}`;
}
