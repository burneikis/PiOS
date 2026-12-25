import type {
  AgentEvent,
  BashResult,
  CommandOption,
  ImageContent,
  ModelOption,
  SessionEntry,
  SessionStats,
} from "@pios/protocol";
import { AgentEventSchema, BashResultSchema, SessionStatsSchema } from "@pios/protocol";
import { basename, extname, resolve } from "node:path";
import { BaseSession } from "./base-session.ts";
import { messageOf } from "./errors.ts";
import { sliceEntries } from "./transcript-file.ts";
import type {
  CreateSessionOptions,
  EntriesPage,
  ModelListing,
  BranchSessionFile,
  PiSession,
  PromptOptions,
  PromptResult,
  QueuedMessages,
} from "./types.ts";

/**
 * The slice of pi's `AgentSession` this host uses.
 *
 * Structural rather than imported so the host can be driven by a stub in
 * tests. The real `AgentSession` satisfies it as-is.
 */
/** The parts of a pi-ai `Model` this host reads. */
export interface AgentModelLike {
  id: string;
  name: string;
  provider: string;
}

/** Extension command, prompt template, or skill, as pi exposes them. */
export interface CommandSourceLike {
  /** Extension commands carry a collision-suffixed invocation name. */
  invocationName?: string;
  name?: string;
  description?: string;
  sourceInfo?: { path?: string; scope?: string };
}

export interface AgentSessionLike {
  readonly isStreaming: boolean;
  readonly model?: AgentModelLike;
  /** Models pi was scoped to (`--models`), empty when unscoped. */
  readonly scopedModels?: ReadonlyArray<{ model: AgentModelLike }>;
  readonly modelRuntime?: {
    getAvailable(): Promise<readonly AgentModelLike[]>;
    getModel(provider: string, modelId: string): AgentModelLike | undefined;
  };
  setModel?(model: AgentModelLike): Promise<void>;
  /** Slash command sources. All optional: a stub session has none of them. */
  readonly extensionRunner?: {
    getRegisteredCommands(): readonly CommandSourceLike[];
  };
  readonly promptTemplates?: readonly CommandSourceLike[];
  readonly resourceLoader?: {
    getSkills(): { skills: readonly CommandSourceLike[] };
  };
  getSessionStats?(): unknown;
  readonly thinkingLevel?: string;
  setThinkingLevel?(level: string): void;
  getAvailableThinkingLevels?(): string[];
  readonly sessionName?: string;
  setSessionName?(name: string): void;
  compact?(customInstructions?: string): Promise<unknown>;
  readonly autoCompactionEnabled?: boolean;
  setAutoCompactionEnabled?(enabled: boolean): void;
  /** Resolves to the path written, relative to the process cwd when relative. */
  exportToHtml?(outputPath?: string): Promise<string>;
  clearQueue?(): { steering: string[]; followUp: string[] };
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly sessionManager: {
    getEntries(): SessionEntry[];
    getLeafId(): string | null;
  };
  subscribe(listener: (event: unknown) => void): () => void;
  prompt(
    text: string,
    options?: {
      images?: ImageContent[];
      streamingBehavior?: "steer" | "followUp";
      /** Fires once the prompt is accepted or rejected, before the run ends. */
      preflightResult?: (success: boolean) => void;
    },
  ): Promise<void>;
  steer(text: string, images?: ImageContent[]): Promise<void>;
  followUp(text: string, images?: ImageContent[]): Promise<void>;
  abort(): Promise<void>;
  /** Emits its own `bash_execution_update` events, so nothing is forwarded here. */
  executeBash?(
    command: string,
    onChunk?: (chunk: string) => void,
    options?: { excludeFromContext?: boolean },
  ): Promise<unknown>;
  abortBash?(): void;
  dispose(): void;
}

export type AgentSessionFactory = (
  options: CreateSessionOptions,
) => Promise<AgentSessionLike>;

/**
 * Session backed by an in-process `AgentSession`.
 *
 * Events arrive as objects rather than JSON, so there is no framing layer, but
 * they are still validated: an event shape this build does not understand is
 * dropped with a warning instead of being forwarded to clients as an unusable
 * frame.
 */
