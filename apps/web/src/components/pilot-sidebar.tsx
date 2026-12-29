import type { SessionSummary } from "@pios/protocol";
import { useRef } from "react";
import { useSubSessions } from "../client-provider.tsx";
import { basename, folderOf, relativeTime } from "../format.ts";
import { projectLine, type ProjectState } from "../project-line.ts";
import { useReorder } from "../motion.ts";
import { pilotLine, type PilotGroups } from "../pilot-mode.ts";
import { FromChat, type ChatNames } from "./from-pilot.tsx";
import { CheckIcon, PilotIcon } from "./icons.tsx";
import { ProjectMark } from "./projects-view.tsx";
import { ListRowButton } from "./ui.tsx";

/**
 * Beside the pilot chat on a wide window: the chat itself, the projects, then
 * the sessions that want something, run, or finished unread. The rest is in Sessions.
 */
export function PilotSidebar({ groups, projects, chats, news, pilotId, openId, onOpen }: {
  groups: PilotGroups;
  projects: readonly ProjectState[];
  chats: ChatNames;
  news: boolean;
  pilotId: string;
  /** The session on screen, pilot's own id for its chat, or null on another tab. */
  openId: string | null;
  onOpen: (sessionId: string) => void;
}) {
  const subs = useSubSessions();
  const subOf = (session: SessionSummary) => subs.find((s) => s.sessionId === session.sessionId);

  const list = useRef<HTMLUListElement>(null);
  const listed = [groups.waiting, groups.running, groups.finished].map((group) => group.map((s) => s.sessionId).join());
  useReorder(list, [...projects.map((p) => p.project.projectId), ...listed].join("|"));

  const row = (session: SessionSummary, doing: string, mark: React.ReactNode) => (
    <li key={session.sessionId} className={session.sessionId === openId ? "active" : ""}>
      <ListRowButton className="session" onClick={() => onOpen(session.sessionId)}>
        <span className="name line">
          {session.name ?? session.preview ?? basename(session.cwd)}
          <FromChat chats={chats} parentId={subOf(session)?.parentId} />
        </span>
        <span className="muted line">{`${folderOf(subOf(session) ?? session)} · ${doing}`}</span>
        <span className="pilot-mark">{mark}</span>
      </ListRowButton>
    </li>
  );

  return (
    <nav className="sessions pilot-list" aria-label="Pilot">
      <ul className="scroll-y" ref={list}>
        <li className={openId === pilotId ? "active" : ""}>
          <ListRowButton className="session" onClick={() => onOpen(pilotId)}>
            <span className="name line">
              <PilotIcon width={14} height={14} /> Pilot chat
            </span>
            <span className="muted line">{pilotLine(groups)}</span>
            <span className="pilot-mark">{news ? <span className="news-dot" role="img" aria-label="has news" /> : null}</span>
          </ListRowButton>
        </li>
        {projects.length ? <li className="group-label">Projects</li> : null}
        {projects.map((state) => (
          <li key={state.project.projectId} className={state.project.projectId === openId ? "active" : ""}>
            <ListRowButton className="session" onClick={() => onOpen(state.project.projectId)}>
              <span className="name line">{state.project.name}</span>
              <span className="muted line">{projectLine(state)}</span>
              <span className="pilot-mark">
                <ProjectMark state={state} />
              </span>
            </ListRowButton>
          </li>
        ))}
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
