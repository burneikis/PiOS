import { dialogChoices, isDialogRequest, stripAnsi, type ExtensionUiRequest } from "@pios/protocol";
import { useState, type FormEvent } from "react";
import { ListRowButton, PickerHeader } from "./ui.tsx";

export interface DialogAnswer {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

/**
 * The agent is blocked on an extension's question until this is answered.
 * It docks above the composer rather than covering the screen: the answer
 * usually depends on the transcript, which a centred modal would hide.
 *
 * Deliberately generic: PiOS renders whatever `method` pi sends and returns
 * the answer verbatim. It decides nothing and remembers nothing, so this is a
 * transport surface, not a permission policy.
 */
export function DialogSheet({ request, onAnswer, onLater }: {
  request: ExtensionUiRequest;
  onAnswer: (answer: DialogAnswer) => void;
  /**
   * Closes the question without answering it, so the transcript and the
   * composer come back. Without it, closing declines the question.
   */
  onLater?: () => void;
}) {
  const [text, setText] = useState(request.prefill ?? "");
  const cancel = () => onAnswer({ cancelled: true });
  const title = stripAnsi(request.title ?? "The agent is asking");
  // A method with no renderer would be an unanswerable card, which is worse
  // than declining it: the agent stays blocked either way.
  const answerable = isDialogRequest(request);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onAnswer({ value: text });
  };
  const choices = dialogChoices(request);
  const other = request.method === "select" && choices.other;
  const typed = other || request.method === "input" || request.method === "editor";

  const body = (
    <>
      <PickerHeader
        title={title}
        onCancel={onLater ?? cancel}
        cancelLabel={onLater ? "answer later" : "cancel"}
        wrap
      />

      {answerable ? null : (
        <>
          <p className="muted">This request cannot be shown here.</p>
          <div className="row">
            <button type="button" onClick={cancel}>
              Dismiss
            </button>
          </div>
        </>
      )}

      {request.method === "confirm" ? (
        <>
          {request.message ? <p className="muted">{stripAnsi(request.message)}</p> : null}
          <div className="row">
            <button type="button" onClick={() => onAnswer({ confirmed: false })}>
              Deny
            </button>
            <button type="button" className="primary" onClick={() => onAnswer({ confirmed: true })}>
              Allow
            </button>
          </div>
        </>
      ) : null}

      {request.method === "select" ? (
        <div className="scroll-y">
          {choices.options.map((option, index) => (
            // Displayed without styling, answered with the original string:
            // the extension compares against exactly what it sent.
            <ListRowButton key={`${index}:${option}`} onClick={() => onAnswer({ value: option })}>
              <span className="line">{stripAnsi(option)}</span>
            </ListRowButton>
          ))}
        </div>
      ) : null}

      {request.method === "input" || other ? (
        <div className="field">
          <input
            // Beside options the keyboard would cover what there is to pick.
            autoFocus={!other}
            aria-label={other ? "Other answer" : title}
            value={text}
            placeholder={other ? "Other" : request.placeholder ?? ""}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
      ) : null}

      {request.method === "editor" ? (
        <div className="field">
          <textarea autoFocus rows={8} value={text} onChange={(event) => setText(event.target.value)} />
        </div>
      ) : null}

      {answerable && (typed || onLater) ? (
        <div className="row">
          {/* With Later in the header, declining needs its own button: the
              agent gets "no answer" and carries on. */}
          {onLater ? (
            <button type="button" className="ghost" onClick={cancel}>
              Don't answer
            </button>
          ) : null}
          {typed ? (
            <button type="submit" className="primary" disabled={other && !text.trim()}>
              Send
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );

  return typed ? (
    <form className="dialog" onSubmit={submit}>
      {body}
    </form>
  ) : (
    <section className="dialog">{body}</section>
  );
}