export class InProcessSession extends BaseSession implements PiSession {
  private agent: AgentSessionLike | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly factory: AgentSessionFactory;
  private readonly createOptions: CreateSessionOptions;
  private disposed = false;

  private constructor(
    id: string,
    options: CreateSessionOptions,
    factory: AgentSessionFactory,
    branchSessionFile?: BranchSessionFile,
  ) {
    super({
      id,
      cwd: options.cwd,
      name: options.name,
      trusted: options.trustProject ?? false,
      branchSessionFile,
    });
    this.createOptions = options;
    this.factory = factory;
  }

  static async start(
    options: CreateSessionOptions,
    factory: AgentSessionFactory,
    branchSessionFile?: BranchSessionFile,
  ): Promise<InProcessSession> {
    const session = new InProcessSession(
      options.id ?? crypto.randomUUID(),
      options,
      factory,
      branchSessionFile,
    );
    await session.attach();
    return session;
  }

  private async attach(): Promise<void> {
    // A fresh agent has no memory of the calls the old one had in flight.
    this.resetToolTimings();
    const agent = await this.factory(this.createOptions);
    this.agent = agent;
    this.sessionFile = agent.sessionFile;
    this.setLeafId(agent.sessionManager.getLeafId());
    this.unsubscribe = agent.subscribe((raw) => this.onAgentEvent(raw));
    this.recordModel(this.describe(agent.model));
    this.readThinking();
    this.recordName(agent.sessionName);
    this.recordAutoCompaction(agent.autoCompactionEnabled);
    this.setStatus(agent.isStreaming ? "running" : "idle");
  }

  private onAgentEvent(raw: unknown): void {
    const parsed = AgentEventSchema.safeParse(raw);
    if (!parsed.success) {
      const type = (raw as { type?: unknown })?.type;
      console.warn(`[pi-host] dropping unrecognised event ${String(type)} on session ${this.id}`);
      return;
    }
    const event: AgentEvent = parsed.data;
    this.observeAgentEvent(event);
    // pi can move the model itself (cycling, a fallback after an auth error),
    // so the summary is refreshed from the agent rather than only on our own
    // set_model.
    if (event.type === "agent_start" || event.type === "agent_settled") {
      this.recordModel(this.describe(this.agent?.model));
      this.readThinking();
    }
    if (event.type === "message_end" || event.type === "agent_settled") {
      this.setLeafId(this.agent?.sessionManager.getLeafId() ?? this.leafId);
    }
    this.publish({ type: "agent_event", event });
  }

  async prompt(text: string, options: PromptOptions = {}): Promise<PromptResult> {
    const agent = this.requireAgent();
    if (agent.isStreaming && !options.streamingBehavior) {
      // Same rejection pi's RPC mode gives, produced before the call so the
      // caller sees one consistent error regardless of host.
      return {
        accepted: false,
        error:
          "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
      };
    }
    // `AgentSession.prompt()` resolves when the whole run finishes, which can
    // be minutes. A client is waiting on delivery, not completion, so this
    // resolves at preflight and lets the run continue in the background.
    // Failures after acceptance arrive as events, exactly as in RPC mode.
    return new Promise<PromptResult>((resolve) => {
      let done = false;
      const finish = (result: PromptResult) => {
        if (done) return;
        done = true;
        resolve(result);
      };
      agent
        .prompt(text, {
          images: options.images,
          // Passing a behaviour while idle would be rejected upstream.
          streamingBehavior: agent.isStreaming ? options.streamingBehavior : undefined,
          preflightResult: (success) => {
            if (success) finish({ accepted: true });
          },
        })
        .then(() => finish({ accepted: true }))
        .catch((error: unknown) => finish({ accepted: false, error: messageOf(error) }));
    });
  }

  async steer(text: string, images?: ImageContent[]): Promise<PromptResult> {
    return this.guard(() => this.requireAgent().steer(text, images));
  }

  async followUp(text: string, images?: ImageContent[]): Promise<PromptResult> {
    return this.guard(() => this.requireAgent().followUp(text, images));
  }

