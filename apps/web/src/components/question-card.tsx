import {
  answerText,
  encodeAnswers,
  stripAnsi,
  type AskQuestion,
  type ExtensionUiRequest,
} from "@pios/protocol";
import { forwardRef, useEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
import {
  answeredCount,
  finalAnswers,
  pickOption,
  typeAnswer,
  useQuestionDrafts,
} from "../question-drafts.ts";
import { CheckIcon, PencilIcon } from "./icons.tsx";

/**
 * `ask_user`'s questions, as a card in the chat.
 *
 * One question at a time, at one height: the transcript around it stays put
 * while you move through them, and a long list scrolls inside the card. Swipe
 * sideways, use the dots, or Next. Every question with options also takes an
 * answer of your own, typed in the card. The composer stays for steering.
 */
export const QuestionCard = forwardRef<HTMLElement, {
  request: ExtensionUiRequest;
  questions: AskQuestion[];
  onAnswer: (value: string) => void;
  onDecline: () => void;
  /** Another session's question, shown in pilot's chat: who asks, and the way there. */
  asker?: { name: string; onOpen?: () => void };
}>(function QuestionCard({ request, questions, onAnswer, onDecline, asker }, ref) {
  const drafts = useQuestionDrafts();
  const draft = drafts.get(request.id, questions.length);
  const single = questions.length === 1;
  const last = single ? 0 : questions.length;
  const step = Math.min(draft.step, last);
  const set = (next: typeof draft) => drafts.set(request.id, next);
  const go = (to: number) => set({ ...draft, step: Math.max(0, Math.min(last, to)) });
  const answered = answeredCount(draft);

  const sent = useRef(false);
  const send = () => {
    onAnswer(encodeAnswers(finalAnswers(draft)));
    sent.current = true;
  };
  // Not at once: the card is still on screen as it folds away, and would do
  // so with its answers cleared.
  useEffect(
    () => () => {
      if (sent.current) drafts.forget(request.id);
    },
    [drafts, request.id],
  );

  // A sideways swipe moves between questions; a mostly vertical one scrolls.
  const start = useRef<{ x: number; y: number } | null>(null);
  const onPointerDown = (event: PointerEvent) => {
    start.current = { x: event.clientX, y: event.clientY };
  };
  const onPointerUp = (event: PointerEvent) => {
    const from = start.current;
    start.current = null;
    if (!from || single) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) go(step + (dx < 0 ? 1 : -1));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (single || (event.target as HTMLElement).closest("input, textarea")) return;
    if (event.key === "ArrowRight") go(step + 1);
    else if (event.key === "ArrowLeft") go(step - 1);
    else return;
    event.preventDefault();
  };

  const label = asker && step === 0 ? `${asker.name} asks` : single ? "Question" : step === last ? "Check before sending" : `Question ${step + 1} of ${questions.length}`;
  const sendLabel = single
    ? "Send"
    : answered === questions.length
      ? `Send ${answered} answers`
      : `Send ${answered} of ${questions.length} answers`;

  return (
    <section
      ref={ref}
      className="question-card"
      aria-label="Questions from the agent"
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onKeyDown={onKeyDown}
    >
      <header>
        <span className="muted line">{label}</span>
        {single ? null : (
          <span className="dots">
            {[...questions.map((_, i) => `Question ${i + 1}`), "Check before sending"].map((name, i) => (
              <button
                key={name}
                type="button"
                className={i === step ? "dot on" : "dot"}
                aria-label={`Go to ${name}`}
                aria-current={i === step ? "step" : undefined}
                onClick={() => go(i)}
              />
            ))}
          </span>
        )}
        {single ? (
          // There is no check before sending to hold it, so it sits up here.
          <>
            <button type="button" className="ghost decline" onClick={onDecline}>
              Don't answer
            </button>
            <button type="button" className="ghost next" disabled={answered === 0} onClick={send}>
              Send
            </button>
          </>
        ) : step < last ? (
          <button type="button" className="ghost next" onClick={() => go(step + 1)}>
            {step === last - 1 ? "Review" : "Next"}
          </button>
        ) : null}
      </header>
      {/* Keyed by step, so each question starts at its top. */}
      <div className="question-body scroll-y" key={step}>
        {step < questions.length ? (
          <Question
            question={questions[step]!}
            answer={draft.answers[step] ?? null}
            onPick={(option) => {
              const next = pickOption(draft, questions[step]!, step, option);
              const moveOn = !single && !questions[step]!.multi;
              set(moveOn ? { ...next, step: step + 1 } : next);
            }}
            onType={(text) => set(typeAnswer(draft, questions[step]!, step, text))}
            onDone={() => (single ? answered > 0 && send() : go(step + 1))}
          />
        ) : (
          <div className="review">
            {questions.map((q, i) => (
              <div key={i} className="review-row">
                <span className="muted q">{stripAnsi(q.question)}</span>
                <span className="a">{answerText(draft.answers[i]) ?? "Skipped"}</span>
                <button type="button" className="ghost link" onClick={() => go(i)}>
                  Edit
                </button>
              </div>
            ))}
            <button type="button" className="primary send" disabled={answered === 0} onClick={send}>
              {sendLabel}
            </button>
            <button type="button" className="ghost decline" onClick={onDecline}>
              Don't answer
            </button>
          </div>
        )}
      </div>
      {asker ? (
        <footer className="muted">
          <span>{`Your answer goes straight to ${asker.name}.`}</span>
          {asker.onOpen ? (
            <button type="button" className="ghost link" onClick={asker.onOpen}>
              Open
            </button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
});

function Question({ question, answer, onPick, onType, onDone }: {
  question: AskQuestion;
  answer: { picks: string[]; text?: string } | null;
  onPick: (option: string) => void;
  onType: (text: string) => void;
  onDone: () => void;
}) {
  const options = question.options ?? [];
  const text = answer?.text ?? "";
  const enter = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      onDone();
    }
  };
  return (
    <>
      <h3>
        {stripAnsi(question.question)}
        {question.multi ? <span className="muted"> Pick any</span> : null}
      </h3>
      {options.length > 0 ? (
        <div role={question.multi ? "group" : "radiogroup"} aria-label={stripAnsi(question.question)}>
          {options.map((option) => {
            const on = Boolean(answer?.picks.includes(option));
            return (
              <button
                key={option}
                type="button"
                className="choice"
                role={question.multi ? "checkbox" : "radio"}
                aria-checked={on}
                onClick={() => onPick(option)}
              >
                <span className="line">{stripAnsi(option)}</span>
                {on ? <CheckIcon className="tick" /> : null}
              </button>
            );
          })}
          <label className="choice other">
            <PencilIcon className="muted" />
            <input
              value={text}
              placeholder="Other answer"
              aria-label="Other answer"
              enterKeyHint="next"
              onChange={(event) => onType(event.target.value)}
              onKeyDown={enter}
            />
            {text.trim() ? <CheckIcon className="tick" /> : null}
          </label>
        </div>
      ) : (
        <label className="open">
          <span className="muted">Optional, leave it empty to skip</span>
          <textarea
            rows={3}
            value={text}
            placeholder="Type your answer"
            aria-label="Your answer"
            onChange={(event) => onType(event.target.value)}
            onKeyDown={enter}
          />
        </label>
      )}
    </>
  );
}

/** How many questions are left, for the chip that brings the card back. */
export function questionsLeft(id: string, count: number, drafts: ReturnType<typeof useQuestionDrafts>): number {
  return count - answeredCount(drafts.get(id, count));
}
