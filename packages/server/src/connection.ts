import type {
  BufferedEvent,
  EntriesWindow,
  HostEvent,
  PiSession,
  SessionIndex,
  SessionRegistry,
} from "@pios/pi-host";
import { readTranscript, sliceEntries } from "@pios/pi-host";
import {
  ClientFrameSchema,
  WIRE_VERSION,
  type ClientFrame,
  type HostInfo,
  type ServerFrame,
} from "@pios/protocol";
import type { InboxChange } from "./inbox.ts";
import type { MetadataStore } from "./metadata.ts";
import { PanelRequestError, type Panels } from "./panels.ts";
import { WorkspaceError, type PicodeDeps, type SessionService } from "./session-service.ts";
import type { Triggers } from "./triggers.ts";
import { AgentRequestError, type Agents } from "./agents.ts";
import type { AuthStore, DeviceRecord } from "./auth.ts";
import type { CommandLedger } from "./dedupe.ts";
import type { ImageStore } from "./image-store.ts";
import { SERVER_VERSION } from "./config.ts";
import { listSessions, liveSummary, summaryFor } from "./sessions.ts";
import type { Terminal, TerminalHost, TerminalListener } from "./terminals.ts";
import type { TrustStore } from "./trust.ts";

type FrameOf<T extends ClientFrame["type"]> = Extract<ClientFrame, { type: T }>;

/** Well under what the relay hop accepts in one message. */
const ENTRIES_FRAME_BYTES = 4 * 1024 * 1024;
/** Replay is cut into frames this size, so it interleaves with everything else. */
const TERMINAL_REPLAY_CHARS = 64 * 1024;
/** Unsent bytes past which a shell stops being read for this socket. */
const TERMINAL_BACKLOG_BYTES = 1024 * 1024;

/**
 * What a connection needs of its transport. A `ws` WebSocket is one; the
 * local socket's line framing is another.
 */
export interface FrameSocket {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close" | "error", listener: () => void): unknown;
}

export interface ConnectionDeps {
  auth: AuthStore;
  registry: SessionRegistry;
  sessions: SessionService;
  ledger: CommandLedger;
  piVersion: string;
  helloTimeoutMs: number;
  /** The session store on disk, which is where the session list comes from. */
  index: SessionIndex;
  /** Project trust, applied whenever a session's process is (re)started. */
  trust: TrustStore;
  /** Tells every authenticated socket the session list changed. */
  announceSessions?: () => void;
  /** Swaps inline images for names the client fetches when it needs them. */
  images?: ImageStore;
  /** Interactive shells. Absent means this daemon offers none. */
  terminals?: TerminalHost;
  picode?: PicodeDeps;
  triggers?: Triggers;
  agents?: Agents;
  panels?: Panels;
  /**
   * Set on the local socket: `hello` needs no token, because the socket's
   * file mode already decided who may connect.
   */
  local?: { device: DeviceRecord; httpToken: string };
  /** Named in `welcome` so a host list can show which machine this is. */
  host?: Omit<HostInfo, "local">;
  /** The daemon's own HTTP origin, for `http_request` frames. */
  httpBase?: () => string;
}

/**
 * One client socket, multiplexing every session it subscribes to.
 *
 * A socket is anonymous until `hello` succeeds, and is closed if it does not
 * arrive in time. Nothing is sent to an unauthenticated socket beyond the
 * close frame, so an unauthorised client cannot even enumerate sessions.
 */
export class Connection {
  private readonly socket: FrameSocket;
  private readonly deps: ConnectionDeps;
  private device: DeviceRecord | null = null;
  private readonly subscriptions = new Map<string, () => void>();
  /** Subscribed while cold: attached for real as soon as a process exists. */
  private readonly pendingSubscriptions = new Set<string>();
  private helloTimer: NodeJS.Timeout | null = null;
  private activity: { sessionIds: Set<string>; foreground: boolean; at: number } | null = null;
  /** Shells streaming to this socket, with what detaches each. */
  private readonly terminals = new Map<string, { terminal: Terminal; listener: TerminalListener }>();

  /** Bearer for `http_request`: this device's own token, or the local one. */
  private httpToken: string | null = null;
  private inboxOff: (() => void) | null = null;

  constructor(socket: FrameSocket, deps: ConnectionDeps) {
    this.socket = socket;
    this.deps = deps;

    this.helloTimer = setTimeout(() => {
      if (!this.device) this.close(4401, "unauthorized");
    }, deps.helloTimeoutMs);

    socket.on("message", (data) => void this.onMessage(data));
    socket.on("close", () => this.cleanup());
    socket.on("error", () => this.cleanup());
  }

