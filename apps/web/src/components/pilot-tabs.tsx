import type { ReactNode } from "react";
import type { PilotTab } from "../pilot-mode.ts";
import { ChatIcon, FolderIcon, TasksIcon, TodoIcon } from "./icons.tsx";

/** Pilot's own screens: along the bottom of a phone, and of the sidebar on a wide window. */
export function PilotTabs({ tab, news, projects, needsYou, onChange }: {
  tab: PilotTab;
  /** Pilot said something that has not been seen. */
  news: boolean;
  /** Whether a project's chat did, or null on a machine that keeps no projects. */
  projects: { news: boolean } | null;
  /** How many tasks wait on the user. */
  needsYou: number;
  onChange: (tab: PilotTab) => void;
}) {
  const button = (name: PilotTab, label: string, icon: ReactNode, mark: ReactNode) => (
    <button type="button" aria-current={tab === name ? "page" : undefined} onClick={() => onChange(name)}>
      <span className="tab-icon">
        {icon}
        {mark}
      </span>
      {label}
    </button>
  );
  const dot = <span className="news-dot" role="img" aria-label="has news" />;
  return (
    <nav className="pilot-tabs" aria-label="Pilot tabs">
      {button("chat", "Chat", <ChatIcon />, news ? dot : null)}
      {projects ? button("projects", "Projects", <FolderIcon />, projects.news ? dot : null) : null}
      {button("tasks", "Tasks", <TasksIcon />, needsYou ? (
        <span className="tab-count" aria-label={`${needsYou} waiting on you`}>{needsYou}</span>
      ) : null)}
      {button("todos", "Todos", <TodoIcon />, null)}
    </nav>
  );
}

/** The frame Projects, Tasks and Todos share, with the chat's own header over it. */
export function PilotPane({ top, title, detail, notice, onDismissNotice, hint, children }: {
  /** The machine and the switch, which a phone has no sidebar for. */
  top: ReactNode;
  title: string;
  detail: string;
  notice?: string | null;
  onDismissNotice: () => void;
  hint: string;
  children: ReactNode;
}) {
  return (
    <section className="chat pilot-pane">
      <header className="chat-header">
        <div className="pilot-top">{top}</div>
        <div className="title pilot-title wide-only">
          {title}
          <span className="muted line">{detail}</span>
        </div>
      </header>
      {notice ? (
        <p className="banner error" onClick={onDismissNotice}>
          {notice}
        </p>
      ) : null}
      <div className="scroll-y">
        <div className="pilot-column">
          {children}
          <p className="muted pilot-hint">{hint}</p>
        </div>
      </div>
    </section>
  );
}
