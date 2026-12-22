import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { spawn, type IPty } from "node-pty";
import type { TerminalProgram } from "@pios/protocol";

let helperChecked = false;

/**
 * node-pty 1.1.0 publishes its macOS `spawn-helper` without the execute bit,
 * and every shell then fails with "posix_spawnp failed". Repaired in place
 * before the first spawn, since no installer can be relied on to do it.
 */
function repairSpawnHelper(): void {
  if (helperChecked || process.platform !== "darwin") return;
  helperChecked = true;
  let root: string;
  try {
    root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
  } catch {
    return;
  }
  for (const helper of [
    join(root, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
    join(root, "build", "Release", "spawn-helper"),
  ]) {
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      try {
        chmodSync(helper, 0o755);
      } catch {
        // Missing, or not ours to change: the spawn reports it.
      }
    }
  }
}

export interface TerminalExit {
  exitCode: number;
  signal?: number;
}

/** One attached client. */
export interface TerminalListener {
  output(data: string, offset: number): void;
  exit(info: TerminalExit): void;
  /** True while this listener cannot take more output. */
  congested(): boolean;
}

export interface TerminalReplay {
  /** False only when `since` continued exactly where this shell is. */
  reset: boolean;
  offset: number;
  data: string;
}

export interface TerminalHostOptions {
  /** Defaults to the user's login shell. */
  shell?: string;
  args?: string[];
  /** Laid over the daemon's own environment. */
  env?: Record<string, string>;
  /** Live shells at once. Exited ones do not count. */
  maxTerminals?: number;
  /** Output kept for a client that attaches late, in UTF-16 units. */
  scrollback?: number;
  /**
   * How long a shell may run with no device attached before it is closed.
   * The phone cannot see a shell it has navigated away from, so one that is
   * never revisited would otherwise run until the daemon stops. 0 keeps
   * shells until they exit.
   */
  idleMs?: number;
}

const DEFAULT_MAX = 8;
const DEFAULT_SCROLLBACK = 512 * 1024;
const DEFAULT_IDLE_MS = 12 * 60 * 60_000;
/**
 * A program nobody looks at is closed much sooner: it keeps polling the
 * repository, and starting it again loses little.
 */
const PROGRAM_IDLE_MS = 10 * 60_000;
/** A PTY read is often a few bytes; one frame per read floods the relay. */
const COALESCE_MS = 4;
const CONGESTION_POLL_MS = 50;
/** A SIGHUP that lands while the shell is still starting can be lost. */
const KILL_GRACE_MS = 1000;

/**
 * A shell on a PTY, owned by the daemon rather than by any socket.
 *
 * Its output is kept as a bounded scrollback with a running offset, so a
 * client that drops and reconnects asks for what came after its own copy and
 * a new client gets the recent screen instead of a blank one.
 */
export class Terminal {
  readonly id: string;
  readonly cwd: string;
  readonly program: TerminalProgram | undefined;
  /** Distinguishes this shell from a later one under the same id. */
  readonly instance = randomUUID();
  readonly startedAt = Date.now();

  private readonly pty: IPty;
  private readonly listeners = new Set<TerminalListener>();
  private readonly scrollback: number;
  private chunks: string[] = [];
  private held = 0;
  /** Offset of the first character still held. */
  private start = 0;
  private pending = "";
  private flushTimer: NodeJS.Timeout | null = null;
  private congestionTimer: NodeJS.Timeout | null = null;
  private killTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleMs: number;
  private readonly hooks: TerminalHooks;
  private exitInfo: TerminalExit | null = null;
  private cols: number;
  private rows: number;

  constructor(
    id: string,
    options: {
      cwd: string;
      cols: number;
      rows: number;
      shell: string;
      args: string[];
      env: Record<string, string>;
      scrollback: number;
      idleMs?: number;
      program?: TerminalProgram;
    },
    hooks: TerminalHooks = {},
  ) {
    this.id = id;
    this.cwd = options.cwd;
    this.program = options.program;
    this.cols = options.cols;
    this.rows = options.rows;
    this.scrollback = options.scrollback;
    repairSpawnHelper();
    this.idleMs = options.idleMs ?? 0;
    this.hooks = hooks;
    this.pty = spawn(options.shell, options.args, {
      name: "xterm-256color",
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: options.env,
    });
    this.pty.onData((data) => this.onData(data));
    this.pty.onExit(({ exitCode, signal }) => this.onExit({ exitCode, signal: signal || undefined }));
    this.armIdle();
  }

  get exited(): TerminalExit | null {
    return this.exitInfo;
  }

  get attached(): number {
    return this.listeners.size;
  }

  /** Where the output ends, counting what was trimmed. */
  get end(): number {
    return this.start + this.held + this.pending.length;
  }

