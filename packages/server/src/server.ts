import { createServer, type Server } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { SessionIndex, SessionRegistry, type PiSession, type SessionHost } from "@pios/pi-host";
import type { SessionMode } from "@pios/protocol";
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
import { SettleNotifier, type Notification } from "./notifier.ts";
import { ExternalTurnNotifier } from "./external-turns.ts";
import { PushStore } from "./push.ts";
import { SessionStoreWatcher } from "./store-watcher.ts";
import { TerminalHost, type TerminalHostOptions } from "./terminals.ts";
import { TrustStore } from "./trust.ts";
import { modeArgs, SessionModes } from "./session-modes.ts";
import { JobHost, resultMessage, type JobRecord } from "./jobs.ts";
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
  private readonly settings: DaemonSettingsStore;
  private readonly watcher: SessionStoreWatcher;
  private readonly notifier: SettleNotifier;
  private readonly externalTurns: ExternalTurnNotifier;
  private relayConnector: RelayConnector | null = null;
  private revocationTimer: ReturnType<typeof setInterval> | null = null;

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
    this.trust = new TrustStore(this.config.agentDir);
    this.modes = new SessionModes(join(this.config.dataDir, "session-modes.json"));
    this.jobs = new JobHost({
      dir: join(this.config.dataDir, "jobs"),
      onChange: () => {
        for (const connection of this.connections) connection.sendJobs();
      },
      onFinish: (job) => void this.deliverJob(job),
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
    });
    this.externalTurns = new ExternalTurnNotifier({
      index: this.index,
      isLive: (sessionId) => {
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
          for (const connection of this.connections) connection.attachPending(session);
        },
        onDispose: (id) => this.notifier.release(id),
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
        sessionEnv: (mode) => this.sessionEnv(mode),
        releaseJobs: (sessionId) => {
          // Mid-turn now, so each goes in as a steer, after the user's words.
          for (const job of this.jobs.release(sessionId)) void this.deliverJob(job);
        },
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
    void this.index.warm();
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
    const mode = this.modes.get(sessionId);
    return { extraArgs: modeArgs(mode, this.config.harnessPath), extraEnv: this.sessionEnv(mode) };
  }

  /** Where the harness in a session's pi reaches this daemon's job routes. */
  private sessionEnv(mode: SessionMode): Record<string, string> {
    if (mode !== "full" || !this.config.harnessPath) return {};
    const wildcard = this.config.host === "0.0.0.0" || this.config.host === "::";
    const host = wildcard ? "127.0.0.1" : this.config.host.includes(":") ? `[${this.config.host}]` : this.config.host;
    return { PIOS_JOBS_URL: `http://${host}:${this.port}`, PIOS_JOBS_TOKEN: this.jobs.token };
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

  /** The session's pi, started from its file if it is not running. */
  private async liveSession(sessionId: string): Promise<PiSession | undefined> {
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

  private announceSessions(): void {
    for (const connection of this.connections) connection.sendSessions();
  }

  endpoint(): Endpoint {
    return advertisedEndpoint(this.port, this.config.relayUrl, this.config.publicUrl);
  }

  async close(): Promise<void> {
    if (this.revocationTimer) clearInterval(this.revocationTimer);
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
