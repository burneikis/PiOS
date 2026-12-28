import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { slug } from "./pilot.ts";
import { writePrivateJson } from "./private-file.ts";
import { ProjectNotes } from "./project-notes.ts";
import { readStretches, SteeringChat, type Stretch } from "./steering-chat.ts";
import { TodoStore } from "./todos.ts";

const VERSION = 1;
const NAME_CHARS = 60;

interface StoredProject {
  id: string;
  name: string;
  cwd: string;
  createdAt: number;
  archivedAt?: number;
  stretches: Stretch[];
}

/**
 * A folder with a name, and with a chat, tasks and todos of its own. The
 * project and its chat go by one id.
 */
export class Project extends SteeringChat {
  name: string;
  readonly cwd: string;
  readonly createdAt: number;
  archivedAt?: number;
  readonly todos: TodoStore;
  readonly notes: ProjectNotes;
  private readonly store: () => void;

  constructor(stored: StoredProject, parts: { todos: TodoStore; notes: ProjectNotes }, store: () => void) {
    super(stored.stretches);
    this.name = stored.name;
    this.cwd = stored.cwd;
    this.createdAt = stored.createdAt;
    this.archivedAt = stored.archivedAt;
    this.todos = parts.todos;
    this.notes = parts.notes;
    this.store = store;
  }

  toJSON(): StoredProject {
    const { id, name, cwd, createdAt, archivedAt, stretches } = this;
    return { id, name, cwd, createdAt, archivedAt, stretches };
  }

  protected save(): void {
    this.store();
  }
}

export interface ProjectStoreOptions {
  /** Where a project that names no folder gets a new one. */
  foldersDir: string;
  onChange?: () => void;
  now?: () => number;
}

/** The user's projects, in the order they were made. */
export class ProjectStore {
  private readonly dir: string;
  private readonly options: ProjectStoreOptions;
  private readonly projects: Project[];

  constructor(dir: string, options: ProjectStoreOptions) {
    this.dir = dir;
    this.options = options;
    this.projects = read(this.path).map((stored) => this.open(stored));
  }

  /** Every project, archived ones included. */
  list(): readonly Project[] {
    return this.projects;
  }

  get(id: string): Project | undefined {
    return this.projects.find((project) => project.id === id);
  }

  /** The project a name means, in any case. Archived ones have to be brought back first. */
  find(name: string): Project | { error: string } {
    const active = this.projects.filter((project) => !project.archivedAt);
    const found = active.find((project) => same(project.name, name));
    if (found) return found;
    if (this.projects.some((project) => same(project.name, name))) return { error: `The project "${tidy(name)}" is archived.` };
    return {
      error: active.length
        ? `There is no project "${tidy(name)}". Projects: ${active.map((project) => project.name).join(", ")}.`
        : `There is no project "${tidy(name)}", or any other yet.`,
    };
  }

  /**
   * The project work in a folder is for: the one the folder is, or the one
   * around it, but not from inside another repository. Several can share a
   * folder, and then only their names tell them apart.
   */
  at(folder: string): Project | { error: string } | undefined {
    const active = this.projects.filter((project) => !project.archivedAt);
    for (let path = resolve(folder); ; path = dirname(path)) {
      const found = active.filter((project) => project.cwd === path);
      if (found.length > 1) {
        return { error: `${found.map((project) => `"${project.name}"`).join(" and ")} are both projects in ${path}. Say which it is for.` };
      }
      if (found.length) return found[0];
      if (path === dirname(path) || existsSync(join(path, ".git"))) return undefined;
    }
  }

  /** `made` says whether the folder is new, and so empty. */
  create({ id, name: asked, cwd }: { id: string; name: string; cwd?: string }): { project: Project; made: boolean } | { error: string } {
    const name = tidy(asked);
    // It names a folder of the daemon's and pi's session file.
    if (!/^[\w-]{8,64}$/.test(id) || this.get(id)) return { error: "That id can't be used for a project." };
    const refused = this.refuseName(name);
    if (refused) return { error: refused };
    if (cwd && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return { error: `There is no folder ${cwd}.` };
    const folder = cwd ? resolve(cwd) : this.makeFolder(name);
    const project = this.open({ id, name, cwd: folder, createdAt: (this.options.now ?? Date.now)(), stretches: [{ id }] });
    this.projects.push(project);
    this.changed();
    return { project, made: !cwd };
  }

  update(id: string, change: { name?: string; archived?: boolean }): { project: Project } | { error: string } {
    const project = this.get(id);
    if (!project) return { error: "There is no such project." };
    const name = change.name === undefined ? project.name : tidy(change.name);
    const archived = change.archived ?? project.archivedAt !== undefined;
    const refused = archived && name ? undefined : this.refuseName(name, project);
    if (refused) return { error: refused };
    project.name = name;
    if (archived !== (project.archivedAt !== undefined)) project.archivedAt = archived ? (this.options.now ?? Date.now)() : undefined;
    this.changed();
    return { project };
  }

  /** Two that go by one name could not be told apart when asked for. */
  private refuseName(name: string, except?: Project): string | undefined {
    if (!name) return "A project needs a name.";
    const taken = this.projects.some((project) => project !== except && !project.archivedAt && same(project.name, name));
    return taken ? `There is already a project "${name}".` : undefined;
  }

  private makeFolder(name: string): string {
    const base = join(this.options.foldersDir, slug(name) || "project");
    let path = base;
    for (let n = 2; existsSync(path); n++) path = `${base}-${n}`;
    mkdirSync(path, { recursive: true });
    return path;
  }

  private open(stored: StoredProject): Project {
    const dir = join(this.dir, stored.id);
    const todos = new TodoStore(join(dir, "todos.json"), { onChange: () => this.options.onChange?.() });
    const notes = new ProjectNotes(join(dir, "notes.md"));
    return new Project(stored, { todos, notes }, () => this.save());
  }

  private get path(): string {
    return join(this.dir, "projects.json");
  }

  private changed(): void {
    this.save();
    this.options.onChange?.();
  }

  private save(): void {
    writePrivateJson(this.path, { v: VERSION, projects: this.projects });
  }
}

function same(a: string, b: string): boolean {
  return tidy(a).toLowerCase() === tidy(b).toLowerCase();
}

function tidy(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, NAME_CHARS);
}

function read(path: string): StoredProject[] {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { v?: unknown; projects?: unknown };
    if (data.v !== VERSION || !Array.isArray(data.projects)) return [];
    return data.projects.flatMap((raw: Partial<StoredProject>) => {
      const stretches = readStretches(raw?.stretches);
      if (!stretches.length || typeof raw.name !== "string" || typeof raw.cwd !== "string") return [];
      return [{ id: stretches[0]!.id, name: raw.name, cwd: raw.cwd, createdAt: raw.createdAt ?? 0, archivedAt: raw.archivedAt, stretches }];
    });
  } catch {
    return [];
  }
}