  /**
   * Adds a listener and returns what it missed.
   *
   * Pending output is flushed first, so the replay and the live stream meet
   * exactly at `end` with nothing sent twice.
   */
  attach(listener: TerminalListener, since?: { instance: string; offset: number }): TerminalReplay {
    this.flush();
    this.listeners.add(listener);
    this.disarmIdle();
    const continuous =
      since !== undefined &&
      since.instance === this.instance &&
      since.offset >= this.start &&
      since.offset <= this.end;
    const from = continuous ? since.offset : this.start;
    return { reset: !continuous, offset: from, data: this.read(from) };
  }

  detach(listener: TerminalListener): void {
    this.listeners.delete(listener);
    this.armIdle();
  }

  write(data: string): void {
    if (!this.exitInfo) this.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.exitInfo || (cols === this.cols && rows === this.rows)) return;
    this.cols = cols;
    this.rows = rows;
    this.pty.resize(cols, rows);
  }

  /**
   * Makes a full-screen program paint itself again.
   *
   * A replay cut from the front of the scrollback can lose the escape that
   * entered the alternate screen, and a resize to the same size sends no
   * SIGWINCH, so the size is wobbled to force one.
   */
  redraw(): void {
    if (this.exitInfo || this.rows < 2) return;
    this.pty.resize(this.cols, this.rows - 1);
    this.pty.resize(this.cols, this.rows);
  }

  /**
   * Whether the shell itself has the keyboard, as opposed to a command in it.
   * When that can't be told it counts as busy, so nothing is lost.
   */
  isIdle(): Promise<boolean> {
    return new Promise((resolve) => {
      execFile("ps", ["-o", "tpgid=", "-p", String(this.pty.pid)], (error, stdout) =>
        resolve(!error && Number(stdout) === this.pty.pid),
      );
    });
  }

  kill(): void {
    if (this.exitInfo || this.killTimer) return;
    this.signal();
    this.killTimer = setTimeout(() => this.signal("SIGKILL"), KILL_GRACE_MS);
    // The PTY holds the loop open on its own while the shell lives.
    this.killTimer.unref();
  }

  /** Counts down while nobody is attached; any attach starts it over. */
  private armIdle(): void {
    if (this.idleMs <= 0 || this.exitInfo || this.listeners.size > 0 || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.listeners.size === 0) this.hooks.idle?.();
    }, this.idleMs);
    // Never the reason the daemon stays up.
    this.idleTimer.unref();
  }

  private disarmIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private signal(name?: string): void {
    try {
      this.pty.kill(name);
    } catch {
      // Already gone; the exit handler reports it.
    }
  }

  private read(from: number): string {
    this.flush();
    const text = this.chunks.join("");
    this.chunks = text ? [text] : [];
    return text.slice(from - this.start);
  }

  private onData(data: string): void {
    this.pending += data;
    this.flushTimer ??= setTimeout(() => this.flush(), COALESCE_MS);
  }

  private flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.pending) return;
    const data = this.pending;
    const offset = this.start + this.held;
    this.pending = "";
    this.keep(data);
    for (const listener of this.listeners) listener.output(data, offset);
    this.throttle();
  }

  private keep(data: string): void {
    this.chunks.push(data);
    this.held += data.length;
    while (this.held > this.scrollback) {
      const first = this.chunks[0] ?? "";
      const excess = this.held - this.scrollback;
      if (first.length <= excess) {
        this.chunks.shift();
        this.held -= first.length;
        this.start += first.length;
        continue;
      }
      // Cut at a line break where there is one, so the replay does not open
      // in the middle of an escape sequence.
      const newline = first.indexOf("\n", excess);
      const cut = newline === -1 ? excess : newline + 1;
      this.chunks[0] = first.slice(cut);
      this.held -= cut;
      this.start += cut;
    }
  }

  /**
   * Stops reading while any client is behind. The program blocks on a full
   * PTY instead of the daemon buffering a `yes` without limit.
   */
  private throttle(): void {
    if (this.congestionTimer || !this.isCongested()) return;
    this.pty.pause();
    this.congestionTimer = setInterval(() => {
      if (this.isCongested() && !this.exitInfo) return;
      if (this.congestionTimer) clearInterval(this.congestionTimer);
      this.congestionTimer = null;
      if (!this.exitInfo) this.pty.resume();
    }, CONGESTION_POLL_MS);
  }

  private isCongested(): boolean {
    for (const listener of this.listeners) if (listener.congested()) return true;
    return false;
  }

  private onExit(info: TerminalExit): void {
    this.flush();
    this.exitInfo = info;
    this.disarmIdle();
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = null;
    if (this.congestionTimer) clearInterval(this.congestionTimer);
    this.congestionTimer = null;
    for (const listener of this.listeners) listener.exit(info);
    this.hooks.exited?.();
  }
}

