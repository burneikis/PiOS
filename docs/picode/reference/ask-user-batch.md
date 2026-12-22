# picode: batched `ask_user` (several questions, custom answers)

This is an add-on to `docs/picode/reference/spec.md`. It is **not part of milestone 1**. Build it after M1 is merged, as its own small milestone (M1.1). Where this file and `spec.md` disagree about `ask_user`, this file wins once M1.1 starts. Defaults marked **Default:** follow the same rule as `spec.md`: use them and record them in `docs/picode/decisions.md`.

Frame names follow the repo's snake_case wire (`packages/protocol/src/wire.ts`), not the dotted names in `spec.md`; `decisions.md` maps the two. The mockups are in `docs/picode/reference/mockups/` (props `chat="batch"` and `askStep` on the desktop board, `screen="batch"` and `askStep` on the phone board).

## 1. The problem with M1's `ask_user`

M1's schema is one question per call: `question`, `options?`, `multi?` (`spec.md` §6.6).

- **Three questions means three blocking calls.** The agent asks question 1, waits until it's answered, then asks question 2, and so on. Alex gets three separate cards and up to three pushes, and can't see the later questions while answering the first.
- **No custom answer when there are options.** M1 builds the card on pi's `select` dialog when `options` is set, and `select` only returns one of the options. The `i` key for a free answer only works when there are no options (`input`). So "pick B, but also do X" isn't possible.
- Agents work around both by cramming several questions into one `question` string, which gives one free-text box and a messy answer.

## 2. What M1.1 changes

One `ask_user` call can carry **1 to 5 questions**. Every question can take a custom typed answer, with or without options. Alex answers them on one card, one question at a time, can go back and change any answer, and submits once from a review step. The tool returns all the answers together.

## 3. Tool schema

```ts
ask_user({
  questions: Array<{
    id?: string;          // short key, e.g. "db". Default: "q1", "q2", ...
    question: string;     // one question, plain text
    options?: string[];   // up to 9 choices
    multi?: boolean;      // allow several options. Default: false
    custom?: boolean;     // allow a typed answer. Default: true
  }>;                     // 1 to 5 items
})
```

- The old single form (`question`, `options`, `multi` at the top level) is still accepted and treated as a one-item `questions` array, so M1 sessions and prompts keep working.
- `custom` defaults to true: every question with options gets an **Other…** row where Alex can type. With no options, the question is free text only.
- Tool description stays one or two sentences, for example: "Ask the user one or more questions at once and wait for all the answers. Put related questions in one call." The whole schema should stay under about 250 tokens; measure it and record the number.
- **Default:** maximum 5 questions per call. More is rejected with an error telling the agent to split or trim.

## 4. What the tool returns

Plain text, one block per question, in the order asked:

```
q1 Which database? -> Postgres
q2 Auth provider? -> Other: "Clerk for now, revisit in Q2"
q3 Which platforms? -> macOS, Linux
q4 Anything else? -> (skipped)
```

- A chosen option is returned as its text. A typed answer is prefixed `Other:` and quoted. Several picks are comma-separated. An option plus a typed note returns both: `Postgres + note: "use the managed one"`.
- Skipped questions return `(skipped)`. Questions still unanswered at the timeout return `(no answer)`.
- **Default:** the timeout (24 hours, from config) applies to the whole batch, not each question.

## 5. How it travels (daemon and protocol)