  private async onMessage(data: unknown): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(String(data));
    } catch {
      return this.send({ v: WIRE_VERSION, type: "error", code: "bad_request", message: "invalid JSON" });
    }

    const parsed = ClientFrameSchema.safeParse(json);
    if (!parsed.success) {
      const version = (json as { v?: unknown })?.v;
      const message =
        version !== WIRE_VERSION
          ? `unsupported wire version ${String(version)}, expected ${WIRE_VERSION}`
          : parsed.error.issues.map((i) => i.message).join("; ");
      return this.send({ v: WIRE_VERSION, type: "error", code: "bad_request", message });
    }

    const frame = parsed.data;
    if (frame.type === "hello") return this.onHello(frame);
    if (!this.device) return this.close(4401, "unauthorized");

    try {
      await this.dispatch(frame);
    } catch (error) {
      console.error("[pios] frame failed", error);
      this.fail(frame.commandId, "internal", String(error));
    }
  }

  private onHello(frame: FrameOf<"hello">): void {
    const local = this.deps.local;
    const device = local ? local.device : this.deps.auth.verify(frame.deviceToken);
    if (!device) return this.close(4401, "unauthorized");
    this.httpToken = local ? local.httpToken : frame.deviceToken;

    this.device = device;
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = null;

    this.send({
      v: WIRE_VERSION,
      type: "welcome",
      commandId: frame.commandId,
      serverVersion: SERVER_VERSION,
      piVersion: this.deps.piVersion,
      // The list itself is a disk read, so it is asked for rather than paid
      // for on every handshake; this is only what is running right now.
      sessions: this.deps.registry.list().map((info) => liveSummary(info)),
      ...(this.deps.host ? { host: { ...this.deps.host, local: Boolean(this.deps.local) } } : {}),
    });
    this.sendTerminals();
  }

  private async dispatch(frame: Exclude<ClientFrame, { type: "hello" }>): Promise<void> {
    switch (frame.type) {
      case "list_sessions":
        return this.listSessions(frame);
      case "set_session_trust":
        return this.setSessionTrust(frame);
      case "list_models":
        return this.listModels(frame);
      case "list_commands":
        return this.listCommands(frame);
      case "get_stats":
        return this.getStats(frame);
      case "set_model":
        return this.setModel(frame);
      case "set_thinking_level":
        return this.setThinkingLevel(frame);
      case "set_session_name":
        return this.setSessionName(frame);
      case "compact":
        return this.compact(frame);
      case "set_auto_compaction":
        return this.setAutoCompaction(frame);
      case "reload_session":
        return this.reloadSession(frame);
      case "export_session":
        return this.exportSession(frame);
      case "subscribe":
        return this.subscribe(frame);
      case "unsubscribe":
        this.unsubscribe(frame.sessionId);
        return this.ack(frame.commandId);
      case "get_entries":
        return this.getEntries(frame);
      case "prompt":
        return this.prompt(frame);
      case "interrupt":
        return this.interrupt(frame);
      case "clear_queue":
        return this.clearQueue(frame);
      case "run_bash":
        return this.runBash(frame);
      case "abort_bash":
        return this.abortBash(frame);
      case "rewind":
        return this.rewind(frame);
      case "extension_ui_response":
        return this.answerDialog(frame);
      case "activity":
        return this.recordActivity(frame);
      case "terminal_open":
        return this.openTerminal(frame);
      case "terminal_input":
        return this.terminalFor(frame)?.write(frame.data);
      case "terminal_resize":
        return this.terminalFor(frame)?.resize(frame.cols, frame.rows);
      case "terminal_detach":
        this.detachTerminal(frame.terminalId);
        return this.ack(frame.commandId);
      case "terminal_close":
        if (frame.ifIdle) await this.deps.terminals?.closeIfIdle(frame.terminalId);
        else this.deps.terminals?.close(frame.terminalId);
        return this.ack(frame.commandId);
      case "inbox_subscribe":
        return this.subscribeInbox(frame);
      case "session_create":
        return this.createSession(frame);
      case "trigger":
        return this.trigger(frame);
      case "agent":
        return this.agent(frame);
      case "panel":
        return this.showInPanel(frame);
      case "session_open":
        return this.openSession(frame);
      case "session_close":
        this.unsubscribe(frame.sessionId);
        return this.ack(frame.commandId);
      case "session_resolve":
        return this.resolveSession(frame, false);
      case "session_archive":
        return this.resolveSession(frame, true);
      case "session_mark_unread":
        return this.markSession(frame, (meta, id) => meta.setUnread(id, true));
      case "panel_set_layout":
        return this.markSession(frame, (meta, id) => meta.setPanelLayout(id, frame.layout));
      case "http_request":
        return this.httpRequest(frame);
    }
  }

  private picode(commandId: string): PicodeDeps | undefined {
    if (!this.deps.picode) this.fail(commandId, "bad_request", "this daemon has no picode inbox");
    return this.deps.picode;
  }

  /** A snapshot, then every change, for as long as this socket lives. */
  private async subscribeInbox(frame: FrameOf<"inbox_subscribe">): Promise<void> {
    const picode = this.picode(frame.commandId);
    if (!picode) return;
    this.inboxOff?.();
    // Subscribed before the snapshot is read, so nothing between the two is lost;
    // a change that lands in both is an idempotent upsert.
    const includeArchived = frame.includeArchived;
    // Rows this client has been told are gone, so an archived row that keeps
    // changing is announced as removed once rather than on every change.
    const hidden = new Set<string>();
    this.inboxOff = picode.inbox.subscribe((change: InboxChange) => {
      if (change.type === "remove" || (change.row.archived && !includeArchived)) {
        const id = change.type === "remove" ? change.id : change.row.id;
        if (hidden.has(id)) return;
        hidden.add(id);
        this.send({ v: WIRE_VERSION, type: "inbox_remove", sessionId: id });
      } else {
        hidden.delete(change.row.id);
        this.send({ v: WIRE_VERSION, type: "inbox_upsert", row: change.row });
      }
    });
    const rows = await picode.inbox.rows(includeArchived);
    this.send({ v: WIRE_VERSION, type: "inbox_snapshot", commandId: frame.commandId, rows });
  }

  /**
   * Spawns pi with the mode's flags in the folder, or a worktree of it, and
   * sends the first prompt. The id is the client's, so a create replayed
   * from an outbox answers with the session it already made.
   */
  private async createSession(frame: FrameOf<"session_create">): Promise<void> {
    const picode = this.picode(frame.commandId);
    if (!picode) return;
    const existing = picode.metadata.get(frame.sessionId);
    if (existing || this.deps.registry.get(frame.sessionId)) {
      return this.send({
        v: WIRE_VERSION,
        type: "session_created",
        commandId: frame.commandId,
        sessionId: frame.sessionId,
        cwd: existing?.cwd ?? this.deps.registry.get(frame.sessionId)!.info.cwd,
      });
    }
    let session: PiSession;
    try {
      session = await this.deps.sessions.start(picode, {
        id: frame.sessionId,
        origin: "alex",
        cwd: frame.cwd,
        branch: frame.branch,
        worktree: frame.worktree,
        mode: frame.mode,
        title: frame.title,
      });
    } catch (error) {
      return this.failStart(frame.commandId, error);
    }
    this.send({
      v: WIRE_VERSION,
      type: "session_created",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      cwd: session.info.cwd,
    });
    if ((frame.prompt.trim() || frame.images?.length) && this.deps.ledger.claim(`${frame.commandId}:prompt`)) {
      try {
        await this.deps.sessions.prompt(session, frame.prompt, { images: frame.images });
      } catch (error) {
        return this.fail(frame.commandId, "agent_busy", errorMessage(error));
      }
    }
    await picode.inbox.refresh(frame.sessionId);
  }

  private failStart(commandId: string, error: unknown): void {
    this.fail(commandId, isRequestError(error) ? "bad_request" : "internal", errorMessage(error));
  }

  private async agent(frame: FrameOf<"agent">): Promise<void> {
    const agents = this.deps.agents;
    if (!agents) return this.fail(frame.commandId, "bad_request", "this daemon has no picode inbox");
    try {
      const report = await agents.handle(frame);
      this.send({ v: WIRE_VERSION, type: "agent_report", commandId: frame.commandId, ...report });
    } catch (error) {
      this.failStart(frame.commandId, error);
    }
  }

  private async showInPanel(frame: FrameOf<"panel">): Promise<void> {
    const panels = this.deps.panels;
    if (!panels) return this.fail(frame.commandId, "bad_request", "this daemon has no picode inbox");
    try {
      const tabId = await panels.handle(frame, Boolean(this.deps.local));
      this.send({ v: WIRE_VERSION, type: "panel_tab", commandId: frame.commandId, tabId });
    } catch (error) {
      this.failStart(frame.commandId, error);
    }
  }

  /** Sent only to a client that has the session open. */
  sendPanelLayout(sessionId: string): void {
    const open = this.subscriptions.has(sessionId) || this.pendingSubscriptions.has(sessionId);
    if (!open || !this.deps.panels) return;
    this.send({ v: WIRE_VERSION, type: "panel_layout", sessionId, layout: this.deps.panels.layout(sessionId) });
  }

  private async trigger(frame: FrameOf<"trigger">): Promise<void> {
    const triggers = this.deps.triggers;
    if (!triggers) return this.fail(frame.commandId, "bad_request", "this daemon has no picode inbox");
    try {
      const outcome = await triggers.fire(frame);
      this.send({ v: WIRE_VERSION, type: "triggered", commandId: frame.commandId, ...outcome });
    } catch (error) {
      this.failStart(frame.commandId, error);
    }
  }

  /** `subscribe`, plus: the session counts as read, and its panel comes back. */
  private async openSession(frame: FrameOf<"session_open">): Promise<void> {
    const picode = this.picode(frame.commandId);
    if (!picode) return;
    const cwd =
      this.deps.registry.get(frame.sessionId)?.info.cwd ??
      (await this.deps.index.find(frame.sessionId))?.cwd ??
      picode.metadata.get(frame.sessionId)?.cwd;
    if (!cwd) return this.fail(frame.commandId, "unknown_session", `no session ${frame.sessionId}`);
    picode.metadata.ensure(frame.sessionId, { origin: "tui", mode: "plain", cwd });
    picode.metadata.seen(frame.sessionId);
    this.send({
      v: WIRE_VERSION,
      type: "panel_layout",
      sessionId: frame.sessionId,
      layout: this.deps.panels!.layout(frame.sessionId),
    });
    await this.subscribe({
      v: WIRE_VERSION,
      type: "subscribe",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      sinceSeq: frame.sinceSeq,
    });
    await picode.inbox.refresh(frame.sessionId);
  }

  private async resolveSession(
    frame: FrameOf<"session_resolve"> | FrameOf<"session_archive">,
    archive: boolean,
  ): Promise<void> {
    await this.markSession(frame, (meta, id) => archive && meta.setArchived(id, true));
    const picode = this.deps.picode;
    if (!picode?.metadata.get(frame.sessionId)) return;
    await picode.inbox.resolve(frame.sessionId);
    if (archive) this.deps.terminals?.closeForSession(frame.sessionId);
    // Its agents were only listed under it.
    for (const child of picode.metadata.childrenOf(frame.sessionId)) {
      if (archive) {
        picode.metadata.setArchived(child.id, true);
        this.deps.terminals?.closeForSession(child.id);
      }
      await picode.inbox.resolve(child.id);
    }
  }

  /** A change to picode's own facts about a session, which TUI sessions get on demand. */
  private async markSession(
    frame: { commandId: string; sessionId: string },
    apply: (metadata: MetadataStore, id: string) => void,
  ): Promise<void> {
    const picode = this.picode(frame.commandId);
    if (!picode) return;
    const cwd =
      picode.metadata.get(frame.sessionId)?.cwd ??
      this.deps.registry.get(frame.sessionId)?.info.cwd ??
      (await this.deps.index.find(frame.sessionId))?.cwd;
    if (!cwd) return this.fail(frame.commandId, "unknown_session", `no session ${frame.sessionId}`);
    picode.metadata.ensure(frame.sessionId, { origin: "tui", mode: "plain", cwd });
    apply(picode.metadata, frame.sessionId);
    this.ack(frame.commandId);
    await picode.inbox.refresh(frame.sessionId);
  }

  /**
   * An HTTP route over the frame transport, answered by the same handler a
   * browser reaches, so git and files behave identically on every path.
   */
  private async httpRequest(frame: FrameOf<"http_request">): Promise<void> {
    const base = this.deps.httpBase?.();
    if (!base || !this.httpToken) return this.fail(frame.commandId, "bad_request", "no HTTP routes here");
    let response: Response;
    try {
      response = await fetch(`${base}${frame.request.path}`, {
        method: frame.request.method,
        headers: {
          authorization: `Bearer ${this.httpToken}`,
          ...(frame.request.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: frame.request.body,
      });
    } catch (error) {
      return this.fail(frame.commandId, "internal", errorMessage(error));
    }
    const contentType = response.headers.get("content-type") ?? undefined;
    const textual = !contentType || /json|text|javascript|xml|svg/.test(contentType);
    const bytes = Buffer.from(await response.arrayBuffer());
    this.send({
      v: WIRE_VERSION,
      type: "http_response",
      commandId: frame.commandId,
      status: response.status,
      contentType,
      body: textual ? bytes.toString("utf8") : bytes.toString("base64"),
      base64: !textual,
    });
  }

  /**
   * Attaches this socket to a shell, starting it if need be, and replays what
   * the client does not hold. Nothing here is deduped: opening is idempotent
   * by id, and only a shell that has exited is ever replaced.
   */
  private openTerminal(frame: FrameOf<"terminal_open">): void {
    const host = this.deps.terminals;
    if (!host) return this.fail(frame.commandId, "bad_request", "this daemon has no terminals");
    let terminal: Terminal;
    try {
      terminal = host.open(frame.terminalId, {
        cwd: frame.cwd,
        cols: frame.cols,
        rows: frame.rows,
        restart: frame.restart,
        program: frame.program,
        since: frame.since,
      });
    } catch (error) {
      return this.fail(frame.commandId, "bad_request", errorMessage(error));
    }
    this.detachTerminal(frame.terminalId);

    const terminalId = frame.terminalId;
    const listener: TerminalListener = {
      output: (data, offset) =>
        this.send({ v: WIRE_VERSION, type: "terminal_output", terminalId, offset, data }),
      exit: (info) => this.send({ v: WIRE_VERSION, type: "terminal_exit", terminalId, ...info }),
      congested: () => this.socket.bufferedAmount > TERMINAL_BACKLOG_BYTES,
    };
    const replay = terminal.attach(listener, frame.since);
    this.terminals.set(terminalId, { terminal, listener });

    this.send({
      v: WIRE_VERSION,
      type: "terminal_attached",
      commandId: frame.commandId,
      terminalId,
      instance: terminal.instance,
      offset: replay.offset,
      reset: replay.reset,
    });
    for (let at = 0; at < replay.data.length; at += TERMINAL_REPLAY_CHARS) {
      this.send({
        v: WIRE_VERSION,
        type: "terminal_output",
        terminalId,
        offset: replay.offset + at,
        data: replay.data.slice(at, at + TERMINAL_REPLAY_CHARS),
      });
    }
    const exit = terminal.exited;
    if (exit) {
      this.send({ v: WIRE_VERSION, type: "terminal_exit", terminalId, ...exit });
      return;
    }
    // The size may be the one it already had, which signals nothing.
    terminal.resize(frame.cols, frame.rows);
    if (replay.reset && replay.offset > 0) terminal.redraw();
  }

  /** The shell an input or resize is for, or an error when it has none. */
  private terminalFor(frame: { commandId: string; terminalId: string }): Terminal | undefined {
    const terminal = this.deps.terminals?.get(frame.terminalId);
    if (!terminal) this.fail(frame.commandId, "bad_request", `no terminal ${frame.terminalId}`);
    return terminal;
  }

  private detachTerminal(terminalId: string): void {
    const attached = this.terminals.get(terminalId);
    if (!attached) return;
    attached.terminal.detach(attached.listener);
    this.terminals.delete(terminalId);
  }

  private async listSessions(frame: FrameOf<"list_sessions">): Promise<void> {
    const trust = (cwd: string) => this.deps.trust.isTrusted(cwd);
    const page = await listSessions(this.deps.index, this.deps.registry, trust, {
      cwd: frame.cwd,
      query: frame.query,
      limit: frame.limit,
      offset: frame.offset,
    });
    this.send({
      v: WIRE_VERSION,
      type: "sessions",
      commandId: frame.commandId,
      sessions: page.sessions,
      offset: page.offset,
      total: page.total,
      hasMore: page.hasMore,
    });
  }

  private async setSessionTrust(frame: FrameOf<"set_session_trust">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    // Trust belongs to the directory: this session is what asked, but every
    // session in that project inherits the answer, now and on every wake.
    this.deps.trust.set(session.info.cwd, frame.trustProject);
    // Idempotent by nature: asking for the trust it already has is a no-op
    // in the registry, so a redelivered frame needs no ledger claim.
    await this.deps.registry.setProjectTrust(frame.sessionId, frame.trustProject);
    this.deps.announceSessions?.();
    this.sendSessionState(frame.commandId, session);
  }

  private async listModels(frame: FrameOf<"list_models">): Promise<void> {
    // `create` for a draft: the catalogue only exists behind an agent, and
    // the session is started under the id the draft composed against, so
    // the first prompt lands on it rather than on a second session.
    const session = await this.requireLive(frame.sessionId, frame.commandId, frame.create);
    if (!session) return;
    const listing = await session.listModels({ all: frame.all });
    this.send({
      v: WIRE_VERSION,
      type: "models",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      models: listing.models,
      all: listing.all,
    });
  }

  private async listCommands(frame: FrameOf<"list_commands">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    this.send({
      v: WIRE_VERSION,
      type: "commands",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      commands: await session.listCommands(),
    });
  }

  private async getStats(frame: FrameOf<"get_stats">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    this.send({
      v: WIRE_VERSION,
      type: "session_stats",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      stats: await session.getStats(),
    });
  }

  private async setModel(frame: FrameOf<"set_model">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    // Idempotent: setting the model it already has changes nothing, so a
    // redelivered frame needs no ledger claim.
    await session.setModel(frame.provider, frame.modelId);
    this.sendSessionState(frame.commandId, session);
  }

  private async setThinkingLevel(frame: FrameOf<"set_thinking_level">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    // Idempotent for the same reason as set_model: re-applying the level it
    // already has changes nothing.
    await session.setThinkingLevel(frame.level);
    this.sendSessionState(frame.commandId, session);
  }

  private async setSessionName(frame: FrameOf<"set_session_name">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    // Idempotent: the same name twice is one rename. Every device's list
    // shows it, so every device is nudged rather than only this one answered.
    try {
      await session.setName(frame.name);
    } catch (error) {
      return this.fail(frame.commandId, "bad_request", errorMessage(error));
    }
    this.deps.announceSessions?.();
    this.sendSessionState(frame.commandId, session);
  }

  private async compact(frame: FrameOf<"compact">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    // A second summary of the same history costs a model call for nothing.
    if (!this.deps.ledger.claim(frame.commandId)) return this.ack(frame.commandId, true);
    try {
      await session.compact(frame.customInstructions);
    } catch (error) {
      return this.fail(frame.commandId, "bad_request", errorMessage(error));
    }
    this.ack(frame.commandId);
  }

  private async setAutoCompaction(frame: FrameOf<"set_auto_compaction">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    try {
      await session.setAutoCompaction(frame.enabled);
    } catch (error) {
      return this.fail(frame.commandId, "bad_request", errorMessage(error));
    }
    this.sendSessionState(frame.commandId, session);
  }

  /**
   * A session with no process reads everything fresh when it wakes, so only a
   * running one is relaunched. Clients hear of it through `session_recovered`.
   */
  private async reloadSession(frame: FrameOf<"reload_session">): Promise<void> {
    const live = this.deps.registry.get(frame.sessionId);
    if (!live || live.info.status === "cold") return this.ack(frame.commandId);
    // A reload replayed after a reconnect would cut off whatever started since.
    if (!this.deps.ledger.claim(frame.commandId)) return this.ack(frame.commandId, true);
    try {
      await this.deps.registry.reload(frame.sessionId);
    } catch (error) {
      return this.fail(frame.commandId, "agent_busy", errorMessage(error));
    }
    this.ack(frame.commandId);
  }

  private async exportSession(frame: FrameOf<"export_session">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    let path: string;
    try {
      path = await session.exportHtml(frame.outputPath);
    } catch (error) {
      return this.fail(frame.commandId, "bad_request", errorMessage(error));
    }
    this.send({
      v: WIRE_VERSION,
      type: "exported",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      path,
    });
  }

  /**
   * Read from the file, so opening a conversation never starts a process. An
   * id with nothing behind it is a session that has not been written yet,
   * which is an empty transcript, not an error.
   */
  private async getEntries(frame: FrameOf<"get_entries">): Promise<void> {
    const page = await this.readEntries(frame.sessionId, frame);
    this.send({
      v: WIRE_VERSION,
      type: "entries",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      entries: page.entries,
      leafId: page.leafId,
      reset: page.reset,
      offset: page.offset,
      total: page.total,
    });
  }

  private async prompt(frame: FrameOf<"prompt">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId, frame.create);
    if (!session) return;
    if (!this.deps.ledger.claim(frame.commandId)) return this.ack(frame.commandId, true);
    try {
      await this.deps.sessions.prompt(session, frame.text, {
        images: frame.images,
        streamingBehavior: frame.streamingBehavior,
      });
    } catch (error) {
      return this.fail(frame.commandId, "agent_busy", errorMessage(error));
    }
    this.ack(frame.commandId);
  }

  private async interrupt(frame: FrameOf<"interrupt">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    await session.interrupt();
    this.ack(frame.commandId);
  }

  private async clearQueue(frame: FrameOf<"clear_queue">): Promise<void> {
    // Nothing can wait in a session without a process, so none is started.
    const session = this.deps.registry.get(frame.sessionId);
    try {
      const cleared = session?.pendingQueue ? await session.clearQueue() : { steering: [], followUp: [] };
      this.send({
        v: WIRE_VERSION,
        type: "queue_cleared",
        commandId: frame.commandId,
        sessionId: frame.sessionId,
        ...cleared,
      });
    } catch (error) {
      this.fail(frame.commandId, "internal", errorMessage(error));
    }
  }

  private async runBash(frame: FrameOf<"run_bash">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    // Running arbitrary shell twice is worse than not running it at all,
    // so a redelivered frame is acked rather than replayed.
    if (!this.deps.ledger.claim(frame.commandId)) return this.ack(frame.commandId, true);
    try {
      // The result reaches every subscriber as `bash_state`; this only
      // tells the caller the command was accepted.
      await session.runBash(frame.command, { excludeFromContext: frame.excludeFromContext });
    } catch (error) {
      return this.fail(frame.commandId, "agent_busy", errorMessage(error));
    }
    this.ack(frame.commandId);
  }

  private async abortBash(frame: FrameOf<"abort_bash">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    await session.abortBash();
    this.ack(frame.commandId);
  }

  private async rewind(frame: FrameOf<"rewind">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    // Not idempotent: a redelivered rewind would branch a second time and
    // throw away the turn the user just re-composed.
    if (!this.deps.ledger.claim(frame.commandId)) return this.ack(frame.commandId, true);
    let branch: Awaited<ReturnType<typeof session.branch>>;
    try {
      branch = await session.branch(frame.entryId);
    } catch (error) {
      return this.fail(frame.commandId, "bad_request", errorMessage(error));
    }
    // The branch is a session of its own: the conversation it was cut from
    // stays live and untouched, and both show up in the picker.
    const branched = await this.deps.registry.create({
      cwd: session.info.cwd,
      name: session.info.name,
      trustProject: session.info.trusted,
      resumeFrom: branch.sessionFile,
    });
    this.deps.announceSessions?.();
    this.send({
      v: WIRE_VERSION,
      type: "rewound",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      branchSessionId: branched.id,
      text: branch.text,
    });
  }

  private async answerDialog(frame: FrameOf<"extension_ui_response">): Promise<void> {
    const session = await this.requireLive(frame.sessionId, frame.commandId);
    if (!session) return;
    // A second device, or a retry after the deadline expired, arrives with
    // an id nobody is waiting on. Acked as a duplicate: the dialog is gone
    // either way, and failing it would only make clients retry.
    const delivered = session.answerDialog({
      type: "extension_ui_response",
      id: frame.requestId,
      value: frame.value,
      confirmed: frame.confirmed,
      cancelled: frame.cancelled,
    });
    this.ack(frame.commandId, !delivered);
  }

  private recordActivity(frame: FrameOf<"activity">): void {
    this.activity = {
      sessionIds: new Set(frame.sessionIds),
      foreground: frame.visible && frame.appState === "active",
      at: Date.now(),
    };
    this.ack(frame.commandId);
  }

  /**
   * Attaches to a session's live events.
   *
   * A cold session is subscribed to without waking it: there is nothing in
   * flight to miss, and seq only ever meant anything within one process, so
   * the client tails from zero once one exists.
   */
  private async subscribe(frame: FrameOf<"subscribe">): Promise<void> {
    // A client can open a session it never saw in a list page: a push, a
    // search, an old link. It is told what the session is either way.
    if (!this.deps.registry.get(frame.sessionId)) await this.deps.index.find(frame.sessionId);
    const summary = summaryFor(
      this.deps.index,
      this.deps.registry,
      (cwd) => this.deps.trust.isTrusted(cwd),
      frame.sessionId,
    );
    if (summary) {
      this.send({ v: WIRE_VERSION, type: "session_state", sessionId: frame.sessionId, summary });
    }

    const session = this.deps.registry.get(frame.sessionId);
    if (!session) {
      this.pendingSubscriptions.add(frame.sessionId);
      return this.send({
        v: WIRE_VERSION,
        type: "subscribed",
        commandId: frame.commandId,
        sessionId: frame.sessionId,
        seq: 0,
        gap: false,
      });
    }
    this.pendingSubscriptions.delete(frame.sessionId);
    this.unsubscribe(frame.sessionId);

    const { events, gap } = session.replay(frame.sinceSeq);
    const queue = session.pendingQueue;
    if (queue && !events.includes(queue)) this.forward(session, queue);
    for (const buffered of events) this.forward(session, buffered);

    // Live events start flowing only after the replay, so ordering by seq
    // holds across the handover.
    const off = session.subscribe((buffered) =>
      this.forward(session, buffered),
    );
    this.subscriptions.set(frame.sessionId, off);

    // Replay only covers what is still in the ring buffer, and a dialog can
    // outlive it. Clients key on request id, so a resend is harmless.
    for (const request of session.pendingDialogs) {
      this.send({ v: WIRE_VERSION, type: "extension_ui_request", sessionId: session.id, request });
    }
    this.send({
      v: WIRE_VERSION,
      type: "extension_ui_state",
      sessionId: session.id,
      presentation: session.presentation,
    });

    this.send({
      v: WIRE_VERSION,
      type: "subscribed",
      commandId: frame.commandId,
      sessionId: frame.sessionId,
      seq: events.at(-1)?.seq ?? frame.sinceSeq ?? 0,
      gap,
    });
  }

  private forward(session: PiSession, buffered: BufferedEvent): void {
    const event = this.deps.images?.externalize(buffered.event) ?? buffered.event;
    this.send(forwardFrame(session, buffered.seq, event, buffered.at));
  }

  private unsubscribe(sessionId: string): void {
    this.pendingSubscriptions.delete(sessionId);
    this.subscriptions.get(sessionId)?.();
    this.subscriptions.delete(sessionId);
  }

  /**
   * Attaches a subscription made while the session had no process.
   *
   * Called for every new process, whichever socket started it: a session
   * woken from another device is just as live here. The process announced
   * its startup before anyone could attach, so the summary goes out now.
   */
  attachPending(session: PiSession): void {
    if (!this.pendingSubscriptions.delete(session.id)) return;
    this.subscriptions.set(
      session.id,
      session.subscribe((buffered) => this.forward(session, buffered)),
    );
    this.send({
      v: WIRE_VERSION,
      type: "session_state",
      sessionId: session.id,
      summary: liveSummary(session.info),
    });
  }

  /**
   * The session's process, started if it does not have one.
   *
   * Everything but reading needs pi, and a session is only ever cold because
   * nobody has needed it lately, so waking it is the answer rather than an
   * error. `create` starts one that does not exist at all, under the id the
   * client composed against.
   */
  private async requireLive(
    sessionId: string,
    commandId: string,
    create?: { cwd: string; name?: string; trustProject?: boolean; model?: string },
  ): Promise<PiSession | undefined> {
    try {
      const session = await this.deps.sessions.wake(sessionId, create);
      if (!session) this.fail(commandId, "unknown_session", `no session ${sessionId}`);
      return session;
    } catch (error) {
      this.fail(commandId, "internal", errorMessage(error));
      return undefined;
    }
  }

  /**
   * A page of transcript, read from the session file.
   *
   * pi persists an entry before it announces it, so the file is the durable
   * truth whether or not a process exists. A session with no file yet is the
   * one case the live agent has to answer for.
   */
  private async readEntries(
    sessionId: string,
    query: { since?: string; limit?: number; before?: number },
  ): Promise<EntriesWindow> {
    const live = this.deps.registry.get(sessionId);
    const file = live?.info.sessionFile ?? (await this.deps.index.find(sessionId))?.path;
    const transcript = file ? readTranscript(file) : null;
    if (transcript) {
      // Before slicing, so the frame budget counts what is actually sent.
      const entries = this.deps.images?.externalize(transcript.entries) ?? transcript.entries;
      return sliceEntries(entries, transcript.leafId, {
        ...query,
        maxBytes: ENTRIES_FRAME_BYTES,
      });
    }

    // No file yet: either the agent has written nothing, or it is not pi's
    // format at all, which is what a stubbed host in the sandbox looks like.
    if (!live) return { entries: [], leafId: null, reset: false, offset: 0, total: 0 };
    const page = await live.getEntries(query.since);
    const entries = this.deps.images?.externalize(page.entries) ?? page.entries;
    return { ...page, entries, offset: 0, total: entries.length };
  }

  /** Device on this socket, once it has authenticated. */
  get deviceId(): string | null {
    return this.device?.id ?? null;
  }

  /**
   * Whether this client is looking at a session right now.
   *
   * A subscription alone is not attention: a backgrounded PWA keeps its
   * socket for a while. Reports are periodic, so a stale one is ignored and
   * the device gets pushed to instead of silently missing the turn.
   */
  watching(sessionId: string, ttlMs: number, now = Date.now()): boolean {
    const activity = this.activity;
    if (!activity || !activity.foreground) return false;
    if (now - activity.at > ttlMs) return false;
    return activity.sessionIds.has(sessionId);
  }

  /**
   * Nudges the client that the session store changed.
   *
   * A nudge, not a payload: the client is the only one that knows which page,
   * filter, and search it is looking at. Ignored before `hello`.
   */
  sendSessions(): void {
    if (!this.device) return;
    this.send({ v: WIRE_VERSION, type: "sessions_changed" });
  }

  /** The shells still running. Ignored before `hello`. */
  sendTerminals(): void {
    const host = this.deps.terminals;
    if (!this.device || !host) return;
    this.send({
      v: WIRE_VERSION,
      type: "terminals",
      terminals: host.live().map((t) => ({ terminalId: t.id, cwd: t.cwd, startedAt: t.startedAt })),
    });
  }

  private sendSessionState(commandId: string, session: PiSession): void {
    this.send({
      v: WIRE_VERSION,
      type: "session_state",
      commandId,
      sessionId: session.id,
      summary:
        summaryFor(
          this.deps.index,
          this.deps.registry,
          (cwd) => this.deps.trust.isTrusted(cwd),
          session.id,
        ) ?? liveSummary(session.info),
    });
  }

  private ack(commandId: string, duplicate = false): void {
    this.send({ v: WIRE_VERSION, type: "ack", commandId, duplicate });
  }

  private fail(
    commandId: string,
    code: Extract<ServerFrame, { type: "error" }>["code"],
    message: string,
  ): void {
    this.send({ v: WIRE_VERSION, type: "error", commandId, code, message });
  }

  private send(frame: ServerFrame): void {
    if (this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(JSON.stringify(frame));
  }

  private close(code: number, reason: string): void {
    this.cleanup();
    this.socket.close(code, reason);
  }

  private cleanup(): void {
    this.inboxOff?.();
    this.inboxOff = null;
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = null;
    for (const off of this.subscriptions.values()) off();
    this.subscriptions.clear();
    for (const terminalId of [...this.terminals.keys()]) this.detachTerminal(terminalId);
  }
}

function forwardFrame(
  session: PiSession,
  seq: number,
  event: HostEvent,
  at: number,
): ServerFrame {
  const sessionId = session.id;
  switch (event.type) {
    case "agent_event":
      return { v: WIRE_VERSION, type: "agent_event", sessionId, seq, at, event: event.event };
    case "bash_state":
      return {
        v: WIRE_VERSION,
        type: "bash_state",
        sessionId,
        command: event.command,
        excludeFromContext: event.excludeFromContext,
        running: event.running,
        result: event.result,
      };
    case "extension_ui_request":
      return { v: WIRE_VERSION, type: "extension_ui_request", sessionId, request: event.request };
    case "extension_ui_closed":
      return { v: WIRE_VERSION, type: "extension_ui_closed", sessionId, requestId: event.id };
    case "session_recovered":
      return {
        v: WIRE_VERSION,
        type: "session_recovered",
        sessionId,
        leafId: event.leafId,
        reason: event.reason,
      };
    case "status":
      // Sent as a whole summary rather than a bare status so the client never
      // has to merge two sources to know what a session is doing.
      return {
        v: WIRE_VERSION,
        type: "session_state",
        sessionId,
        summary: liveSummary(session.info),
      };
  }
}

/** The caller asked for something that cannot be, so trying again won't help. */
function isRequestError(error: unknown): boolean {
  return [WorkspaceError, AgentRequestError, PanelRequestError].some((kind) => error instanceof kind);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
