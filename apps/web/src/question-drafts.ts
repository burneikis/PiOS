import { useSyncExternalStore } from "react";
import { isAnswered, type AskQuestion, type QuestionAnswer } from "@pios/protocol";

/**
 * Answers to an `ask_user` card while they are being written, by request id.
 *
 * Kept in memory for the life of the page, so leaving the session and coming
 * back keeps what was picked. Nothing reaches the agent until Send.
 */
export interface QuestionDraft {
  /** The question on screen; one past the last is the check before sending. */
  step: number;
  answers: (QuestionAnswer | null)[];
}

export function emptyDraft(count: number): QuestionDraft {
  return { step: 0, answers: Array.from({ length: count }, () => null) };
}

/** Picks an option: alone on a single choice, toggled on a multi one. */
export function pickOption(draft: QuestionDraft, question: AskQuestion, index: number, option: string): QuestionDraft {
  const current = draft.answers[index] ?? { picks: [] };
  const picks = question.multi
    ? current.picks.includes(option)
      ? current.picks.filter((p) => p !== option)
      : [...current.picks, option]
    : [option];
  // On a single choice an option replaces anything typed, and the other way round.
  const next: QuestionAnswer = question.multi && current.text ? { picks, text: current.text } : { picks };
  return withAnswer(draft, index, next);
}

/** Types an answer of your own: beside the picks on a multi choice, instead of a pick otherwise. */
export function typeAnswer(draft: QuestionDraft, question: AskQuestion, index: number, text: string): QuestionDraft {
  const current = draft.answers[index] ?? { picks: [] };
  const picks = question.multi ? current.picks : text.trim() ? [] : current.picks;
  return withAnswer(draft, index, { picks, ...(text ? { text } : {}) });
}

function withAnswer(draft: QuestionDraft, index: number, answer: QuestionAnswer): QuestionDraft {
  const answers = draft.answers.slice();
  answers[index] = isAnswered(answer) || answer.text !== undefined ? answer : null;
  return { ...draft, answers };
}

export function answeredCount(draft: QuestionDraft): number {
  return draft.answers.filter((a) => isAnswered(a)).length;
}

/** What Send hands over: unanswered questions as skipped, typed text trimmed. */
export function finalAnswers(draft: QuestionDraft): (QuestionAnswer | null)[] {
  return draft.answers.map((a) =>
    isAnswered(a) ? { picks: a!.picks, ...(a!.text?.trim() ? { text: a!.text.trim() } : {}) } : null,
  );
}

export class QuestionDrafts {
  #drafts = new Map<string, QuestionDraft>();
  #listeners = new Set<() => void>();
  #version = 0;

  get(id: string, count: number): QuestionDraft {
    return this.#drafts.get(id) ?? emptyDraft(count);
  }

  set(id: string, draft: QuestionDraft): void {
    this.#drafts.set(id, draft);
    this.#changed();
  }

  forget(id: string): void {
    if (this.#drafts.delete(id)) this.#changed();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  version = (): number => this.#version;

  #changed(): void {
    this.#version += 1;
    for (const listener of this.#listeners) listener();
  }
}

export const questionDrafts = new QuestionDrafts();

/** Re-renders when any draft changes. */
export function useQuestionDrafts(store: QuestionDrafts = questionDrafts): QuestionDrafts {
  useSyncExternalStore(store.subscribe, store.version);
  return store;
}
