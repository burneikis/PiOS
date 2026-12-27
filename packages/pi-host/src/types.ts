import type {
  AgentEvent,
  BashResult,
  CommandOption,
  ModelOption,
  ExtensionUiRequest,
  ExtensionUiResponse,
  ImageContent,
  SessionPresentation,
  SessionEntry,
  SessionStats,
  StreamingBehavior,
} from "@pios/protocol";

/**
 * `cold` is a session with no process behind it, which is a resting state and
 * not a failure: the transcript is on disk and the next command wakes it.
 */
export type SessionStatus =
  | "starting"
  | "idle"
  | "running"
  | "cold"
  | "crashed"
  | "disposed";

/**
 * Everything the daemon publishes for one session.
 *
 * Status changes and recovery notices ride the same stream as agent events so
 * that a reconnecting client replays them in the order they happened, instead
 * of reconstructing ordering from two sources.
 */
export type HostEvent =
  | { type: "agent_event"; event: AgentEvent }
  | {
      type: "bash_state";
      command: string;
      excludeFromContext: boolean;
      running: boolean;
      result?: BashResult;
    }
  | { type: "extension_ui_request"; request: ExtensionUiRequest }
  | { type: "extension_ui_closed"; id: string }
  | { type: "status"; status: SessionStatus }
  | { type: "session_recovered"; leafId: string | null; reason: string };

export interface BufferedEvent {
  seq: number;
  at: number;
  event: HostEvent;
}

export interface EntriesPage {
  entries: SessionEntry[];
  leafId: string | null;
  /**
   * The cursor was not recognised, so `entries` is the whole session and the
   * client must discard what it had. pi fails an unknown `since` outright; the
   * host turns that into a reset rather than surfacing it as an error.
   */
  reset: boolean;
}

export interface PromptOptions {
  images?: ImageContent[];
  /** Required while the agent streams. Ignored when it is idle. */
  streamingBehavior?: StreamingBehavior;
}

export interface ModelListing {
  models: ModelOption[];
  /** True when this is the full catalogue, including when there is no scope. */
  all: boolean;
}

export interface BranchResult {
  /**
   * The branched session file, for the caller to open as its own session.
   * Absent when the branch would be empty, i.e. the opening turn.
   */
  sessionFile?: string;
  /** The user message the branch stops before, so it can be re-composed. */
  text: string;
}

/**
 * Writes the history up to `leafId` out as a new session file.
 *
 * Injected rather than imported so the hosts can be driven by a stub that
 * does not speak pi's on-disk format.
 */
export type BranchSessionFile = (args: {
  sessionFile: string;
  cwd: string;
  leafId: string;
}) => string | undefined;

export interface PromptResult {
  accepted: boolean;
  error?: string;
}

export interface SessionInfo {
  id: string;
  cwd: string;
  name?: string;
  /** Whether project-local extensions, settings, and packages were loaded. */
  trusted: boolean;
  status: SessionStatus;
  /** Blocked on an extension dialog: running, but waiting on a human. */
  awaitingInput: boolean;
  sessionFile?: string;
  /** The files the conversation ran in before `sessionFile`, oldest first. */
  earlierFiles?: string[];
  /** Durable cursor: the last entry pi persisted. */
  leafId: string | null;
  /** Live cursor: the newest buffered event, including in-flight partials. */
  lastSeq: number;
  /** When the daemon first had a process for it. */
  startedAt: number;
  /** When a turn or shell command last began or ended in it, 0 before any. */
  updatedAt: number;
  /** First user message, absent until one is seen. */
  preview?: string;
  /** Active model, absent until pi resolves one. */
  model?: ModelOption;
  /** Effective thinking level, absent until pi resolves one. */
  thinkingLevel?: string;
  /** Levels the active model accepts; `["off"]` for a model without reasoning. */
  thinkingLevels: string[];
  /** Whether pi compacts on its own near the context limit; absent until known. */
  autoCompaction?: boolean;
  /** Last prompt or shell command this process saw, absent until one. */
  userActiveAt?: number;
}

/** What `clearQueue` took off pi's queue, oldest first. */
export interface QueuedMessages {
  steering: string[];
  followUp: string[];
}

export interface StartOverOptions {
  /** pi's id for the new file. */
  fileId: string;
  /** Replaces the session's own arguments. */
  extraArgs?: string[];
}

export interface PiSession {
  readonly id: string;
  readonly info: SessionInfo;

  prompt(text: string, options?: PromptOptions): Promise<PromptResult>;
  steer(text: string, images?: ImageContent[]): Promise<PromptResult>;
  followUp(text: string, images?: ImageContent[]): Promise<PromptResult>;

