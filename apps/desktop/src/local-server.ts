/**
 * The pios-server on this computer, for sessions that run here. When nothing
 * answers on its port, the app starts one itself and stops it on quit, so a
 * laptop needs no service unit or pairing link to run sessions locally. A
 * daemon that was already running, like the Linux box's systemd unit, is
 * used as it is and never stopped.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, closeSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

/**
 * Run through the user's login shell: an app opened from a launcher gets a
 * bare `PATH`, without the node, pi and pios-server a terminal would find.
 * A daemon started here serves this computer alone, so a relay or public URL
 * from the user's profile must not make it a second host behind another
 * machine's relay.
 */
export function serverScript(port: number): string {
  return [
    "unset PIOS_RELAY_URL PIOS_PUBLIC_URL",
    `export PIOS_PORT=${port} PIOS_BIND=127.0.0.1`,
    'server=$(command -v pios-server 2>/dev/null)',
    '[ -n "$server" ] || server="$HOME/.local/bin/pios-server"',
    `[ -x "$server" ] || exit ${NOT_INSTALLED}`,
    'exec "$server" "$@"',
  ].join("\n");
}

/** The status the script exits with when it finds no pios-server. */
export const NOT_INSTALLED = 127;

/** The user's shell, unless it doesn't speak sh, like fish. */
export function shellFor(env: Record<string, string | undefined>, platform = process.platform): string {
  const shell = env.SHELL ?? "";
  if (["zsh", "bash", "sh", "ksh", "dash"].includes(basename(shell))) return shell;
  return platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

/** Interactive too: version managers like nvm add themselves to the rc file. */
export function serverArgs(port: number, subcommand: readonly string[]): string[] {
  return ["-ilc", serverScript(port), "pios-server", ...subcommand];
}

/** The link `pios-server pair --local` prints, among whatever the shell printed. */
export function pairingLinkIn(output: string): string | null {
  return output.split(/\s+/).find((word) => word.startsWith("http://") && word.includes("#pt=")) ?? null;
}

export class NotInstalledError extends Error {
  constructor() {
    super("pios-server isn't installed on this computer. Run packages/server/packaging/install.sh in a pios checkout.");
  }
}

export class LocalServer {
  private child: ChildProcess | null = null;
  /** How the last child ended, while a start waits on it. */
  private exitCode: number | null = null;
  private starting: Promise<void> | null = null;

  private readonly port: number;
  private readonly logPath: string;
  private readonly isUp: () => Promise<boolean>;

  constructor(port: number, logPath: string, isUp: () => Promise<boolean>) {
    this.port = port;
    this.logPath = logPath;
    this.isUp = isUp;
  }

  /** Resolves once the daemon answers; one start at a time, however many ask. */
  async ensureRunning(): Promise<void> {
    if (await this.isUp()) return;
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** A fresh pairing link, minted by the CLI on the daemon's own store. */
  async pairingLink(): Promise<string> {
    const { status, output } = await run(serverArgs(this.port, ["pair", "--local"]));
    if (status === NOT_INSTALLED) throw new NotInstalledError();
    const link = pairingLinkIn(output);
    if (!link) throw new Error(`pios-server didn't print a pairing link.\n${lastLines(output)}`);
    return link;
  }

  /** Only the daemon this app started. */
  stop(): void {
    this.child?.kill("SIGTERM");
    this.child = null;
  }

  private async start(): Promise<void> {
    if (!this.child) {
      this.exitCode = null;
      mkdirSync(dirname(this.logPath), { recursive: true });
      // A fresh log per start: the last run's is the one worth reading.
      const log = openSync(this.logPath, "w");
      const child = spawn(shellFor(process.env), serverArgs(this.port, ["serve"]), {
        stdio: ["ignore", log, log],
      });
      closeSync(log);
      child.on("exit", (code) => {
        if (this.child !== child) return;
        this.exitCode = code ?? -1;
        this.child = null;
      });
      this.child = child;
    }
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (await this.isUp()) return;
      const exited = this.child ? null : this.exitCode;
      if (exited === NOT_INSTALLED) throw new NotInstalledError();
      if (exited !== null) {
        throw new Error(`pios-server stopped while starting.\n${lastLines(readLog(this.logPath))}`);
      }
    }
    throw new Error(`pios-server didn't answer in time. Its log is at ${this.logPath}.`);
  }
}

function run(args: string[]): Promise<{ status: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(shellFor(process.env), args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code ?? -1, output }));
  });
}

function readLog(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-4).join("\n");
}