pi's own extension dialogs (`select`, `input`, `confirm`) hold one question each, so a batch can't be a single pi dialog. The harness's `ctx.ui` only offers those fixed dialogs, so it can't send a pi `extension_ui_request` with a method of its own either (check pi's extension UI before relying on this; if pi can carry a custom method, the route below still works).

- **Default:** the harness sends the batch to the daemon over the local socket, as the `agent` and `panel` tools already do (`packages/picode-harness/daemon.ts`): a new `ask_user` frame with `sessionId`, `questions` and the timeout, answered by an `ask_user_result` frame with the answers once Alex submits or the timeout passes. The daemon holds it as the session's pending request and shows it to clients as an `extension_ui_request` with method `picode.ask` and the full `questions` payload, so on the client wire it is a dialog like any other. State: `needs_you`, `needsReason: "ask"`, known from the frame itself (no `picode-ask` status key needed).
- **Fallback for plain pi clients** (pi run outside picode-daemon, so the socket can't be reached, or a daemon that answers that no client which knows `picode.ask` is connected): the harness asks the questions one after another as normal `select`/`input` dialogs, with an extra "Other…" option that opens an `input`. Behaviour is slower but correct.
- **Drafts:** add a client frame `extension_ui_draft`: `sessionId`, `requestId`, `answers` (partial). The daemon stores the latest draft with the pending request and broadcasts it, so Alex can start answering on the phone and finish on the desktop. Drafts are kept only in memory and in the session state dir; they're dropped when the request resolves.
- **Answer:** `extension_ui_response` with `value` set to `{ answers: { [id]: { picks?: string[], text?: string, skipped?: boolean } } }`. The daemon rejects a response that doesn't match the request's question ids, then sends `extension_ui_closed` to every client and the `ask_user_result` to the harness.
- **Push:** one push per batch. Title: the session title. Body: the first question, plus "and 2 more" when there are more.

## 6. The card (desktop)

The card sits where M1's ask card sits [board: Ask] and walks Alex through the questions **one at a time**, then a review step, then Submit. Nothing reaches the agent until Submit [boards: AskB-Q, AskB-Other, AskB-Back, AskB-Review].

- **Step row:** one short segment per question plus a last one for Review, each with a short label (taken from the question's `id`, or its first words) and a ✓ once answered. The current step is bold. The line above the question reads "Question 2 of 3 · pick one" (or "pick any" when `multi`).
- **Options:** one row per option with its number key, a radio (single) or square (multi) mark, and the option text. **Other…** is the last row when `custom` is on. Choosing it opens a text box in place, with the cursor in it; Enter saves and moves on, Shift-Enter adds a line, Esc keeps the text and leaves the box.
- **Note:** on a single-choice question, `a` after a pick adds a short note under the picked option.
- **Moving:** on a single-choice question, picking an option moves straight to the next question. Multi-select questions, typed answers and notes move on with Tab or Next. Shift-Tab or Back goes to the previous question with its answer still filled in, so Alex can change it. Changing one answer never clears the others.
- **Skipping:** Skip (`s`) marks the question skipped and moves on.
- **Review:** after the last question (or Ctrl-Enter from any question), the card shows every question with its answer and an Edit button on each. Edit (or its number key) opens that question; Ctrl-Enter from there returns to Review. Submit is on the Review step: "Submit 3 answers", or "Submit (1 skipped)".
- **Drafts:** each answer is saved as a draft the moment it changes (`extension_ui_draft`, §5), and the card's header says "Draft saved · open on iPhone too". The step and the answers follow Alex to another device.
- **Answer later:** Esc closes the card and keeps the draft; the session stays in Needs you.

### Keys

These are keymap actions in `picode-core`'s `[ask]` context, like every other bind, so `keymap.toml` (and later the Keys page) can change them.

| Key | Action |
| --- | --- |
| `Tab` / `Shift-Tab` | Next / previous question (Shift-Tab on Review goes to the last question) |
| `1`–`9` | Pick that option (toggle when `multi`); on Review, edit that answer |
| `i` | Choose Other and start typing (as M1's card types a free answer) |
| `a` | Add or edit a note on the picked option |
| `y` / `n` | Answer a yes/no question |
| `s` | Skip this question |
| `Enter` | In the Other box: save and move on |
| `Esc` | Leave the text box; outside it, close the card and answer later |
| `Ctrl-Enter` | From a question: go to Review. On Review: submit |

`J`/`K` and `Alt-j`/`Alt-k` keep switching sessions and `H`/`L` and `Alt-h`/`Alt-l` keep switching tabs, so the card uses `Tab` for its own movement and never takes those keys. `i` rather than `o` for Other: `o` already opens a tool call in the panel from the chat, and M1's card uses `i`. While the card is up its `a` and `i` win over the chat's (both focus the composer there); Esc out of the card first to write in the composer. While the Other box has focus the status bar shows INSERT, as in the composer.

## 7. The card (iPhone and web app)

The same flow as desktop, one question per screen [boards: P-AskB-Q, P-AskB-Other, P-AskB-Review].

- **Screen:** opens from the session or the push as its own screen titled "pi is asking", with Back to the chat. Under the title: the session name, the draft state, and a segment row (one per question plus Review).
- **Question:** "Question 1 of 3 · pick one" and the question in large type. Options are full-width rows with a check circle; a picked single-choice option shows "+ Add a note" under it. **Other…** is the last row.
- **Other:** tapping it opens a text box in place and the keyboard. A bar above the keyboard has ‹ Back and Next ›, so Alex can move between questions without closing the keyboard.
- **Buttons:** Back and Next at the bottom (Next is the larger one), with "Skip this question" under them. A single-choice pick moves on by itself, as on desktop.
- **Review:** "Check your answers" lists each question with its answer and an Edit link; Submit 3 answers is the main button. Editing an answer returns here afterwards.
- **Drafts:** answers sync as they change, so Alex can start on the phone and finish on desktop, or the other way round. The review screen says so when the draft came from another device.
- With a hardware keyboard, the desktop keys in §6 work.

## 8. Mockups

On the picode mockups canvas, in the section "Several questions, answered one by one" (desktop) and "Several questions, one per screen" (iPhone), each in Minimal, Nord and Tokyo Night Storm:

- **AskB-Q:** desktop, question 1 of 3 with its options and the Other row.
- **AskB-Other:** desktop, question 2 with Other open and text typed; question 1 shows ✓ in the step row.
- **AskB-Back:** desktop, back on question 1 after answering all three, with the earlier pick and its note still there.
- **AskB-Review:** desktop, the review step with Edit on each answer and Submit 3 answers.
- **P-AskB-Q:** iPhone, question 1 with an option picked and "+ Add a note".
- **P-AskB-Other:** iPhone, question 2 with Other open and the keyboard up.
- **P-AskB-Review:** iPhone, the review screen.

## 9. Done when

1. A Full session can call `ask_user` with three questions; the card steps through them one at a time, Back keeps and shows earlier answers, and the review step lists all three before Submit.
2. Each question accepts an option, several options (`multi`), a typed Other answer, and an option plus a note.
3. Starting answers on the web app and finishing on desktop keeps the earlier answers.
4. Submitting returns one text result in the format in §4, and the agent continues.
5. Skipped and timed-out questions return `(skipped)` and `(no answer)`.
6. The old single-question call still works unchanged.
7. In the plain pi TUI, the same call falls back to one dialog per question and still returns the §4 format.
8. One push is sent per batch, not per question.
9. Unit tests in `picode-core` for answer formatting and validation, and integration tests over the real socket for the harness's `ask_user` frame, `picode.ask` requests, `extension_ui_draft` and `extension_ui_response`.

## 10. Open questions and defaults

| Question | Default |
| --- | --- |
| Most questions per call | 5 |
| Can Alex skip a question? | Yes, returns `(skipped)` |
| Timeout per question or per batch? | Per batch |
| Does the agent get partial answers early? | No, only on Submit or timeout |
| Custom answer on by default? | Yes (`custom: true`) |
