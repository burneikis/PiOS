import type { AppMode } from "../pilot-mode.ts";
import { PilotIcon } from "./icons.tsx";

/** Sessions or Pilot, with a dot on Pilot while it has news and is not on screen. */
export function ModeSwitch({ mode, news, onChange }: {
  mode: AppMode;
  news: boolean;
  onChange: (mode: AppMode) => void;
}) {
  return (
    <div className="mode-switch" role="group" aria-label="Sessions or Pilot">
      <button type="button" aria-pressed={mode === "sessions"} onClick={() => onChange("sessions")}>
        Sessions
      </button>
      <button type="button" aria-pressed={mode === "pilot"} onClick={() => onChange("pilot")}>
        <PilotIcon width={14} height={14} />
        Pilot
        {news && mode !== "pilot" ? <span className="news-dot" role="img" aria-label="has news" /> : null}
      </button>
    </div>
  );
}
