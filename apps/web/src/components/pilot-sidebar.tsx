import type { SessionSummary } from "@pios/protocol";
import { useSubSessions } from "../client-provider.tsx";
import { basename, folderOf, relativeTime } from "../format.ts";
import { pilotLine, type PilotGroups } from "../pilot-mode.ts";
import { FromPilot } from "./from-pilot.tsx";
import { CheckIcon, PilotIcon } from "./icons.tsx";
import { ListRowButton } from "./ui.tsx";

/**
 * Beside the pilot chat on a wide window: the chat itself, then the sessions
 * that want something, run, or finished unread. The rest is in Sessions.
 */
export function PilotSidebar({ groups, news, pilotId, openId, onOpen }: {
  groups: PilotGroups;
  news: boolean;
  pilotId: string;
  /** The session on screen, pilot's own id for its chat, or null on another tab. */
  openId: string | null;
  onOpen: (sessionId: string) => void;
}) {
  const subs = useSubSessions();
  const subOf = (session: SessionSummary) => subs.find((s) => s.sessionId === session.sessionId);

  const row = (session: SessionSummary, doing: string, mark: React.ReactNode) => (
    <li key={session.sessionId} className={session.sessionId === openId ? "active" : ""}>
      <ListRowButton className="session" onClick={() => onOpen(session.sessionId)}>
        <span className="name line">
          {session.name ?? session.preview ?? basename(session.cwd)}
          {subOf(session)?.parentId === pilotId ? <FromPilot /> : null}
        </span>
        <span className="muted line">{`${folderOf(subOf(session) ?? session)} · ${doing}`}</span>
        <span className="pilot-mark">{mark}</span>
      </ListRowButton>
    </li>
  );

  return (
    <nav className="sessions pilot-list" aria-label="Pilot">
      <ul className="scroll-y">
        <li className={openId === pilotId ? "active" : ""}>
          <ListRowButton className="session" onClick={() => onOpen(pilotId)}>
            <span className="name line">
              <PilotIcon width={14} height={14} /> Pilot chat
            </span>
            <span className="muted line">{pilotLine(groups)}</span>
            <span className="pilot-mark">{news ? <span className="news-dot" role="img" aria-label="has news" /> : null}</span>
          </ListRowButton>
        </li>
        {groups.waiting.length ? <li className="group-label">Needs you</li> : null}
        {groups.waiting.map((s) => row(s, "asks a question", <span className="news-dot" />))}
        {groups.running.length ? <li className="group-label">Running</li> : null}
        {groups.running.map((s) => row(s, subOf(s)?.activity ?? "working", <span className="job-dot" />))}
        {groups.finished.length ? <li className="group-label">Finished, unread</li> : null}
        {groups.finished.map((s) =>
          row(s, relativeTime(s.updatedAt), <CheckIcon className="job-icon ok" width={14} height={14} />),
        )}
      </ul>
    </nav>
  );
}
