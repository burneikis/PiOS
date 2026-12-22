/**
 * picode-harness: the tools picode adds to a Full-mode pi session.
 *
 * Tools only, no system-prompt text: the model learns about picode from the
 * tool descriptions alone, so the harness costs a few dozen tokens a turn.
 *
 * `ask_user` is built on pi's own extension dialogs (`select`, or `input`
 * without options), so every client that renders extension dialogs renders
 * it, and its answer comes back from whichever client answers first.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerAgentTool } from "./agent.ts";
import { registerPanelTool } from "./panel.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Set while a question waits, so the daemon can tell an ask from other dialogs. */
export const ASK_STATUS_KEY = "picode-ask";
/** Appended to a multi-answer question; clients that know it allow several picks. */
export const MULTI_MARKER = " (pick any)";
const DEFAULT_TIMEOUT_HOURS = 24;

export const askUserParameters = Type.Object({
  question: Type.String(),
  options: Type.Optional(Type.Array(Type.String())),
  multi: Type.Optional(Type.Boolean()),
});

export const ASK_USER_DESCRIPTION = "Ask the user a question and wait for their answer.";

export default function picodeHarness(pi: ExtensionAPI): void {
  registerAgentTool(pi);
  registerPanelTool(pi);
  pi.registerTool({
    name: "ask_user",
    label: "Ask user",
    description: ASK_USER_DESCRIPTION,
    parameters: askUserParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const timeout = timeoutMs();
      const options = params.options?.filter((o) => o.trim()) ?? [];
      ctx.ui.setStatus(ASK_STATUS_KEY, params.question);
      try {
        const answer =
          options.length > 0
            ? await ctx.ui.select(params.multi ? `${params.question}${MULTI_MARKER}` : params.question, options, {
                timeout,
                signal,
              })
            : await ctx.ui.input(params.question, undefined, { timeout, signal });
        const text = answer?.trim() ? answer : "no answer";
        return { content: [{ type: "text", text }], details: { answer: answer ?? null } };
      } finally {
        ctx.ui.setStatus(ASK_STATUS_KEY, undefined);
      }
    },
  });
}

/** `ask_user_timeout_hours` from picode's config.toml, else a day. */
function timeoutMs(): number {
  const home = process.env.PICODE_HOME ?? join(homedir(), ".picode");
  let hours = DEFAULT_TIMEOUT_HOURS;
  try {
    const text = readFileSync(join(home, "config.toml"), "utf8");
    const match = /^\s*ask_user_timeout_hours\s*=\s*([0-9.]+)/m.exec(text);
    if (match) hours = Number(match[1]);
  } catch {
    // No config file: the default stands.
  }
  return Math.max(1, Math.round((Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_TIMEOUT_HOURS) * 3_600_000));
}