  async getEntries(since?: string): Promise<EntriesPage> {
    const manager = this.requireAgent().sessionManager;
    const leafId = manager.getLeafId();
    this.setLeafId(leafId);
    const entries = manager.getEntries();
    this.observeEntries(entries);
    return sliceEntries(entries, leafId, { since });
  }

  async listModels(options: { all?: boolean } = {}): Promise<ModelListing> {
    const agent = this.requireAgent();
    const scoped = agent.scopedModels ?? [];
    if (!options.all && scoped.length > 0) {
      return { models: scoped.map((entry) => this.describe(entry.model)!), all: false };
    }
    const keys = new Set(scoped.map((entry) => modelKey(entry.model.provider, entry.model.id)));
    const available = (await agent.modelRuntime?.getAvailable()) ?? [];
    return {
      models: available.map((model) => ({
        provider: model.provider,
        modelId: model.id,
        name: model.name,
        scoped: keys.has(modelKey(model.provider, model.id)),
      })),
      all: true,
    };
  }

  /**
   * Mirrors what pi's own RPC mode assembles: extensions, then templates,
   * then skills. Built-in TUI commands are deliberately absent; they would
   * not execute if sent as a prompt.
   */
  async listCommands(): Promise<CommandOption[]> {
    const agent = this.requireAgent();
    const extensions = agent.extensionRunner?.getRegisteredCommands() ?? [];
    const templates = agent.promptTemplates ?? [];
    const skills = agent.resourceLoader?.getSkills().skills ?? [];
    return [
      ...extensions.map((command) => toCommandOption(command, "extension")),
      ...templates.map((template) => toCommandOption(template, "prompt")),
      ...skills.map((skill) => toCommandOption(skill, "skill", "skill:")),
    ].filter((command) => command.name.length > 0);
  }

  async getStats(): Promise<SessionStats> {
    const agent = this.requireAgent();
    if (!agent.getSessionStats) throw new Error("this host cannot report session stats");
    return SessionStatsSchema.parse(agent.getSessionStats() ?? {});
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    const agent = this.requireAgent();
    if (!agent.setModel) throw new Error("this host cannot switch models");
    const model = agent.modelRuntime?.getModel(provider, modelId);
    if (!model) throw new Error(`unknown model ${modelKey(provider, modelId)}`);
    await agent.setModel(model);
    this.recordModel(this.describe(agent.model ?? model));
    // pi clamps the level to what the new model supports.
    this.readThinking();
  }

  async setThinkingLevel(level: string): Promise<void> {
    const agent = this.requireAgent();
    if (!agent.setThinkingLevel) throw new Error("this host cannot set a thinking level");
    agent.setThinkingLevel(level);
    this.readThinking();
  }

  async setName(name: string): Promise<void> {
    const agent = this.requireAgent();
    if (!agent.setSessionName) throw new Error("this host cannot name a session");
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Session name cannot be empty");
    agent.setSessionName(trimmed);
    this.recordName(trimmed);
  }

  async compact(customInstructions?: string): Promise<void> {
    const agent = this.requireAgent();
    if (!agent.compact) throw new Error("this host cannot compact");
    this.noteActivity();
    // Runs as long as a turn; progress and failure arrive as compaction events.
    void agent.compact(customInstructions).catch(() => {});
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    const agent = this.requireAgent();
    if (!agent.setAutoCompactionEnabled) throw new Error("this host cannot change auto-compaction");
    agent.setAutoCompactionEnabled(enabled);
    this.recordAutoCompaction(enabled);
  }

  private readThinking(): void {
    const agent = this.agent;
    this.recordThinking(agent?.thinkingLevel, agent?.getAvailableThinkingLevels?.() ?? []);
  }

  private describe(model: AgentModelLike | undefined): ModelOption | undefined {
    if (!model) return undefined;
    const wanted = modelKey(model.provider, model.id);
    const scoped = (this.agent?.scopedModels ?? []).some(
      (entry) => modelKey(entry.model.provider, entry.model.id) === wanted,
    );
    return { provider: model.provider, modelId: model.id, name: model.name, scoped };
  }

