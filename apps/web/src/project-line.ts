import type { PilotTasks, Project } from "@pios/client-core";
import { collapseHome } from "./format.ts";

export interface ProjectState {
  project: Project;
  tasks: PilotTasks;
  /** Its chat said something that has not been seen. */
  news: boolean;
}

/** What a project's row says under its name: what there is, not what there isn't. */
export function projectLine({ project, tasks }: ProjectState): string {
  const parts = [
    tasks.needsYou.length ? `${tasks.needsYou.length} waiting on you` : "",
    tasks.working.length ? `${tasks.working.length} working` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : collapseHome(project.cwd);
}
