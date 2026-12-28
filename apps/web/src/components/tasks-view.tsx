import type { PilotTask, PilotTasks } from "@pios/client-core";
import type { ReactNode } from "react";
import { dayOrTime, folderOf } from "../format.ts";
import type { ChatNames } from "./from-pilot.tsx";
import { CheckIcon, ChevronRightIcon, CloseIcon } from "./icons.tsx";
import { useElapsed } from "./job-cards.tsx";

/** Every task at a glance: what waits on the user, what moves, what came of the rest. */
export function TasksView({ tasks, chats, onOpen }: { tasks: PilotTasks; chats: ChatNames; onOpen: (sessionId: string) => void }) {
  const row = (task: PilotTask, mark: ReactNode, meta: ReactNode) => (
    <TaskRow key={task.session.sessionId} task={task} project={chats.get(task.session.parentId) ?? undefined} mark={mark} meta={meta} onOpen={onOpen} />
  );
  return (
    <>
      <TaskGroup title="Needs you" mark={<span className="sub-dot asking" />}>
        {tasks.needsYou.map((task) =>
          row(task, <span className="sub-dot asking" />, <span className="sub-meta asking">question</span>),
        )}
      </TaskGroup>
      <TaskGroup title="Working" mark={<span className="sub-dot busy" />}>
        {tasks.working.map((task) => row(task, <span className="job-dot" />, <Elapsed since={task.session.startedAt} />))}
      </TaskGroup>
      <TaskGroup title="Finished this week" mark={<CheckIcon className="job-icon ok" width={14} height={14} />}>
        {tasks.finished.map((task) =>
          row(
            task,
            task.failed ? (
              <CloseIcon className="job-icon bad" width={15} height={15} />
            ) : (
              <CheckIcon className="job-icon ok" width={15} height={15} />
            ),
            <span className="sub-meta">{dayOrTime(task.session.endedAt ?? task.session.startedAt)}</span>,
          ),
        )}
      </TaskGroup>
    </>
  );
}

function TaskGroup({ title, mark, children }: { title: string; mark: ReactNode; children: ReactNode[] }) {
  if (!children.length) return null;
  return (
    <section className="sub-card" aria-label={title}>
      <h2 className="sub-card-head muted">
        <span className="sub-icon">{mark}</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function TaskRow({ task, project, mark, meta, onOpen }: {
  task: PilotTask;
  /** The project it is one of, which says more than its folder does. */
  project?: string;
  mark: ReactNode;
  meta: ReactNode;
  onOpen: (sessionId: string) => void;
}) {
  const { session, under, detail } = task;
  const about = [
    project ?? folderOf(session) ?? "",
    session.branch ?? "",
    under ? `${under} more session${under === 1 ? "" : "s"}` : "",
    session.todo ? `todo ${session.todo}` : "",
    detail,
  ];
  return (
    <button type="button" className="sub-row" onClick={() => onOpen(session.sessionId)}>
      <span className="sub-icon">{mark}</span>
      <span className="sub-text">
        <span className="line">{session.name}</span>
        <span className="muted line">{about.filter(Boolean).join(" · ")}</span>
      </span>
      {meta}
      <ChevronRightIcon className="caret" width={14} height={14} />
    </button>
  );
}

function Elapsed({ since }: { since: number }) {
  return <span className="sub-meta">{useElapsed(since)}</span>;
}
