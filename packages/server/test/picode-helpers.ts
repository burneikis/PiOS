import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectSessionDir, subprocessHost } from "@pios/pi-host";
import { JsonlFramer } from "@pios/protocol/jsonl";
import { WIRE_VERSION, type ServerFrame } from "@pios/protocol";
import { branchFakeSession } from "../../pi-host/test/fake-branch.ts";
import { writeStubSession } from "../../pi-host/test/fake-session-file.ts";
import { PiosServer } from "../src/server.ts";
import type { PushMessage } from "../src/push.ts";

const FAKE_PI = fileURLToPath(new URL("../../pi-host/test/fake-pi.ts", import.meta.url));

export interface PicodeHarness {
  server: PiosServer;
  dir: string;
  socketPath: string;
  argvLog: string;
  pushes: PushMessage[];
  /** Launches of the stub pi so far: where it ran and with what. */
  launches(): { cwd: string; argv: string[] }[];
  connect(): Promise<SocketClient>;
  restart(): Promise<void>;
  close(): Promise<void>;
}

/** A picode daemon in a temp dir, on its own socket, over the stub pi. */
export async function startPicode(options: { dir?: string; sessionIdleMs?: number } = {}): Promise<PicodeHarness> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "picode-daemon-"));
  const socketPath = join(dir, "home", "run", "picode.sock");
  const argvLog = join(dir, "argv.jsonl");
  const pushes: PushMessage[] = [];
  const make = () => {
    const server = new PiosServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: join(dir, "home"),
      sessionDir: join(dir, "sessions"),
      agentDir: join(dir, "agent"),
      usageCachePath: join(dir, "usage-cache.json"),
      helloTimeoutMs: 1000,
      sessionIdleMs: options.sessionIdleMs ?? 30 * 60_000,
      sessionHost: subprocessHost({
        command: process.execPath,
        argsPrefix: [FAKE_PI],
        sessionDir: join(dir, "sessions"),
        agentDir: join(dir, "agent"),
        branchSessionFile: branchFakeSession,
        requestTimeoutMs: 5_000,
        env: { ...process.env, FAKE_PI_ARGV_LOG: argvLog },
      }),
      piVersion: "fake",
      webDir: null,
      relayUrl: null,
      picode: {
        socketPath,
        dbPath: join(dir, "home", "picode.db"),
        modesPath: join(dir, "home", "modes.toml"),
        configPath: join(dir, "home", "config.toml"),
        worktreesRoot: join(dir, "home", "worktrees"),
      },
    });
    server.push.send = async (message: PushMessage) => {
      pushes.push(message);
      return { sent: 1, removed: 0 } as never;
    };
    return server;
  };
  const harness: PicodeHarness = {
    server: make(),
    dir,
    socketPath,
    argvLog,
    pushes,
    launches: () => {
      try {
        return readFileSync(argvLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    connect: () => SocketClient.connect(socketPath),
    restart: async () => {
      await harness.server.close();
      harness.server = make();
      await harness.server.listen();
    },
    close: async () => {
      await harness.server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  await harness.server.listen();
  return harness;
}

/** A scripted client on the local socket: frames out, frames in, waits. */
export class SocketClient {
  readonly frames: ServerFrame[] = [];
  private readonly socket: Socket;
  private readonly framer = new JsonlFramer();
  private waiters: { match: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void }[] = [];
  private seq = 0;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      for (const line of this.framer.push(chunk)) {
        const frame = JSON.parse(line) as ServerFrame;
        this.frames.push(frame);
        this.waiters = this.waiters.filter((w) => {
          if (!w.match(frame)) return true;
          w.resolve(frame);
          return false;
        });
      }
    });
  }

  static connect(path: string): Promise<SocketClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      socket.once("connect", () => resolve(new SocketClient(socket)));
      socket.once("error", reject);
    });
  }

  /** Sends a frame and returns its commandId. */
  send(frame: Record<string, unknown>): string {
    const commandId = (frame.commandId as string | undefined) ?? `cmd-${++this.seq}-${Math.random().toString(36).slice(2)}`;
    this.socket.write(`${JSON.stringify({ v: WIRE_VERSION, commandId, ...frame })}\n`);
    return commandId;
  }

  async hello(): Promise<Extract<ServerFrame, { type: "welcome" }>> {
    this.send({ type: "hello", deviceToken: "", clientVersion: "test" });
    return (await this.waitFor((f) => f.type === "welcome")) as Extract<ServerFrame, { type: "welcome" }>;
  }

  /** Resolves with the first frame, already received or yet to come, that matches. */
  waitFor(match: (frame: ServerFrame) => boolean, timeoutMs = 5000, since = 0): Promise<ServerFrame> {
    const seen = this.frames.slice(since).find(match);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.resolve !== done);
        reject(new Error(`timed out waiting; last frames: ${JSON.stringify(this.frames.slice(-5)).slice(0, 1500)}`));
      }, timeoutMs);
      const done = (frame: ServerFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.waiters.push({ match, resolve: done });
    });
  }

  /** The reply to one command: its ack, error, or typed answer. */
  reply(commandId: string, timeoutMs = 5000): Promise<ServerFrame> {
    return this.waitFor((f) => (f as { commandId?: string }).commandId === commandId, timeoutMs);
  }

  /** Waits for an inbox row of this session that satisfies `match`. */
  async row(
    id: string,
    match: (row: Extract<ServerFrame, { type: "inbox_upsert" }>["row"]) => boolean,
    timeoutMs = 5000,
  ) {
    const frame = await this.waitFor(
      (f) =>
        (f.type === "inbox_upsert" && f.row.id === id && match(f.row)) ||
        (f.type === "inbox_snapshot" && f.rows.some((r) => r.id === id && match(r))),
      timeoutMs,
    );
    return frame.type === "inbox_upsert" ? frame.row : frame.type === "inbox_snapshot" ? frame.rows.find((r) => r.id === id)! : undefined!;
  }

  close(): void {
    this.socket.destroy();
  }
}

/** A git repo with one commit on `main`, in a temp dir. */
export function makeRepo(root: string, name = "proj"): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return dir;
}

/** A session file as the TUI would leave it, in the daemon's pi store. */
export function writeTuiSession(dir: string, id: string, cwd: string, text: string): string {
  const stateDir = projectSessionDir(cwd, join(dir, "sessions"));
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, `${id}.jsonl`);
  const now = new Date().toISOString();
  writeStubSession(path, { id, cwd }, [
    { id: `${id}-1`, parentId: null, type: "message", timestamp: now, message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } },
    { id: `${id}-2`, parentId: `${id}-1`, type: "message", timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "done from the TUI" }], timestamp: Date.now() } },
  ] as never);
  return path;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
