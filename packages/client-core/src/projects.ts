import type { Project as ProjectRow, ServerFrame, SessionSummary, Todo, TodoChange } from "@pios/protocol";
import { chatSummary } from "./pilot.ts";
import { Listeners } from "./listeners.ts";
import { readVersioned, writeVersioned, type StorageAdapter } from "./storage.ts";
import { applied } from "./todos.ts";

/** A folder with a name, and with a chat, tasks and todos of its own. */
export interface Project {
  /** Also the session id of its chat. */
  projectId: string;
  name: string;
  cwd: string;
  createdAt: number;
  archived: boolean;
  todos: readonly Todo[];
  /** Its chat's state, worded like any session's. */
  session: SessionSummary;
  alert?: { text: string; at: number };
  /** False while all there is of it is what the last run remembered. */
  live: boolean;
}

export type ProjectCommand =
  | { type: "project_create"; projectId: string; name: string; cwd?: string; trustProject?: boolean }
  | { type: "project_update"; projectId: string; name?: string; archived?: boolean }
  | { type: "todos_change"; projectId: string; change: TodoChange };

const KEY = "pios.projects";
const VERSION = 1;

/**
 * The machine's projects, as the daemon last sent them with this app's own
 * changes already in them. The daemon's next list replaces it, which is also
 * what undoes a change that was refused.
 */
export class ProjectStore {
  /** Null until a daemon that keeps projects has said so. */
  private projects: readonly Project[] | null;
  private saved = "";
  private readonly storage: StorageAdapter;
  private readonly send: (command: ProjectCommand) => boolean;
  private readonly newId: () => string;
  private readonly handlers = new Listeners<[readonly Project[] | null]>();

  constructor(storage: StorageAdapter, send: (command: ProjectCommand) => boolean, newId: () => string) {
    this.storage = storage;
    this.send = send;
    this.newId = newId;
    const rows = readVersioned<ProjectRow[] | null>(storage, KEY, VERSION, null);
    // What a chat was doing then says nothing of now.
    this.projects = rows?.map((row) => ({
      ...projectOf({ ...row, summary: row.summary && { ...row.summary, status: "cold", awaitingInput: false } }),
      live: false,
    })) ?? null;
  }

  all(): readonly Project[] | null {
    return this.projects;
  }

  get(projectId: string): Project | undefined {
    return this.projects?.find((project) => project.projectId === projectId);
  }

  subscribe(handler: (projects: readonly Project[] | null) => void): () => void {
    return this.handlers.add(handler);
  }

  /** Its id, or null when it could not be sent. Without a folder it gets a new one. */
  create(project: { name: string; cwd?: string; trustProject?: boolean }): string | null {
    const projectId = this.newId();
    return this.send({ type: "project_create", projectId, ...project }) ? projectId : null;
  }

  /** False when it could not be sent; then nothing changed. As with the two below. */
  update(projectId: string, change: { name?: string; archived?: boolean }): boolean {
    if (!this.send({ type: "project_update", projectId, ...change })) return false;
    this.patch(projectId, (project) => ({ ...project, ...change, name: change.name?.trim() || project.name }));
    return true;
  }

  changeTodos(projectId: string, change: TodoChange): boolean {
    if (!this.send({ type: "todos_change", projectId, change })) return false;
    this.patch(projectId, (project) => ({ ...project, todos: applied(project.todos, change) }));
    return true;
  }

  onFrame(frame: ServerFrame): void {
    if (frame.type === "projects") {
      const text = JSON.stringify(frame.projects);
      if (text !== this.saved) writeVersioned(this.storage, KEY, VERSION, frame.projects);
      this.saved = text;
      this.set(frame.projects.map(projectOf));
    } else if (frame.type === "session_state" && this.get(frame.sessionId)) {
      this.patch(frame.sessionId, (project) => ({ ...project, session: chatSummary(project, frame.summary) }));
    }
  }

  private patch(projectId: string, change: (project: Project) => Project): void {
    if (this.projects) this.set(this.projects.map((project) => (project.projectId === projectId ? change(project) : project)));
  }

  private set(projects: readonly Project[]): void {
    this.projects = projects;
    this.handlers.emit(projects);
  }
}

function projectOf({ projectId, name, cwd, createdAt, archived, todos, summary, alert }: ProjectRow): Project {
  const session = chatSummary({ projectId, name, cwd }, summary);
  return { projectId, name, cwd, createdAt, archived: archived ?? false, todos, session, alert, live: true };
}