interface TerminalHooks {
  /** Nobody has been attached for the idle timeout. */
  idle?: () => void;
  exited?: () => void;
}

/** Every shell the daemon holds, by client-chosen id. */
export class TerminalHost {
  private readonly terminals = new Map<string, Terminal>();
  private readonly options: Required<Omit<TerminalHostOptions, "env">> & { env: Record<string, string> };
  private readonly onChange: () => void;

  /** `onChange` fires whenever the set of running shells changes. */
  constructor(options: TerminalHostOptions = {}, onChange: () => void = () => {}) {
    this.onChange = onChange;
    this.options = {
      shell: options.shell ?? defaultShell(),
      // Login, so a daemon started by systemd still gets the user's PATH.
      args: options.args ?? ["-l"],
      env: shellEnv(options.env),
      maxTerminals: options.maxTerminals ?? DEFAULT_MAX,
      scrollback: options.scrollback ?? DEFAULT_SCROLLBACK,
      idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
    };
  }

  get(id: string): Terminal | undefined {
    return this.terminals.get(id);
  }

  /** Shells still running, oldest first. */
  live(): Terminal[] {
    return [...this.terminals.values()].filter((t) => !t.exited).sort((a, b) => a.startedAt - b.startedAt);
  }

  /**
   * The shell under this id, started if there is none.
   *
   * An exited shell is returned as it is to a client holding a cursor into
   * it, so a reconnect learns how it ended rather than landing on a fresh
   * prompt. Anyone else gets a new shell: the exit was already shown, and
   * the screen it was shown on is gone.
   */
  open(
    id: string,
    args: {
      cwd: string;
      cols: number;
      rows: number;
      restart?: boolean;
      since?: { instance: string };
      program?: TerminalProgram;
    },
  ): Terminal {
    const existing = this.terminals.get(id);
    const finished = existing?.exited && (args.restart || args.since?.instance !== existing.instance);
    if (existing && !finished) return existing;
    if (existing) this.terminals.delete(id);

    checkDirectory(args.cwd);
    this.prune();
    const live = [...this.terminals.values()].filter((t) => !t.exited && !t.program).length;
    if (!args.program && live >= this.options.maxTerminals) {
      throw new Error(`${live} terminals are already open; close one first`);
    }
    const terminal: Terminal = new Terminal(
      id,
      {
        cwd: args.cwd,
        cols: args.cols,
        rows: args.rows,
        shell: this.options.shell,
        // Interactive too: many a PATH is only complete in the rc file.
        args: args.program ? ["-l", "-i", "-c", `exec ${args.program}`] : this.options.args,
        env: this.options.env,
        scrollback: this.options.scrollback,
        idleMs: args.program ? PROGRAM_IDLE_MS : this.options.idleMs,
        program: args.program,
      },
      {
        idle: () => {
          if (this.terminals.get(id) === terminal) this.close(id);
        },
        exited: () => this.onChange(),
      },
    );
    this.terminals.set(id, terminal);
    this.onChange();
    return terminal;
  }

  /** Hangs up and forgets. Attached clients are told it exited. */
  close(id: string): boolean {
    const terminal = this.terminals.get(id);
    if (!terminal) return false;
    this.terminals.delete(id);
    terminal.kill();
    if (!terminal.exited) this.onChange();
    return true;
  }

  async closeIfIdle(id: string): Promise<boolean> {
    const terminal = this.terminals.get(id);
    const idle = await terminal?.isIdle();
    return idle === true && this.terminals.get(id) === terminal && this.close(id);
  }

  /** What picode clients opened for a session: `<session>:term:<n>`, and `:git:` for lazygit. */
  closeForSession(sessionId: string): void {
    const prefixes = [`${sessionId}:term:`, `${sessionId}:git:`];
    for (const id of [...this.terminals.keys()]) if (prefixes.some((p) => id.startsWith(p))) this.close(id);
  }

  closeAll(): void {
    for (const id of [...this.terminals.keys()]) this.close(id);
  }

  /** Exited shells nobody is looking at have said all they will. */
  private prune(): void {
    for (const [id, terminal] of this.terminals) {
      if (terminal.exited && terminal.attached === 0) this.terminals.delete(id);
    }
  }
}

function checkDirectory(cwd: string): void {
  if (!isAbsolute(cwd)) throw new Error(`not an absolute path: ${cwd}`);
  let isDir = false;
  try {
    isDir = statSync(cwd).isDirectory();
  } catch {
    // Reported below, the same way as a file.
  }
  if (!isDir) throw new Error(`not a directory: ${cwd}`);
}

function defaultShell(): string {
  if (process.env.SHELL) return process.env.SHELL;
  try {
    return userInfo().shell || "/bin/sh";
  } catch {
    return "/bin/sh";
  }
}

function shellEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...overrides, TERM: "xterm-256color", COLORTERM: "truecolor" };
}
