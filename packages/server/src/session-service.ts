import { readTranscript, type PiSession, type SessionIndex, type SessionRegistry } from "@pios/pi-host";
import type { AgentMessage, ImageContent, SessionMode, SessionOrigin } from "@pios/protocol";
import type { Inbox } from "./inbox.ts";
import type { MetadataStore } from "./metadata.ts";
import type { Modes } from "./modes.ts";
import type { TrustStore } from "./trust.ts";
import { prepareWorkspace } from "./worktrees.ts";

/** picode's additions: the inbox, modes and the metadata store. */
export interface PicodeDeps {
  inbox: Inbox;
  metadata: MetadataStore;
  modes(): Modes;
  /** `~/.picode/worktrees`. */
  worktreesRoot: string;
}

export interface SessionServiceDeps {
  registry: SessionRegistry;
  index: SessionIndex;
  trust: TrustStore;
  announceSessions(): void;
  picode?: PicodeDeps;
}

export interface StartRequest {
  id: string;
  cwd: string;
  branch?: string;
  worktree: boolean;
  mode: SessionMode;
  origin: SessionOrigin;
  title?: string;
  source?: string;
  key?: string;
  parentId?: string;
  /** `provider/id`; pi's default when left out. */
  model?: string;
  /** Overrides the folder's own project trust. */
  trusted?: boolean;
}

/** The folder or branch asked for cannot be used; retrying will not help. */
export class WorkspaceError extends Error {}

/** Starts, wakes and prompts sessions, whoever asks: an app, a trigger or another session. */
export class SessionService {
  private readonly deps: SessionServiceDeps;

  constructor(deps: SessionServiceDeps) {
    this.deps = deps;
  }

  /** Spawns pi with the mode's flags in the folder, or a worktree of it. */
  async start(picode: PicodeDeps, request: StartRequest): Promise<PiSession> {
    const workspace = await prepareWorkspace({
      cwd: request.cwd,
      branch: request.branch,
      worktree: request.worktree,
      shortId: request.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8),
      worktreesRoot: picode.worktreesRoot,
    }).catch((error: unknown) => {
      throw new WorkspaceError(error instanceof Error ? error.message : String(error));
    });
    const mode = picode.modes()[request.mode];
    const trusted = request.trusted ?? this.deps.trust.isTrusted(request.cwd);
    // Bare sessions are kept in the store too, as rows that disappear with
    // their process: nothing about them outlives it.
    picode.metadata.create({
      id: request.id,
      origin: request.origin,
      mode: request.mode,
      cwd: workspace.cwd,
      branch: workspace.branch,
      worktreePath: workspace.worktreePath,
      trusted,
      source: request.source,
      key: request.key,
      parentId: request.parentId,
    });
    let session: PiSession;
    try {
      session = await this.deps.registry.create({
        id: request.id,
        cwd: workspace.cwd,
        name: request.title,
        model: request.model,
        trustProject: trusted,
        extraArgs: mode.args,
        ephemeral: mode.ephemeral,
      });
    } catch (error) {
      picode.metadata.remove(request.id);
      throw error;
    }
    this.deps.announceSessions();
    return session;
  }

  /**
   * The session's process, started if it does not have one, or nothing when
   * no such session exists. `create` starts one that does not exist at all,
   * under the id the client composed against.
   */
  async wake(
    sessionId: string,
    create?: { cwd: string; name?: string; trustProject?: boolean; model?: string },
  ): Promise<PiSession | undefined> {
    const live = this.deps.registry.get(sessionId);
    if (live) return live;

    const record = await this.deps.index.find(sessionId);
    const cwd = record?.cwd || create?.cwd;
    if (!cwd) return undefined;

    // A picode session wakes with the flags its mode started it with.
    const meta = this.deps.picode?.metadata.get(sessionId);
    const mode = meta ? this.deps.picode!.modes()[meta.mode] : undefined;
    const session = await this.deps.registry.create({
      id: sessionId,
      cwd,
      name: record?.name ?? create?.name,
      // The directory's answer, not this request's: trust outlives the
      // session that first granted it.
      trustProject:
        this.deps.trust.isTrusted(cwd) || (meta?.trusted ?? false) || (create?.trustProject ?? false),
      model: create?.model,
      resumeFrom: record?.path,
      extraArgs: mode?.args,
      ephemeral: mode?.ephemeral,
    });
    if (create?.trustProject) this.deps.trust.set(cwd, true);
    this.deps.announceSessions();
    return session;
  }

  /** The session, if it has been running here; never starts one. */
  live(sessionId: string): PiSession | undefined {
    return this.deps.registry.get(sessionId);
  }

  /** Read from the file when there is one, so a sleeping session stays asleep. */
  async lastAssistantMessage(sessionId: string): Promise<AgentMessage | undefined> {
    const live = this.live(sessionId);
    const file = live?.info.sessionFile ?? (await this.deps.index.find(sessionId))?.path;
    const entries = (file && readTranscript(file)?.entries) || (await live?.getEntries())?.entries || [];
    const last = entries.findLast((entry) => messageOf(entry)?.role === "assistant");
    return last && messageOf(last);
  }

  /** Throws when pi refuses the prompt. */
  async prompt(
    session: PiSession,
    text: string,
    options: { images?: ImageContent[]; streamingBehavior?: "steer" | "followUp" } = {},
  ): Promise<void> {
    const result = await session.prompt(text, options);
    if (!result.accepted) throw new Error(result.error ?? "prompt rejected");
    const picode = this.deps.picode;
    // A new prompt brings an archived session back to the inbox.
    if (picode?.metadata.get(session.id)?.archived) {
      picode.metadata.setArchived(session.id, false);
      await picode.inbox.refresh(session.id);
    }
  }
}

function messageOf(entry: object): AgentMessage | undefined {
  return (entry as { message?: AgentMessage }).message;
}
