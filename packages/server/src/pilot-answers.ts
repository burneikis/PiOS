import type { AskQuestion, QuestionAnswer } from "@pios/protocol";

/**
 * Answers given as words, one per question in order, as the question card
 * would send them: an option named counts as that option picked, anything
 * else is an answer of the user's own. An empty one skips its question.
 */
export function matchAnswers(questions: readonly AskQuestion[], answers: readonly string[]): (QuestionAnswer | null)[] {
  return questions.map((question, i) => {
    const said = answers[i]?.trim();
    if (!said) return null;
    const option = (name: string) => question.options?.find((o) => o.trim().toLowerCase() === name.trim().toLowerCase());
    const whole = option(said);
    if (whole) return { picks: [whole] };
    if (question.multi) {
      const parts = said.split(/,|\band\b/i).map((part) => part.trim()).filter(Boolean);
      const picks = parts.map(option).filter((o): o is string => o !== undefined);
      if (picks.length === parts.length) return { picks: [...new Set(picks)] };
    }
    return { picks: [], text: said };
  });
}