  async interrupt(): Promise<void> {
    await this.requireAgent().abort();
    this.setStatus("idle");
  }

  async runBash(command: string, options: { excludeFromContext?: boolean } = {}): Promise<BashResult> {
    const agent = this.requireAgent();
    if (!agent.executeBash) throw new Error("this host cannot run shell commands");
    return this.withBash(command, options.excludeFromContext ?? false, async () =>
      BashResultSchema.parse(
        (await agent.executeBash!(command, undefined, {
          excludeFromContext: options.excludeFromContext,
        })) ?? {},
      ),
    );
  }

  async abortBash(): Promise<void> {
    this.agent?.abortBash?.();
  }

  /**
   * No extension UI context is installed on the in-process agent, so nothing
   * can be waiting on an answer here.
   */
  answerDialog(): boolean {
    return false;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    try {
      this.agent?.dispose();
    } finally {
      this.agent = null;
      this.setStatus("disposed");
      this.clearListeners();
    }
  }

  /**
   * Rebuilds the underlying agent from the persisted session file.
   *
   * In-process there is no child to die, but an unrecoverable error inside the
   * agent leaves the session unusable in the same way, and the fix is the
   * same: reload from what pi persisted.
   */
  async restart(reason: string): Promise<void> {
    this.setStatus("crashed");
    await this.relaunch(reason);
  }

  /** Same contract as the subprocess host: same session id, new trust. */
  async setProjectTrust(trustProject: boolean): Promise<void> {
    if (this.disposed || this.trusted === trustProject) return;
    this.createOptions.trustProject = trustProject;
    this.setTrusted(trustProject);
    this.setStatus("starting");
    await this.relaunch(trustProject ? "directory trusted" : "trust revoked");
  }

  /** A rebuilt agent reads its resources again, as a fresh child would. */
  async reload(): Promise<void> {
    this.requireAgent();
    this.assertReloadable();
    this.setStatus("starting");
    await this.relaunch("reloaded");
  }

  async exportHtml(outputPath?: string): Promise<string> {
    const agent = this.requireAgent();
    if (!agent.exportToHtml) throw new Error("this host cannot export a session");
    // pi resolves a relative path against the daemon's cwd here, not the
    // session's, so it is anchored before pi sees it.
    const target = resolve(this.cwd, outputPath ?? defaultExportName(agent.sessionFile, this.id));
    return resolve(this.cwd, await agent.exportToHtml(target));
  }

  async clearQueue(): Promise<QueuedMessages> {
    const agent = this.requireAgent();
    if (!agent.clearQueue) throw new Error("this host cannot take back queued messages");
    return agent.clearQueue();
  }

  private async relaunch(reason: string): Promise<void> {
    this.unsubscribe?.();
    try {
      this.agent?.dispose();
    } catch {
      /* the agent is already broken */
    }
    this.agent = null;
    this.resetPresentation();
    await this.attach();
    this.publish({ type: "session_recovered", leafId: this.leafId, reason });
  }

  private requireAgent(): AgentSessionLike {
    if (!this.agent) throw new Error(`session ${this.id} is not running`);
    return this.agent;
  }

  private async guard(action: () => Promise<void>): Promise<PromptResult> {
    try {
      await action();
      return { accepted: true };
    } catch (error) {
      return { accepted: false, error: messageOf(error) };
    }
  }
}

function toCommandOption(
  command: CommandSourceLike,
  source: CommandOption["source"],
  prefix = "",
): CommandOption {
  return {
    name: prefix + (command.invocationName ?? command.name ?? ""),
    description: command.description,
    source,
    scope: command.sourceInfo?.scope,
    path: command.sourceInfo?.path,
  };
}

/** pi's own default name, placed in the session cwd as the subprocess host does. */
function defaultExportName(sessionFile: string | undefined, id: string): string {
  const stem = sessionFile ? basename(sessionFile, extname(sessionFile)) : id;
  return `pi-session-${stem}.html`;
}

function modelKey(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}
