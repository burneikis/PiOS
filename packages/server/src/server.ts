import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { WebSocketServer } from "ws";
import { SessionIndex, SessionRegistry, type PiSession, type SessionHost } from "@pios/pi-host";
import { encodeAnswers, pilotMessage, questionsOf, sessionQuestionMessage, type ExtensionUiRequest } from "@pios/protocol";
import { AuthStore } from "./auth.ts";
import { CommandLedger } from "./dedupe.ts";
import { Connection } from "./connection.ts";
import { handleRequest } from "./http-routes.ts";
import { ArtifactStore } from "./artifacts.ts";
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
import { knownFolders, listForChat, pilotArgs, PilotHost, questionText, resolveFolder, type SessionListing } from "./pilot.ts";
import type { ProjectNotes } from "./project-notes.ts";
import { Project, ProjectStore } from "./projects.ts";
import { Scope, type Sight } from "./scope.ts";
import { ChatRunner } from "./steering.ts";
import type { SteeringChat } from "./steering-chat.ts";
import { Worktrees } from "./worktrees.ts";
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
  readonly artifacts: ArtifactStore;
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
  /** Each with a chat like pilot's, so there are none without it either. */
  readonly projects: ProjectStore | undefined;
  private readonly runners = new Map<string, ChatRunner>();
  private readonly scope: Scope | undefined;
  private readonly worktrees: Worktrees;
  private readonly unread: UnreadSessions;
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
    this.projects = this.pilot
      ? new ProjectStore(join(this.config.dataDir, "projects"), {
          foldersDir: this.config.projectsDir,
          onChange: () => this.announceProjects(),
        })
      : undefined;
    this.worktrees = new Worktrees(join(this.config.dataDir, "worktrees"));
    this.unread = new UnreadSessions(join(this.config.dataDir, "unread.json"));
    this.subSessions = new SubSessionHost({
      isChat: (sessionId) => this.chat(sessionId) !== undefined,
      path: join(this.config.dataDir, "sub-sessions.json"),
      onChange: () => {
        for (const connection of this.connections) connection.sendSubSessions();
      },
      onAnswer: (record, answer) => void this.deliverAnswer(record, answer),
      onQuestion: (record, request) => void this.deliverQuestion(record, request),
      dialog: (sessionId) => this.registry.get(sessionId)?.pendingDialogs[0],
      busy: (sessionId) => this.registry.get(sessionId)?.info.status === "running",
    });
    this.scope = this.pilot
      ? new Scope({ subSessions: this.subSessions, pilot: this.pilot, project: (id) => this.projects?.list().find((p) => p.owns(id)) })
      : undefined;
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
    this.artifacts = new ArtifactStore(join(this.config.dataDir, "artifacts"));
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
      spokenFor: (sessionId) => this.subSessions.reportsToChat(sessionId),
      ended: (sessionId, watched) => {
        if (!this.chat(sessionId)) this.unread.ended(sessionId, watched);
      },
    });
    this.externalTurns = new ExternalTurnNotifier({
      index: this.index,
      isLive: (sessionId) => {
        if (this.chatBehind(sessionId)) return true;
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
          const chat = this.chat(session.id);
          if (chat) this.followChat(chat, session);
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
          artifacts: this.artifacts,
          usage: this.usage,
          jobs: this.jobs,
          settings: this.settings,
          startSubSession: (parentId, request) => this.startSubSession(parentId, request),
          chats: this.agentChats(),
          answerSession: (sessionId, answers) => this.answerSession(sessionId, answers),
          subSessions: this.subSessions,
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
        chats:
          this.pilot && this.projects
            ? {
                pilot: this.pilot,
                projects: this.projects,
                runner: (sessionId) => this.runner(sessionId),
                isChat: (sessionId) => this.chatBehind(sessionId) !== undefined,
                createProject: (request) => this.createProject(request),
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
    void this.index.warm().then(() => {
      this.announcePilot();
      this.announceProjects();
    });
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
    const runner = this.runner(notification.sessionId);
    if (runner) {
      runner.alert = { text: notification.message.body, at: Date.now(), tag: notification.message.tag };
      this.announceChat(runner.chat);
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
    const chat = this.chat(sessionId);
    const project = chat instanceof Project ? chat : undefined;
    const mode: LaunchMode = project ? "project" : chat ? "pilot" : this.modes.get(sessionId);
    const extraArgs =
      chat && this.config.harnessPath
        ? pilotArgs(this.config.harnessPath, chat.current.handover, project)
        : modeArgs(mode, this.config.harnessPath);
    return { extraArgs, extraEnv: this.sessionEnv(mode, sessionId) };
  }

  /**
   * Where the harness in a session's pi reaches this daemon's routes for
   * jobs and sub-sessions. A sub-session is told it is one, so it gets no
   * tools to start sessions of its own; a chat that steers is told which kind
   * it is, so it gets the tools for that. A project's tasks, and what they
   * start, get its notes.
   */
  private sessionEnv(mode: LaunchMode, sessionId?: string): Record<string, string> {
    if (mode === "plain" || mode === "bare" || !this.config.harnessPath) return {};
    const wildcard = this.config.host === "0.0.0.0" || this.config.host === "::";
    const host = wildcard ? "127.0.0.1" : this.config.host.includes(":") ? `[${this.config.host}]` : this.config.host;
    const env: Record<string, string> = { PIOS_JOBS_URL: `http://${host}:${this.port}`, PIOS_JOBS_TOKEN: this.jobs.token };
    if (mode === "pilot") env.PIOS_PILOT = "1";
    else if (mode === "project") env.PIOS_PROJECT = "1";
    else if (sessionId) {
      if (this.subSessions.isNested(sessionId)) env.PIOS_SUB_SESSION = "1";
      if (this.scope?.chatOf(sessionId) instanceof Project) env.PIOS_PROJECT_NOTES = "1";
    }
    return env;
  }

  /**
   * Starts a session for another session's agent and sends it its first
   * prompt. An ordinary session's works beside it. A chat's is a task: a
   * project's works in the project's folder, and pilot's, which has no folder
   * of its own, in the one it names or else an empty one. One that pilot
   * starts for a project, or in a project's folder, is the project's: it
   * answers to the project's chat.
   */
  async startSubSession(askerId: string, request: SubSessionRequest): Promise<SubSessionRecord> {
    const asker = this.chat(askerId);
    let chat = asker;
    let folder = request.cwd;
    if (asker && asker === this.pilot) {
      const place = await this.placeFor(request);
      if ("error" in place) throw new SubSessionLimitError(place.error);
      chat = place.project ?? asker;
      folder = place.folder;
    }
    const parentId = chat?.id ?? askerId;
    const name = request.name?.trim() || request.prompt.trim().split("\n")[0]!.slice(0, 48);
    // With a project named, a number may as well be one of that project's list.
    const todo = asker && request.project === undefined ? request.todo : undefined;
    const todos = asker && this.todosOf(asker);
    if (todo !== undefined && !todos?.get(todo)) throw new SubSessionLimitError(`There is no todo ${todo}.`);

    const scratch = chat !== undefined && chat === this.pilot && !folder;
    if (scratch && request.worktree) throw new SubSessionLimitError("Name the folder of the repository to make the worktree from.");
    let cwd = scratch ? this.pilot!.makeScratch(name) : await this.startFolder(parentId, folder);
    let branch: string | undefined;
    if (chat && request.worktree) {
      const tree = await this.worktrees.open(cwd, request.worktree);
      if ("error" in tree) throw new SubSessionLimitError(tree.error);
      // The same code as in the folder the user already answered about.
      if (this.trust.isTrusted(cwd)) this.trust.set(tree.cwd, true);
      ({ cwd, branch } = tree);
    }

    const id = randomUUID();
    const record = this.subSessions.register({
      id,
      parentId,
      name,
      cwd,
      ...(scratch ? { scratch } : {}),
      ...(branch ? { branch } : {}),
      // Its number means nothing outside the chat whose list it is on.
      ...(todo && chat === asker ? { todo } : {}),
      ...(chat && chat !== asker ? { byPilot: true } : {}),
    });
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
      if (todo) todos?.link(todo, id);
      return record;
    } catch (error) {
      this.subSessions.forget(id);
      throw error;
    }
  }

  /** Where work of pilot's goes: the project it names or whose folder it names, if either, and the folder. */
  private async placeFor({ project: name, cwd }: SubSessionRequest): Promise<{ project?: Project; folder?: string } | { error: string }> {
    const { projects } = this;
    const known = cwd ? resolveFolder(cwd, await this.folders()) : undefined;
    const folder = known && "cwd" in known ? known.cwd : undefined;
    if (name !== undefined && projects) {
      const project = projects.find(name);
      if ("error" in project) return project;
      const within = cwd && resolvePath(project.cwd, untilde(cwd));
      return { project, folder: within && isFolder(within) ? within : (folder ?? cwd) };
    }
    if (!known) return {};
    if ("error" in known) {
      // Called by the project's name, which its folder need not have.
      const project = projects?.find(cwd!);
      return project instanceof Project ? { project } : known;
    }
    const project = projects?.at(known.cwd);
    if (project && "error" in project) return project;
    return { project, folder };
  }

  private async startFolder(parentId: string, asked: string | undefined): Promise<string> {
    const chat = this.chat(parentId);
    if (chat) {
      const cwd = asked ? resolvePath(chat.cwd, untilde(asked)) : chat.cwd;
      if (!isFolder(cwd)) throw new SubSessionLimitError(`There is no folder ${cwd}.`);
      return cwd;
    }
    const parent = this.registry.get(parentId);
    const home = parent?.info.cwd || (await this.index.find(parentId))?.cwd;
    if (!home) throw new SubSessionLimitError("The session that asked is unknown to pios.");
    return asked ? resolvePath(home, asked) : home;
  }

  /** The folders pilot can start a session in by name. */
  private async folders(): Promise<string[]> {
    const used = await knownFolders(this.index, this.registry, {
      isChat: (id) => this.chatBehind(id) !== undefined,
      made: [this.pilot!.scratchDir, this.worktrees.dir],
    });
    const projects = (this.projects?.list() ?? []).filter((p) => !p.archivedAt && isFolder(p.cwd)).map((p) => p.cwd);
    return [...new Set([...used, ...projects])];
  }

  /** The steering chat under an id: pilot, or a project's. */
  private chat(sessionId: string): SteeringChat | undefined {
    return this.pilot?.id === sessionId ? this.pilot : this.projects?.get(sessionId);
  }

  /** As `chat`, but also by the id of any pi session behind one, which is what its agent goes by. */
  private chatBehind(sessionId: string): SteeringChat | undefined {
    return this.pilot?.owns(sessionId) ? this.pilot : this.projects?.list().find((project) => project.owns(sessionId));
  }

  private runner(sessionId: string): ChatRunner | undefined {
    const chat = this.chat(sessionId);
    if (!chat) return undefined;
    let runner = this.runners.get(chat.id);
    if (!runner) {
      const { index, registry, subSessions } = this;
      runner = new ChatRunner(chat, {
        index,
        registry,
        subSessions,
        launchExtras: (id) => this.launchExtras(id),
        freshMs: () => this.config.pilotFreshMs,
      });
      this.runners.set(chat.id, runner);
    }
    return runner;
  }

  private todosOf(chat: SteeringChat): TodoStore | undefined {
    return chat instanceof Project ? chat.todos : this.todos;
  }

  /** What the tools of pilot and of the projects' chats can do. */
  private agentChats(): AgentChats | undefined {
    const { pilot, projects, scope } = this;
    if (!pilot || !projects || !scope) return undefined;
    return {
      pilotId: pilot.id,
      projects,
      find: (sessionId) => {
        const chat = this.chatBehind(sessionId);
        return chat && this.runner(chat.id);
      },
      todos: (chat) => this.todosOf(chat)!,
      list: (chat, query) => this.listForChat(scope, chat, query),
      sight: (askerId, target) => scope.sight(askerId, target),
      projectOf: (sessionId) => projectName(scope.chatOf(sessionId)),
      notes: (sessionId) => {
        const chat = scope.chatOf(sessionId);
        return chat instanceof Project ? chat.notes : undefined;
      },
      createProject: async ({ name, folder }) => {
        const found = folder ? await this.projectFolder(folder) : undefined;
        if (found && "error" in found) return found;
        return await this.createProject({ id: randomUUID(), name, cwd: found?.cwd });
      },
      passOn: (project, text) => this.passOn(project, text),
    };
  }

  /** A folder for a project, as the user named it: one pios knows, or the path of any other. */
  private async projectFolder(asked: string): Promise<{ cwd: string } | { error: string }> {
    const path = /^[~/]/.test(asked) ? resolvePath(untilde(asked)) : undefined;
    return path && isFolder(path) ? { cwd: path } : resolveFolder(asked, await this.folders());
  }

  private async createProject(request: { id: string; name: string; cwd?: string }): Promise<{ project: Project } | { error: string }> {
    if (!this.projects) return { error: "This machine keeps no projects." };
    if (this.registry.get(request.id) || (await this.index.find(request.id))) return { error: "That id is a session's already." };
    const result = this.projects.create(request);
    if ("error" in result) return result;
    // Nothing is in it yet that could need asking about.
    if (result.made) this.trust.set(result.project.cwd, true);
    return result;
  }

  /** Gives a project's chat what pilot has for it, as a message there. */
  private async passOn(project: Project, text: string): Promise<{ ok: true } | { error: string }> {
    const session = await this.runner(project.id)!.startForUser();
    const result = await session.prompt(pilotMessage(text), { streamingBehavior: "steer" });
    return result.accepted ? { ok: true } : { error: result.error ?? "The project's chat didn't take the message." };
  }

  /** What `sessions_list` shows a chat, in every folder or one. */
  private async listForChat(scope: Scope, chat: SteeringChat, query: { folder?: string }): Promise<SessionListing | { error: string }> {
    const { index, registry, subSessions, unread } = this;
    const folders = chat === this.pilot ? await this.folders() : [];
    let folder: string | undefined;
    if (query.folder) {
      const found = resolveFolder(query.folder, folders);
      if ("error" in found) return found;
      folder = found.cwd;
    }
    const listing = await listForChat(
      {
        index,
        registry,
        subSessions,
        unread,
        chat,
        isChat: (id) => this.chatBehind(id) !== undefined,
        sight: (session) => scope.sight(chat.id, session),
        projectOf: (id) => projectName(scope.chatOf(id)),
      },
      { folder },
    );
    return { ...listing, folders };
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

  /** Tells every device what a chat is doing, since no list shows it. */
  private followChat(chat: SteeringChat, session: PiSession): void {
    session.subscribe(({ event }) => {
      const matters =
        event.type === "status" ||
        event.type === "session_recovered" ||
        (event.type === "agent_event" && event.event.type === "agent_settled");
      if (matters) this.announceChat(chat);
    });
    this.announceChat(chat);
  }

  private announceChat(chat: SteeringChat): void {
    if (chat === this.pilot) this.announcePilot();
    else this.announceProjects();
  }

  private announceProjects(): void {
    for (const connection of this.connections) connection.sendProjects();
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
      const result = await parent.prompt(this.subSessions.message(record, answer, this.artifacts.madeBy(record.id)), { streamingBehavior: "steer" });
      if (!result.accepted) throw new Error(result.error ?? "prompt refused");
      this.subSessions.markDelivered(record.id);
    } catch (error) {
      console.warn(`[pios] sub-session ${record.id} answer not delivered (try ${attempt})`, error);
      if (attempt < 3) setTimeout(() => void this.deliverAnswer(record, answer, attempt + 1), 10_000 * attempt).unref();
    }
  }

  /**
   * Passes a task's question on to its chat, and notifies the user of it at
   * once: the chat's own turn says nothing the question doesn't.
   */
  private async deliverQuestion(record: SubSessionRecord, request: ExtensionUiRequest, attempt = 1): Promise<void> {
    const chat = this.chat(record.parentId);
    if (!chat) return;
    if (attempt === 1) {
      void this.sendPush({
        sessionId: chat.id,
        message: {
          ...pushFor(
            { id: chat.id, name: chat.name, cwd: chat.cwd },
            { text: `${record.name} is asking you: ${questionText(request)}`, fallback: "Needs input" },
          ),
          // Its own, not the chat's: it neither replaces what the chat said,
          // which would make no sound, nor is replaced while unanswered.
          tag: `question:${record.id}:${request.id}`,
        },
        skipDeviceIds: new Set([...this.watchers(chat.id), ...this.watchers(record.id)]),
      });
    }
    try {
      const session = await this.liveSession(chat.id);
      const text = sessionQuestionMessage({
        handle: record.handle,
        name: record.name,
        requestId: request.id,
        text: questionText(request, "\n"),
      });
      const result = await session?.prompt(text, { streamingBehavior: "steer" });
      if (!result?.accepted) throw new Error(result?.error ?? "the chat could not be started");
    } catch (error) {
      console.warn(`[pios] question from ${record.id} not passed on (try ${attempt})`, error);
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
    const runner = this.runner(sessionId);
    if (runner) return await runner.start();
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
    await new Promise<void>((resolve) => {
      this.http.close(() => resolve());
      // A download nobody reads on would otherwise hold it open for good.
      this.http.closeAllConnections();
    });
  }
}

/** What an agent asks for when it starts a session. */
export interface SubSessionRequest {
  prompt: string;
  name?: string;
  cwd?: string;
  /** From a chat: the branch to work on, in a git worktree. */
  worktree?: string;
  /** From a chat: the todo of its list this is for. */
  todo?: number;
  /** From pilot: the project it is a task of. */
  project?: string;
}

/** The daemon as the tools of the steering chats use it. */
export interface AgentChats {
  pilotId: string;
  projects: ProjectStore;
  /** The chat an agent speaks from. pi knows the file it is in; the chat is over all of them. */
  find(sessionId: string): ChatRunner | undefined;
  todos(chat: SteeringChat): TodoStore;
  list(chat: SteeringChat, query: { folder?: string }): Promise<SessionListing | { error: string }>;
  sight(askerId: string, target: { id: string; cwd: string }): Sight;
  /** The name of the project a session is part of. */
  projectOf(sessionId: string): string | undefined;
  /** The notes of that project. */
  notes(sessionId: string): ProjectNotes | undefined;
  createProject(request: { name: string; folder?: string }): Promise<{ project: Project } | { error: string }>;
  passOn(project: Project, text: string): Promise<{ ok: true } | { error: string }>;
}

function projectName(chat: SteeringChat | undefined): string | undefined {
  return chat instanceof Project ? chat.name : undefined;
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function untilde(path: string): string {
  return path.replace(/^~(?=\/|$)/, homedir());
}
