/**
 * The tools pios adds to the sessions it starts.
 *
 * Tools only, no system-prompt text: the model learns about them from their
 * descriptions alone, so the harness costs a few dozen tokens a turn.
 *
 * `ask_user` is built on pi's own extension dialogs (`select`, or `input`
 * without options), so every client that already renders dialogs renders
 * it, and the answer comes back from whichever client answers first.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Appended to a multi-answer question; a client that knows it allows several picks. */
export const MULTI_MARKER = " (pick any)";
/**
 * Last option of every choice: an answer of your own. A client that knows it
 * shows a text box there and answers with what was typed; any other client
 * answers with the option itself, and is asked again for the text.
 */
export const OTHER_OPTION = "Other (type an answer)";
const DEFAULT_TIMEOUT_HOURS = 24;

export const askUserParameters = Type.Object({
  question: Type.String(),
  options: Type.Optional(Type.Array(Type.String())),
  multi: Type.Optional(Type.Boolean()),
});

export const ASK_USER_DESCRIPTION = "Ask the user a question and wait for their answer.";

export default function piosHarness(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "ask_user",
    label: "Ask user",
    description: ASK_USER_DESCRIPTION,
    parameters: askUserParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const timeout = askTimeoutMs(process.env);
      const options = params.options?.filter((o) => o.trim()) ?? [];
      const type = () => ctx.ui.input(params.question, undefined, { timeout, signal });
      let answer: string | undefined;
      if (options.length > 0) {
        const title = params.multi ? `${params.question}${MULTI_MARKER}` : params.question;
        answer = await ctx.ui.select(title, [...options, OTHER_OPTION], { timeout, signal });
        if (answer === OTHER_OPTION) answer = await type();
      } else {
        answer = await type();
      }
      const text = answer?.trim() ? answer : "no answer";
      return { content: [{ type: "text", text }], details: { answer: answer ?? null } };
    },
  });
}

/**
 * How long a question waits: `PIOS_ASK_TIMEOUT_HOURS`, else a day. A question
 * is asked of someone who may be asleep, so minutes would be too short.
 */
export function askTimeoutMs(env: Record<string, string | undefined>): number {
  const hours = Number(env.PIOS_ASK_TIMEOUT_HOURS ?? DEFAULT_TIMEOUT_HOURS);
  const valid = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_TIMEOUT_HOURS;
  return Math.max(60_000, Math.round(valid * 3_600_000));
}
