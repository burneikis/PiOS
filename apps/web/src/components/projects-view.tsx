import type { Project } from "@pios/client-core";
import { useState } from "react";
import { collapseHome } from "../format.ts";
import { projectLine, type ProjectState } from "../project-line.ts";
import { ArchiveIcon, CheckIcon, ChevronRightIcon, FolderIcon, PlusIcon } from "./icons.tsx";
import { ListRowButton, ModalCard, PickerHeader } from "./ui.tsx";

export function ProjectMark({ state }: { state: ProjectState }) {
  if (state.tasks.needsYou.length || state.project.session.awaitingInput) return <span className="sub-dot asking" />;
  if (state.tasks.working.length || state.project.session.status === "running") return <span className="job-dot" />;
  return state.news ? <span className="news-dot" role="img" aria-label="has news" /> : null;
}

/** The user's projects, each a way into its chat, and the ones put away. */
export function ProjectsView({ states, archived, onOpen, onNew, onRestore }: {
  states: readonly ProjectState[];
  archived: readonly Project[];
  onOpen: (projectId: string) => void;
  onNew: () => void;
  onRestore: (projectId: string) => void;
}) {
  return (
    <>
      <section className="sub-card" aria-label="Projects">
        {states.map((state) => (
          <button key={state.project.projectId} type="button" className="sub-row" onClick={() => onOpen(state.project.projectId)}>
            <span className="sub-icon">
              <FolderIcon width={15} height={15} />
            </span>
            <span className="sub-text">
              <span className="line">{state.project.name}</span>
              <span className="muted line">{projectLine(state)}</span>
            </span>
            <ProjectMark state={state} />
            <ChevronRightIcon className="caret" width={14} height={14} />
          </button>
        ))}
        <button type="button" className="sub-row muted" onClick={onNew}>
          <span className="sub-icon">
            <PlusIcon width={15} height={15} />
          </span>
          New project
        </button>
      </section>
      {archived.length ? (
        <section className="sub-card" aria-label="Archived">
          <h2 className="sub-card-head muted">
            <span className="sub-icon">
              <ArchiveIcon width={14} height={14} />
            </span>
            Archived
          </h2>
          {archived.map((project) => (
            <div key={project.projectId} className="sub-row archived">
              <span className="sub-text">
                <span className="line">{project.name}</span>
                <span className="muted line">{collapseHome(project.cwd)}</span>
              </span>
              <button type="button" className="ghost sm" onClick={() => onRestore(project.projectId)}>
                Restore
              </button>
            </div>
          ))}
        </section>
      ) : null}
    </>
  );
}

export interface ProjectDraft {
  name: string;
  /** An existing folder to use. Absent, the machine makes a new one. */
  folder?: { cwd: string; trust: boolean };
}

/** Naming a project and saying where it lives. Picking a folder is a step of its own, which gives this its draft back. */
export function NewProject({ draft, taken, onChange, onPickFolder, onCreate, onCancel }: {
  draft: ProjectDraft;
  /** Names in use, which would be refused. */
  taken: readonly string[];
  onChange: (draft: ProjectDraft) => void;
  onPickFolder: () => void;
  onCreate: () => void;
  onCancel: () => void;
}) {
  const [tried, setTried] = useState(false);
  const name = draft.name.trim();
  const used = taken.some((other) => other.toLowerCase() === name.toLowerCase());
  const place = (chosen: boolean, title: string, detail: string, onClick: () => void) => (
    <ListRowButton icon={<FolderIcon />} trailing={chosen ? <CheckIcon width={16} height={16} /> : null} onClick={onClick}>
      <span className="name line">{title}</span>
      <span className="muted line">{detail}</span>
    </ListRowButton>
  );
  return (
    <ModalCard
      className="picker new-project"
      onSubmit={(event) => {
        event.preventDefault();
        if (name && !used) onCreate();
        else setTried(true);
      }}
    >
      <PickerHeader
        title="New project"
        onCancel={onCancel}
        action={
          <button type="submit" disabled={!name || used}>
            Create
          </button>
        }
      />
      <input
        aria-label="project name"
        placeholder="Name"
        autoFocus
        maxLength={60}
        value={draft.name}
        onChange={(event) => onChange({ ...draft, name: event.target.value })}
      />
      {used ? <p className="error">There is already a project with that name.</p> : tried && !name ? <p className="error">Give it a name.</p> : null}
      <ul className="dirlist" aria-label="Folder">
        <li>{place(!draft.folder, "New folder", "An empty one, named after the project", () => onChange({ name: draft.name }))}</li>
        <li>
          {place(
            Boolean(draft.folder),
            "Existing folder",
            draft.folder ? collapseHome(draft.folder.cwd) : "One with your code in it",
            onPickFolder,
          )}
        </li>
      </ul>
    </ModalCard>
  );
}
