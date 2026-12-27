import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { WebSocketServer } from "ws";
import {
  joinTranscript,
  readTranscript,
  SessionIndex,
  SessionRegistry,
  type FileTranscript,
  type PiSession,
  type SessionHost,
} from "@pios/pi-host";
import { encodeAnswers, questionsOf, sessionQuestionMessage, type ExtensionUiRequest, type SessionEntry } from "@pios/protocol";
import { AuthStore } from "./auth.ts";
import { CommandLedger } from "./dedupe.ts";
import { Connection } from "./connection.ts";
import { handleRequest } from "./http-routes.ts";
import { ImageStore } from "./image-store.ts";
import { advertisedEndpoint, type Endpoint } from "./endpoints.ts";
import { MAX_WS_MESSAGE_BYTES } from "@pios/relay/codec";
import { RelayConnector } from "./relay-connector.ts";
import { RelayKey } from "./relay-key.ts";
import { createSessionHost } from "./session-host.ts";
import { pushFor, SettleNotifier, type Notification } from "./notifier.ts";
import { ExternalTurnNotifier } from "./external-turns.ts";
import { PushStore } from "./push.ts";
import { SessionStoreWatcher } from "./store-watcher.ts";
import { TerminalHost, type TerminalHostOptions } from "./terminals.ts";
import { TrustStore } from "./trust.ts";
import { modeArgs, SessionModes, type LaunchMode } from "./session-modes.ts";
import { knownFolders, listForPilot, pilotArgs, PilotHost, questionText, resolveFolder, type SessionListing } from "./pilot.ts";
import { chatLines, handover, historyPage, type HistoryQuery } from "./pilot-history.ts";
import { matchAnswers } from "./pilot-answers.ts";
import { UnreadSessions } from "./unread.ts";
import { JobHost, resultMessage, type JobRecord } from "./jobs.ts";
import { SubSessionHost, SubSessionLimitError, type SubSessionRecord } from "./sub-sessions.ts";
import { TodoStore } from "./todos.ts";
import { DaemonSettingsStore } from "./daemon-settings.ts";
import { ClaudeUsage } from "./usage.ts";
import {
  authStorePath,
  defaultConfig,
  pushStorePath,
  relayKeyPath,
  type ServerConfig,
} from "./config.ts";

const REVOCATION_CHECK_MS = 1_000;
const STATE_DELAY_MS = 100;
/** What the pilot chat is called wherever a session's name shows, notifications included. */
const PILOT_NAME = "pilot";

export interface PiosServerOptions extends Partial<ServerConfig> {
  /** Overridable so tests can run without spawning real pi. */
  sessionHost?: SessionHost;
  /** pi's version, reported in `welcome` so a client can spot a mismatch. */
  piVersion?: string;
  /** Overridable so tests do not touch the real session directory. */
  index?: SessionIndex;
  /** Overridable so tests and the sandbox get a predictable shell. */
  terminals?: TerminalHostOptions;
}

