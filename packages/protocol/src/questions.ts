import type { ExtensionUiRequest } from "./events.ts";

/**
 * Several questions asked at once, by pios's `ask_user`.
 *
 * pi's dialogs hold one question each, so a batch travels as one `input`
 * dialog: the questions ride in its placeholder after a marker, and the
 * answers come back in its value after another. A client that knows the
 * markers shows the question card; any other shows a text box titled with
 * the questions, and whatever is typed there reaches the model as written.
 */
export const QUESTIONS_MARKER = "pios-questions:";
export const ANSWERS_MARKER = "pios-answers:";
export const MAX_QUESTIONS = 5;

export interface AskQuestion {
  question: string;
  options?: string[];
  /** Several options may be picked. */
  multi?: boolean;
}

/** One question's answer: options picked and text typed. Null when skipped. */
export interface QuestionAnswer {
  picks: string[];
  text?: string;
}

export function encodeQuestions(questions: AskQuestion[]): string {
  return QUESTIONS_MARKER + JSON.stringify({ questions });
}

/** The questions of an `ask_user` card, or null for any other dialog. */
export function questionsOf(request: Pick<ExtensionUiRequest, "method" | "placeholder">): AskQuestion[] | null {
  if (request.method !== "input" || !request.placeholder?.startsWith(QUESTIONS_MARKER)) return null;
  try {
    const parsed = JSON.parse(request.placeholder.slice(QUESTIONS_MARKER.length)) as { questions?: unknown };
    if (!Array.isArray(parsed.questions) || parsed.questions.length === 0) return null;
    const questions: AskQuestion[] = [];
    for (const raw of parsed.questions.slice(0, MAX_QUESTIONS)) {
      const q = raw as Record<string, unknown>;
      if (typeof q.question !== "string" || !q.question.trim()) return null;
      const options = Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === "string" && o.trim() !== "") : [];
      questions.push({ question: q.question, ...(options.length ? { options } : {}), ...(q.multi === true ? { multi: true } : {}) });
    }
    return questions;
  } catch {
    return null;
  }
}

export function encodeAnswers(answers: (QuestionAnswer | null)[]): string {
  return ANSWERS_MARKER + JSON.stringify({ answers });
}

/** The card's answers, or null when the value is plain typed text. */
export function decodeAnswers(value: string): (QuestionAnswer | null)[] | null {
  if (!value.startsWith(ANSWERS_MARKER)) return null;
  try {
    const parsed = JSON.parse(value.slice(ANSWERS_MARKER.length)) as { answers?: unknown };
    if (!Array.isArray(parsed.answers)) return null;
    return parsed.answers.map((raw) => {
      if (!raw || typeof raw !== "object") return null;
      const a = raw as Record<string, unknown>;
      const picks = Array.isArray(a.picks) ? a.picks.filter((p): p is string => typeof p === "string") : [];
      const text = typeof a.text === "string" && a.text.trim() ? a.text.trim() : undefined;
      return picks.length || text ? { picks, ...(text ? { text } : {}) } : null;
    });
  } catch {
    return null;
  }
}

/** Whether a draft answer says anything yet. */
export function isAnswered(answer: QuestionAnswer | null | undefined): boolean {
  return Boolean(answer && (answer.picks.length > 0 || answer.text?.trim()));
}

/** One line for an answer, as the card's review and the model both read it. */
export function answerText(answer: QuestionAnswer | null | undefined): string | null {
  if (!isAnswered(answer)) return null;
  const parts = [...answer!.picks];
  if (answer!.text?.trim()) parts.push(answer!.picks.length ? `Other: "${answer!.text.trim()}"` : `"${answer!.text.trim()}"`);
  return parts.join(", ");
}
