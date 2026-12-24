/**
 * The tools pios adds to the sessions it starts.
 *
 * Tools only, no system-prompt text: the model learns about them from their
 * descriptions alone, so the harness costs a few dozen tokens a turn.
 *
 * `ask_user` asks one to five questions at once. They travel as one of pi's
 * own `input` dialogs, so the answer comes back from whichever client answers
 * first: pios clients show the questions as a card in the chat, and any other
 * client shows a text box titled with the questions.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  answerText,
  decodeAnswers,
  encodeQuestions,
  MAX_QUESTIONS,
  type AskQuestion,
} from "@pios/protocol";
import { Type } from "typebox";

const DEFAULT_TIMEOUT_HOURS = 24;

export const askUserParameters = Type.Object({
  questions: Type.Array(
    Type.Object({
      question: Type.String(),
      options: Type.Optional(Type.Array(Type.String())),
      multi: Type.Optional(Type.Boolean()),
    }),
    { minItems: 1, maxItems: MAX_QUESTIONS },
  ),
});

export const ASK_USER_DESCRIPTION =
  "Ask the user one or more questions and wait for the answers. Put related questions in one call.";

export default function piosHarness(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "ask_user",
    label: "Ask user",
    description: ASK_USER_DESCRIPTION,
    parameters: askUserParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const questions = cleanQuestions(params.questions);
      if (questions.length === 0) {
        return { content: [{ type: "text", text: "ask_user needs at least one question." }], details: { answer: null } };
      }
      const value = await ctx.ui.input(askTitle(questions), encodeQuestions(questions), {
        timeout: askTimeoutMs(process.env),
        signal,
      });
      const text = formatAnswers(questions, value);
      return { content: [{ type: "text", text }], details: { answer: value ?? null } };
    },
  });
}

export function cleanQuestions(questions: AskQuestion[]): AskQuestion[] {
  return questions
    .filter((q) => q.question?.trim())
    .slice(0, MAX_QUESTIONS)
    .map((q) => {
      const options = q.options?.map((o) => o.trim()).filter(Boolean) ?? [];
      return { question: q.question.trim(), ...(options.length ? { options } : {}), ...(q.multi && options.length ? { multi: true } : {}) };
    });
}

/** What a client that doesn't know the card shows: every question, numbered when there are several. */
export function askTitle(questions: AskQuestion[]): string {
  const line = (q: AskQuestion) => (q.options?.length ? `${q.question} (${q.options.join(" / ")})` : q.question);
  return questions.length === 1 ? line(questions[0]!) : questions.map((q, i) => `${i + 1}. ${line(q)}`).join("\n");
}

/** One line per question, in the order asked, so the model reads the answers beside what it asked. */
export function formatAnswers(questions: AskQuestion[], value: string | undefined): string {
  if (value === undefined || !value.trim()) return "no answer";
  const answers = decodeAnswers(value);
  if (!answers) return questions.length === 1 ? value : `The user answered in their own words:\n${value}`;
  if (answers.every((a) => a === null)) return "no answer";
  if (questions.length === 1) {
    const only = answers[0];
    return only && only.picks.length === 0 && only.text ? only.text : (answerText(only) ?? "no answer");
  }
  return questions.map((q, i) => `${q.question} -> ${answerText(answers[i]) ?? "(skipped)"}`).join("\n");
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
