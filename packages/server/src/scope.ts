import { resolve, sep } from "node:path";
import type { SteeringChat } from "./steering-chat.ts";
import type { SubSessionHost } from "./sub-sessions.ts";

/** What one session's agent gets to know of another: all of it, only what it is called and how it stands, or nothing. */
export type Sight = "all" | "state" | "none";

export interface ScopeDeps {
  subSessions: Pick<SubSessionHost, "get">;
  pilot: SteeringChat;
  /** The project whose chat an id is. */
  project: (sessionId: string) => SteeringChat | undefined;
}

/**
 * Keeps projects out of each other.
 *
 * A project's chat, its tasks and what those start see that project alone,
 * and the ordinary sessions in its folder. Pilot sees how a project's tasks
 * stand, and leaves what is in them to the project's own chat.
 */
export class Scope {
  private readonly deps: ScopeDeps;

  constructor(deps: ScopeDeps) {
    this.deps = deps;
  }

  /** The chat a session's work belongs to, if a chat started it or what started it. */
  chatOf(sessionId: string): SteeringChat | undefined {
    const { pilot, project, subSessions } = this.deps;
    for (let id: string | undefined = sessionId; id; id = subSessions.get(id)?.parentId) {
      const chat = pilot.owns(id) ? pilot : project(id);
      if (chat) return chat;
    }
    return undefined;
  }

  sight(askerId: string, target: { id: string; cwd: string }): Sight {
    const { pilot } = this.deps;
    const own = this.chatOf(askerId);
    const theirs = this.chatOf(target.id);
    if (own && own !== pilot) {
      if (theirs) return theirs === own ? "all" : "none";
      return inside(own.cwd, target.cwd) ? "all" : "none";
    }
    if (pilot.owns(askerId) && theirs && theirs !== pilot) return theirs.owns(target.id) ? "none" : "state";
    return "all";
  }
}

function inside(folder: string, path: string): boolean {
  return path !== "" && `${resolve(path)}${sep}`.startsWith(`${resolve(folder)}${sep}`);
}
