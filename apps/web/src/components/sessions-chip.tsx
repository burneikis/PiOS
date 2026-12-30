import { runningSessions, type RunningSession } from "@pios/client-core";
import { useSubSessions } from "../client-provider.tsx";
import { useSessionLinks } from "../open-session.tsx";
import { HeaderChip } from "./header-chip.tsx";
import { useElapsed } from "./job-cards.tsx";

/** "2 sessions" in a project's chat while any of its tasks, or what they started, is at work. */
export function SessionsChip({ chatId }: { chatId: string }) {
  const running = runningSessions(useSubSessions(), chatId);
  if (running.length === 0) return null;
  return (
    <HeaderChip count={running.length} noun="session" label="session" title="Running sessions">
      {(close) => running.map((row) => <SessionRow key={row.session.sessionId} row={row} onOpen={close} />)}
    </HeaderChip>
  );
}

function SessionRow({ row, onOpen }: { row: RunningSession; onOpen: () => void }) {
  const { session, under, detail } = row;
  const links = useSessionLinks();
  const elapsed = useElapsed(session.startedAt);
  const now = session.waiting ? [detail] : [elapsed, detail ?? "working"];
  return (
    <div className="jobs-row">
      <span className={session.waiting ? "sub-dot asking" : "job-dot"} aria-hidden="true" />
      <button
        type="button"
        className="jobs-row-text"
        onClick={() => {
          onOpen();
          links.open(session.sessionId);
        }}
      >
        <span className="line">{session.name}</span>
        <span className="muted line">{[under, ...now].filter(Boolean).join(" · ")}</span>
      </button>
    </div>
  );
}