  /** Delta since a durable entry id, or the whole session when omitted. */
  getEntries(since?: string): Promise<EntriesPage>;

  /**
   * Copies the history before a user turn into a session file of its own.
   *
   * This session is not touched: the branch becomes a separate session, so the
   * conversation it was cut from stays live and intact.
   */
  branch(entryId: string): Promise<BranchResult>;

  interrupt(): Promise<void>;
  dispose(): Promise<void>;

  /**
   * Runs one shell command in the session cwd, as pi's `!` does.
   *
   * One at a time per session: `abort_bash` carries no id, so a second
   * concurrent command would make cancellation ambiguous. Output is recorded
   * in the transcript unless `excludeFromContext` keeps it out of the model's
   * view.
   */
  runBash(command: string, options?: { excludeFromContext?: boolean }): Promise<BashResult>;
  abortBash(): Promise<void>;

  /** Dialogs waiting on a human, oldest first. Survives client reconnects. */
  readonly pendingDialogs: ExtensionUiRequest[];
  /** Current status lines, widgets and title asked for by extensions. */
  readonly presentation: SessionPresentation;
  /** First answer wins; a stale or unknown id is ignored. */
  answerDialog(response: ExtensionUiResponse): boolean;

  /** The session's model scope, or the whole catalogue when asked for it. */
  listModels(options?: { all?: boolean }): Promise<ModelListing>;
  /** Slash commands invokable via `prompt`; excludes built-in TUI commands. */
  listCommands(): Promise<CommandOption[]>;
  /** Tokens, cost and context window for the session so far. */
  getStats(): Promise<SessionStats>;
  setModel(provider: string, modelId: string): Promise<void>;
  setThinkingLevel(level: string): Promise<void>;
  /** pi's `/name`: persisted in the session file, shown wherever it is listed. */
  setName(name: string): Promise<void>;
  /**
   * pi's `/compact`. Resolves once pi has started it: a compaction runs for
   * as long as a turn, and its progress and outcome arrive as events.
   */
  compact(customInstructions?: string): Promise<void>;
  /** pi's own setting, so it outlives this session and reaches the TUI too. */
  setAutoCompaction(enabled: boolean): Promise<void>;

  /**
   * Reloads the session under a different project trust, in place.
   *
   * pi takes trust from its launch flags, so this replaces the agent; the
   * session id, transcript, and subscribers survive it.
   */
  setProjectTrust(trustProject: boolean): Promise<void>;

  /**
   * pi's `/reload`: extensions, skills, templates and context files are read
   * again. Replaces the agent in place, like a trust change. Refused while
   * the agent, a compaction or a shell command is running, as pi refuses it.
   */
  reload(): Promise<void>;

  /**
   * Goes on in a new session file, so the agent starts with an empty context.
   * The id, the model, the subscribers and the transcript clients read all
   * carry on. False, and nothing changed, while the agent is busy.
   */
  startOver?(next: StartOverOptions): Promise<boolean>;

  /** pi's `/export` to HTML. Resolves to the absolute path written. */
  exportHtml(outputPath?: string): Promise<string>;

  /**
   * Takes every queued steer and follow-up back off pi's queue, as the TUI's
   * dequeue does, so they can be edited and sent again.
   */
  clearQueue(): Promise<QueuedMessages>;

  subscribe(listener: (event: BufferedEvent) => void): () => void;
  /** Buffered events after `sinceSeq`, for a client that was away. */
  replay(sinceSeq?: number): { events: BufferedEvent[]; gap: boolean };
}

export interface CreateSessionOptions {
  id?: string;
  cwd: string;
  name?: string;
  /**
   * Explicit, never inherited. pi's headless trust behaviour depends on
   * machine state, so the daemon decides per session and reports what it did.
   */
  trustProject?: boolean;
  model?: string;
  thinkingLevel?: string;
  /** Resume an existing session file instead of starting a new one. */
  resumeFrom?: string;
  /** pi's own id for the file, when the session's name for clients is another. */
  fileId?: string;
  /**
   * Files the conversation ran in before this one, oldest first. Clients read
   * them as one transcript; the agent sees only its own.
   */
  earlierFiles?: string[];
  /**
   * Arguments for this session's pi alone, after the host's own. Kept for
   * the session's life, so a restart or a wake starts the same pi.
   */
  extraArgs?: string[];
  /** Laid over the host's environment for this session's pi, also kept for its life. */
  extraEnv?: Record<string, string>;
}
