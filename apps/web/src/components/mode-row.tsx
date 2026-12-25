import type { KeyboardEvent } from "react";
import type { SessionMode } from "@pios/protocol";
import { SESSION_MODES } from "../session-modes.ts";

/**
 * Bare, Normal and Full as one segmented row: three steps of the same
 * question, how much of the setup a session starts with.
 *
 * A radio group, so arrow keys move the pick the way they would through a
 * set of radio buttons, and only the picked segment is a tab stop.
 */
export function ModeRow({ value, onChange, label, disabled }: {
  /** Null while the saved mode is still on its way: no segment is picked. */
  value: SessionMode | null;
  onChange: (mode: SessionMode) => void;
  label: string;
  disabled?: boolean;
}) {
  const index = SESSION_MODES.findIndex((m) => m.mode === value);

  const onKey = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = SESSION_MODES[(index + step + SESSION_MODES.length) % SESSION_MODES.length]!;
    onChange(next.mode);
    const group = event.currentTarget as HTMLElement;
    queueMicrotask(() => group.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
  };

  return (
    <div className="mode-row" role="radiogroup" aria-label={label} onKeyDown={onKey}>
      {SESSION_MODES.map((m) => (
        <button
          key={m.mode}
          type="button"
          role="radio"
          aria-checked={m.mode === value}
          tabIndex={m.mode === value || (index < 0 && m === SESSION_MODES[0]) ? 0 : -1}
          disabled={disabled}
          className={m.mode === value ? "on" : undefined}
          onClick={() => onChange(m.mode)}
        >
          {m.label}
        </button>
      ))}
    </div>
  );
}