export class PiosServer {
  readonly config: ServerConfig;
  readonly auth: AuthStore;
  readonly registry: SessionRegistry;
  readonly push: PushStore;
  readonly images: ImageStore;
  readonly usage: ClaudeUsage;
  readonly terminals: TerminalHost;

  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly ledger = new CommandLedger();
  private readonly connections = new Set<Connection>();
  private readonly index: SessionIndex;
  private readonly trust: TrustStore;
  private readonly modes: SessionModes;
  readonly jobs: JobHost;
  readonly subSessions: SubSessionHost;
  /** Null without the harness, which is where pilot's tools live. */
  readonly pilot: PilotHost | null;
  /** Kept for pilot, so there is none without it. */
  readonly todos: TodoStore | undefined;
  private readonly unread: UnreadSessions;
  /** Pilot's pi on its way up, and a start over that everything else waits for. */
  private pilotStarting: Promise<PiSession> | null = null;
  private pilotFreshening: Promise<void> | null = null;
  private pilotAlert: { text: string; at: number } | undefined;
  private readonly settings: DaemonSettingsStore;
  private readonly watcher: SessionStoreWatcher;
  private readonly notifier: SettleNotifier;
  private readonly externalTurns: ExternalTurnNotifier;
  private relayConnector: RelayConnector | null = null;
  private revocationTimer: ReturnType<typeof setInterval> | null = null;
  private stateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: PiosServerOptions = {}) {
    this.config = defaultConfig(options);
    mkdirSync(this.config.dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.config.sessionDir, { recursive: true });

    this.auth = new AuthStore(authStorePath(this.config));
    this.index =
      options.index ??
      new SessionIndex({
        sessionDir: this.config.sessionDir,
        cacheFile: join(this.config.dataDir, "session-index.json"),
      });
    this.modes = new SessionModes(join(this.config.dataDir, "session-modes.json"));
    this.jobs = new JobHost({
      dir: join(this.config.dataDir, "jobs"),
      onChange: () => {
        for (const connection of this.connections) connection.sendJobs();
      },
      onFinish: (job) => void this.deliverJob(job),
    });
    this.pilot =
      this.config.harnessPath && this.config.sessionHostMode === "subprocess"
        ? new PilotHost(join(this.config.dataDir, "pilot.json"), this.config.pilotDir)
        : null;
    this.trust = new TrustStore(this.config.agentDir, this.pilot?.scratchDir);
    this.todos = this.pilot
      ? new TodoStore(join(this.config.dataDir, "todos.json"), {
          onChange: () => {
            for (const connection of this.connections) connection.sendTodos();
          },
        })
      : undefined;
    this.unread = new UnreadSessions(join(this.config.dataDir, "unread.json"));
    this.subSessions = new SubSessionHost({
      pilotId: this.pilot?.id,
      path: join(this.config.dataDir, "sub-sessions.json"),
      onChange: () => {
        for (const connection of this.connections) connection.sendSubSessions();
      },
      onAnswer: (record, answer) => void this.deliverAnswer(record, answer),
      onQuestion: (record, request) => void this.deliverQuestion(record, request),
      dialog: (sessionId) => this.registry.get(sessionId)?.pendingDialogs[0],
      busy: (sessionId) => this.registry.get(sessionId)?.info.status === "running",
    });
    this.settings = new DaemonSettingsStore(join(this.config.dataDir, "settings.json"));
    // A change on disk invalidates what was skimmed for it and nudges every
    // client; the TUI writes to the same store this daemon reads.
    // Records are checked against mtime and size on every read, so a change
    // only needs the nudge; a turn that ended in the TUI needs a push.
    this.watcher = new SessionStoreWatcher(this.config.sessionDir, (files) => {
      this.announceSessions();
      this.externalTurns.changed(files);
    });
    this.push = new PushStore(pushStorePath(this.config), this.config.pushSubject);
    this.images = new ImageStore(join(this.config.dataDir, "images"));
    this.terminals = new TerminalHost(
      { idleMs: this.config.terminalIdleMs, ...options.terminals },
      () => {
        for (const connection of this.connections) connection.sendTerminals();
      },
    );
    this.usage = new ClaudeUsage({
      authPath: join(this.config.agentDir, "auth.json"),
      cachePath: this.config.usageCachePath,
    });
    this.notifier = new SettleNotifier({
      send: (notification) => this.sendPush(notification),
      watchers: (sessionId) => this.watchers(sessionId),
      spokenFor: (sessionId) => this.subSessions.reportsToPilot(sessionId),
      ended: (sessionId, watched) => {
        if (sessionId !== this.pilot?.id) this.unread.ended(sessionId, watched);
      },
    });
    this.externalTurns = new ExternalTurnNotifier({
      index: this.index,
      isLive: (sessionId) => {
        if (this.pilot?.owns(sessionId)) return true;
        const status = this.registry.get(sessionId)?.info.status;
        return status !== undefined && status !== "cold";
      },
      watchers: (sessionId) => this.watchers(sessionId),
      send: (notification) => this.sendPush(notification),
    });
    this.registry = new SessionRegistry(
      options.sessionHost ?? createSessionHost(this.config),
      {
        idleMs: this.config.sessionIdleMs,
        onCreate: (session) => {
          this.notifier.attach(session);
          this.subSessions.attach(session);
          this.followState(session);
          if (session.id === this.pilot?.id) this.followPilot(session);
          for (const connection of this.connections) connection.attachPending(session);
        },
        onDispose: (id) => {
          this.notifier.release(id);
          this.subSessions.release(id);
        },
      },
    );

    this.http = createServer((req, res) =>
      void handleRequest(
        {
          config: this.config,
          auth: this.auth,
          registry: this.registry,
          index: this.index,
          push: this.push,
          images: this.images,
          usage: this.usage,
          jobs: this.jobs,
          settings: this.settings,
          startSubSession: (parentId, request) => this.startSubSession(parentId, request),
          pilot: this.pilot ?? undefined,
          pilotHistory: (query) => this.pilotHistory(query),
          listForPilot: (query) => this.listForPilot(query),
          answerSession: (sessionId, answers) => this.answerSession(sessionId, answers),
          subSessions: this.subSessions,
          todos: this.todos,
        },
        req,
        res,
      ),
    );

    // No automatic upgrade handling: every socket must reach `hello` before
    // it can do anything, and that check lives in Connection.
    this.wss = new WebSocketServer({
      server: this.http,
      path: "/ws",
      // Applies before `hello`, so it bounds what a stranger can make us buffer.
      maxPayload: MAX_WS_MESSAGE_BYTES,
    });
    this.wss.on("connection", (socket) => {
      const connection = new Connection(socket, {
        auth: this.auth,
        registry: this.registry,
        ledger: this.ledger,
        piVersion: options.piVersion ?? "unknown",
        helloTimeoutMs: this.config.helloTimeoutMs,
        index: this.index,
        trust: this.trust,
        modes: this.modes,
        jobs: this.jobs,
        pilot: this.pilot
          ? {
              host: this.pilot,
              start: () => this.startPilot(this.pilot!),
              startForUser: () => this.startPilotForUser(this.pilot!),
              transcript: () => this.pilotTranscript(this.pilot!),
              alert: () => this.pilotAlert,
            }
          : undefined,
        launchExtras: (sessionId) => this.launchExtras(sessionId),
        sessionEnv: (mode, sessionId) => this.sessionEnv(mode, sessionId),
        onSeen: (sessionIds) => this.unread.read(sessionIds),
        subSessions: this.subSessions,
        todos: this.todos,
        settings: this.settings,
        harnessPath: this.config.harnessPath,
        announceSessions: () => this.announceSessions(),
        images: this.images,
        terminals: this.terminals,
      });
      this.connections.add(connection);
      socket.on("close", () => this.connections.delete(connection));
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.http.listen(this.config.port, this.config.host, resolve));
    // Warmed before anyone asks, so the first session list is instant rather
    // than a scan of every project the user has ever worked in.
    void this.index.warm().then(() => this.announcePilot());
    await this.watcher.start();
    // `revoke` runs in another process, and an open socket must not outlive it.
    this.revocationTimer = setInterval(() => {
      try {
        for (const connection of this.connections) connection.dropIfRevoked();
      } catch (error) {
        console.error("[pios] revocation check failed", error);
      }
    }, REVOCATION_CHECK_MS);
    this.revocationTimer.unref();
    this.startRelay();
    // Results owed from before a restart: the jobs were stopped with the
    // daemon, and their sessions are told so now.
    for (const job of this.jobs.undelivered()) void this.deliverJob(job);
    // Sub-sessions stopped with the daemon: their parents are told likewise.
    for (const record of this.subSessions.undelivered()) void this.deliverAnswer(record, record.answer ?? "");
    return this.port;
  }

  get relay(): RelayConnector | null {
    return this.relayConnector;
  }

  private startRelay(): void {
    const relayUrl = this.config.relayUrl;
    if (!relayUrl) return;
    const wildcard = this.config.host === "0.0.0.0" || this.config.host === "::";
    this.relayConnector = new RelayConnector({
      relayUrl,
      key: RelayKey.loadOrCreate(relayKeyPath(this.config)),
      local: { host: wildcard ? "127.0.0.1" : this.config.host, port: this.port },
      onKeyReplaced: () =>
        void this.push
          .send({
            title: "PiOS relay key replaced",
            body: "Another host enrolled at your relay. If that was not you, rotate ENROLL_SECRET.",
            url: "/",
            tag: "pios-relay-key",
          })
          .catch((error: unknown) => console.error("[pios] push failed", error)),
    });
    this.relayConnector.start();
  }

  get port(): number {
    const address = this.http.address();
    return typeof address === "object" && address ? address.port : this.config.port;
  }

  /** Devices whose client is watching the session right now. */
  private watchers(sessionId: string): Set<string> {
    const found = new Set<string>();
    for (const connection of this.connections) {
      const deviceId = connection.deviceId;
      if (deviceId && connection.watching(sessionId, this.config.activityTtlMs)) found.add(deviceId);
    }
    return found;
  }

  private async sendPush(notification: Notification): Promise<void> {
    if (notification.sessionId === this.pilot?.id) {
      this.pilotAlert = { text: notification.message.body, at: Date.now() };
      this.announcePilot();
    }
    try {
      await this.push.send(notification.message, notification.skipDeviceIds);
    } catch (error) {
      console.error("[pios] push failed", error);
    }
  }

  /**
   * What a session's pi is started with on top of the user's own setup, for
   * a caller that starts one itself, as the sandbox does.
   */
  launchExtras(sessionId: string): { extraArgs: string[]; extraEnv: Record<string, string> } {
    const mode: LaunchMode = sessionId === this.pilot?.id ? "pilot" : this.modes.get(sessionId);
    const extraArgs =
      mode === "pilot" && this.config.harnessPath
        ? pilotArgs(this.config.harnessPath, this.pilot!.current.handover)
        : modeArgs(mode, this.config.harnessPath);
    return { extraArgs, extraEnv: this.sessionEnv(mode, sessionId) };
  }

  /**
   * Where the harness in a session's pi reaches this daemon's routes for
   * jobs and sub-sessions. A sub-session is told it is one, so it gets no
   * tools to start sessions of its own; pilot is told it is pilot, so it gets
   * pilot's.
   */
  private sessionEnv(mode: LaunchMode, sessionId?: string): Record<string, string> {
    if ((mode !== "full" && mode !== "pilot") || !this.config.harnessPath) return {};
    const wildcard = this.config.host === "0.0.0.0" || this.config.host === "::";
    const host = wildcard ? "127.0.0.1" : this.config.host.includes(":") ? `[${this.config.host}]` : this.config.host;
    const env: Record<string, string> = { PIOS_JOBS_URL: `http://${host}:${this.port}`, PIOS_JOBS_TOKEN: this.jobs.token };
    if (mode === "pilot") env.PIOS_PILOT = "1";
    else if (sessionId && this.subSessions.isNested(sessionId)) env.PIOS_SUB_SESSION = "1";
    return env;
  }

  /**
   * Starts a session for another session's agent, in the parent's project
   * unless it names another folder, and sends it its first prompt. Pilot has
   * no project of its own: work it names no folder for gets an empty one.
   */
  async startSubSession(
    parentId: string,
    request: { prompt: string; name?: string; cwd?: string; todo?: number },
  ): Promise<SubSessionRecord> {
    const name = request.name?.trim() || request.prompt.trim().split("\n")[0]!.slice(0, 48);
    const todo = parentId === this.pilot?.id ? request.todo : undefined;
    if (todo !== undefined && !this.todos?.get(todo)) throw new SubSessionLimitError(`There is no todo ${todo}.`);
    const scratch = parentId === this.pilot?.id && !request.cwd;
    const cwd = scratch ? this.pilot!.makeScratch(name) : await this.startFolder(parentId, request.cwd);
    const id = randomUUID();
    const record = this.subSessions.register({ id, parentId, name, cwd, ...(scratch ? { scratch } : {}), ...(todo ? { todo } : {}) });
    try {
      const session = await this.registry.create({
        id,
        cwd,
        name,
        trustProject: this.trust.isTrusted(cwd),
        ...this.launchExtras(id),
      });
      this.announceSessions();
      const result = await session.prompt(request.prompt);
      if (!result.accepted) throw new Error(result.error ?? "the first prompt was refused");
      if (todo) this.todos?.link(todo, id);
      return record;
    } catch (error) {
      this.subSessions.forget(id);
      throw error;
    }
  }

  private async startFolder(parentId: string, asked: string | undefined): Promise<string> {
    if (parentId === this.pilot?.id) {
      const found = resolveFolder(asked ?? "", await knownFolders(this.index, this.registry, this.pilot));
      if ("error" in found) throw new SubSessionLimitError(found.error);
      return found.cwd;
    }
    const parent = this.registry.get(parentId);
    const home = parent?.info.cwd || (await this.index.find(parentId))?.cwd;
    if (!home) throw new SubSessionLimitError("The session that asked is unknown to pios.");
    return asked ? resolvePath(home, asked) : home;
  }

  /** What `sessions_list` shows pilot, in every folder or one. */
  private async listForPilot(query: { folder?: string }): Promise<SessionListing | { error: string }> {
    if (!this.pilot) return { error: "This daemon has no pilot." };
    const { index, registry, subSessions, unread } = this;
    let folder: string | undefined;
    if (query.folder) {
      const found = resolveFolder(query.folder, await knownFolders(index, registry, this.pilot));
      if ("error" in found) return found;
      folder = found.cwd;
    }
    return await listForPilot({ index, registry, subSessions, unread, pilot: this.pilot }, { folder });
  }

  /**
   * Answers the questions a session is stopped on, in words the user gave
   * pilot. Only `ask_user`'s: any other dialog can be a permission, which is
   * for the user to give in the session itself.
   */
  private answerSession(sessionId: string, answers: string[]): { ok: true } | { error: string } {
    const session = this.registry.get(sessionId);
    const request = session?.pendingDialogs[0];
    if (!session || !request) return { error: "That session isn't waiting on a question. It may have been answered already." };
    const questions = questionsOf(request);
    if (!questions) return { error: "That is a dialog only the user can answer, in the session itself." };
    const value = encodeAnswers(matchAnswers(questions, answers));
    const delivered = session.answerDialog({ type: "extension_ui_response", id: request.id, value });
    return delivered ? { ok: true } : { error: "The question was answered or closed just now." };
  }

  /** Tells every device what the pilot chat is doing, since no list shows it. */
  private followPilot(session: PiSession): void {
    session.subscribe(({ event }) => {
      const matters =
        event.type === "status" ||
        event.type === "session_recovered" ||
        (event.type === "agent_event" && event.event.type === "agent_settled");
      if (matters) this.announcePilot();
    });
    this.announcePilot();
  }

  private announcePilot(): void {
    for (const connection of this.connections) connection.sendPilot();
  }

  /**
   * Tells a session one of its jobs ended: a steer when the agent is mid-turn,
   * a new turn when it is not, and a wake first when its pi was stopped.
   */
  private async deliverJob(job: JobRecord, attempt = 1): Promise<void> {
    try {
      const session = await this.liveSession(job.sessionId);
      if (!session) {
        // The session is gone: nobody is left to tell.
        this.jobs.markDelivered(job.id);
        return;
      }
      const result = await session.prompt(resultMessage(job, this.jobs.tail(job.id)), { streamingBehavior: "steer" });
      if (!result.accepted) throw new Error(result.error ?? "prompt refused");
      this.jobs.markDelivered(job.id);
    } catch (error) {
      console.warn(`[pios] job ${job.id} result not delivered (try ${attempt})`, error);
      if (attempt < 3) setTimeout(() => void this.deliverJob(job, attempt + 1), 10_000 * attempt).unref();
    }
  }

  /**
   * Gives a parent its sub-session's answer: a steer when the parent is
   * mid-turn, a new turn when it is not, a wake first when it has to.
   */
  private async deliverAnswer(record: SubSessionRecord, answer: string, attempt = 1): Promise<void> {
    try {
      const parent = await this.liveSession(record.parentId);
      if (!parent) {
        this.subSessions.markDelivered(record.id);
        return;
      }
      const result = await parent.prompt(this.subSessions.message(record, answer), { streamingBehavior: "steer" });
      if (!result.accepted) throw new Error(result.error ?? "prompt refused");
      this.subSessions.markDelivered(record.id);
    } catch (error) {
      console.warn(`[pios] sub-session ${record.id} answer not delivered (try ${attempt})`, error);
      if (attempt < 3) setTimeout(() => void this.deliverAnswer(record, answer, attempt + 1), 10_000 * attempt).unref();
    }
  }

  /**
   * Passes a question from a session pilot started on to pilot, and notifies
   * the user of it at once: pilot's own turn says nothing the question doesn't.
   */
  private async deliverQuestion(record: SubSessionRecord, request: ExtensionUiRequest, attempt = 1): Promise<void> {
    const pilot = this.pilot;
    if (!pilot) return;
    if (attempt === 1) {
      void this.sendPush({
        sessionId: pilot.id,
        message: pushFor(
          { id: pilot.id, name: PILOT_NAME, cwd: pilot.cwd },
          { text: `${record.name} is asking you: ${questionText(request)}`, fallback: "Needs input" },
        ),
        skipDeviceIds: new Set([...this.watchers(pilot.id), ...this.watchers(record.id)]),
      });
    }
    try {
      const session = await this.liveSession(pilot.id);
      const text = sessionQuestionMessage({
        handle: record.handle,
        name: record.name,
        requestId: request.id,
        text: questionText(request, "\n"),
      });
      const result = await session?.prompt(text, { streamingBehavior: "steer" });
      if (!result?.accepted) throw new Error(result?.error ?? "pilot could not be started");
    } catch (error) {
      console.warn(`[pios] question from ${record.id} not passed to pilot (try ${attempt})`, error);
      const again = () => {
        // Answered in the meantime: there is nothing left to pass on.
        const open = this.registry.get(record.id)?.pendingDialogs.some((d) => d.id === request.id);
        if (open) void this.deliverQuestion(record, request, attempt + 1);
      };
      if (attempt < 3) setTimeout(again, 10_000 * attempt).unref();
    }
  }

  /** The session's pi, started from its file if it is not running. */
  private async liveSession(sessionId: string): Promise<PiSession | undefined> {
    if (sessionId === this.pilot?.id) return await this.startPilot(this.pilot);
    const live = this.registry.get(sessionId);
    if (live) return live;
    const record = await this.index.find(sessionId);
    if (!record?.cwd) return undefined;
    const session = await this.registry.create({
      id: sessionId,
      cwd: record.cwd,
      name: record.name,
      trustProject: this.trust.isTrusted(record.cwd),
      resumeFrom: record.path,
      ...this.launchExtras(sessionId),
    });
    this.announceSessions();
    return session;
  }

  /** Pilot's pi, started from its latest file if it is not running. */
  private async startPilot(pilot: PilotHost): Promise<PiSession> {
    await this.pilotFreshening;
    return (
      this.registry.get(pilot.id) ??
      (await (this.pilotStarting ??= this.launchPilot(pilot).finally(() => {
        this.pilotStarting = null;
      })))
    );
  }

  private async launchPilot(pilot: PilotHost): Promise<PiSession> {
    const { earlier, current } = await this.pilotFiles(pilot);
    return await this.registry.create({
      id: pilot.id,
      fileId: pilot.current.id,
      cwd: pilot.cwd,
      name: PILOT_NAME,
      // It belongs to no project, so it loads no project's code.
      trustProject: false,
      resumeFrom: current,
      earlierFiles: earlier,
      ...(current ? {} : lastModel(joinTranscript(earlier, null).entries)),
      ...this.launchExtras(pilot.id),
    });
  }

  private async startPilotForUser(pilot: PilotHost): Promise<PiSession> {
    this.pilotFreshening ??= this.freshenPilot(pilot)
      .catch((error: unknown) => console.warn("[pios] pilot goes on in the session it had", error))
      .finally(() => {
        this.pilotFreshening = null;
      });
    return await this.startPilot(pilot);
  }

  /**
   * Moves pilot on to an empty context when the chat has been quiet for long
   * enough. Never while it is at work or has a question open: that would lose
   * what it is in the middle of.
   */
  private async freshenPilot(pilot: PilotHost): Promise<void> {
    await this.pilotStarting?.catch(() => {});
    const live = this.registry.get(pilot.id);
    if (live && (live.pendingDialogs.length || !["idle", "cold"].includes(live.info.status))) return;
    const { earlier, current } = await this.pilotFiles(pilot);
    const latest = current ? readTranscript(current) : null;
    const lastAt = latest ? chatLines(latest.entries).at(-1)?.at : undefined;
    if (lastAt === undefined || Date.now() - lastAt < this.config.pilotFreshMs) return;

    const open = this.subSessions
      .list()
      .filter((sub) => sub.parentId === pilot.id && sub.status === "running")
      .map((sub) => ({ handle: sub.handle, name: sub.name, cwd: sub.cwd ?? "", waiting: sub.waiting ?? false }));
    const { id } = pilot.begin(handover(chatLines(joinTranscript(earlier, latest).entries), open));
    if (!live) return;
    if (!(await this.registry.startOver(pilot.id, { fileId: id, extraArgs: this.launchExtras(pilot.id).extraArgs }))) pilot.undo();
  }

  /** Where the chat is on disk: the file pilot is in, and the ones before it. */
  private async pilotFiles(pilot: PilotHost): Promise<{ earlier: string[]; current?: string }> {
    const live = this.registry.get(pilot.id)?.info;
    if (live) return { earlier: live.earlierFiles ?? [], current: live.sessionFile };
    const { fileIds } = pilot;
    if (fileIds.some((id) => !this.index.recordFor(id))) await this.index.warm();
    const paths = fileIds.map((id) => this.index.recordFor(id)?.path);
    return { earlier: paths.slice(0, -1).filter((path) => path !== undefined), current: paths.at(-1) };
  }

  /** The whole chat, or null when nothing of it is on disk or in a process. */
  private async pilotTranscript(pilot: PilotHost): Promise<Pick<FileTranscript, "entries" | "leafId"> | null> {
    const { earlier, current } = await this.pilotFiles(pilot);
    const latest = current ? readTranscript(current) : null;
    const live = this.registry.get(pilot.id);
    // pi writes a file with its first answer; until then only pi has the rest.
    if (!latest && live?.info.status === "running") {
      const page = await live.getEntries().catch(() => null);
      if (page) return page;
    }
    return latest || earlier.length ? joinTranscript(earlier, latest) : null;
  }

  /** What `chat_history` shows pilot of its own chat. */
  private async pilotHistory(query: HistoryQuery): Promise<string> {
    const transcript = this.pilot ? await this.pilotTranscript(this.pilot) : null;
    return historyPage(chatLines(transcript?.entries ?? []), query);
  }

  /**
   * A question opening or closing changes what a list says without a word on
   * disk, where the watcher would see it.
   */
  private followState(session: PiSession): void {
    session.subscribe(({ event }) => {
      if (event.type !== "status" && event.type !== "extension_ui_request" && event.type !== "extension_ui_closed") return;
      // Several arrive at once when a turn starts or ends.
      this.stateTimer ??= setTimeout(() => {
        this.stateTimer = null;
        this.announceSessions();
      }, STATE_DELAY_MS);
    });
  }

  private announceSessions(): void {
    for (const connection of this.connections) connection.sendSessions();
  }

  endpoint(): Endpoint {
    return advertisedEndpoint(this.port, this.config.relayUrl, this.config.publicUrl);
  }

  async close(): Promise<void> {
    if (this.revocationTimer) clearInterval(this.revocationTimer);
    if (this.stateTimer) clearTimeout(this.stateTimer);
    await this.relayConnector?.stop();
    this.watcher.stop();
    this.externalTurns.stop();
    this.notifier.releaseAll();
    this.terminals.closeAll();
    this.jobs.closeAll();
    await this.registry.disposeAll();
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }
}

/** The model a chat was last on, for the next file of it to start with. */
function lastModel(entries: readonly SessionEntry[]): { model?: string; thinkingLevel?: string } {
  let model: string | undefined;
  let thinkingLevel: string | undefined;
  for (const entry of entries as readonly Record<string, any>[]) {
    if (entry.type === "model_change") model = `${entry.provider}/${entry.modelId}`;
    else if (entry.message?.role === "assistant" && entry.message.model) model = `${entry.message.provider}/${entry.message.model}`;
    else if (entry.type === "thinking_level_change") thinkingLevel = entry.thinkingLevel;
  }
  return { model, thinkingLevel };
}
