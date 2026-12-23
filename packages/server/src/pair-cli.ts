import { execFile, spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { AuthStore } from "./auth.ts";
import { authStorePath, defaultConfig } from "./config.ts";

const run = promisify(execFile);
const TAILSCALE_TIMEOUT_MS = 15_000;
const START_WAIT_MS = 5_000;

const USAGE = `usage: picode-daemon pair [--json]

Lets a phone or another computer on your tailnet use this daemon. Starts it if
it isn't running, publishes its port with \`tailscale serve\` (tailnet only) and
prints a link and QR code that work once, for 10 minutes.

  --json   print {"link","code","expiresAt","address"} instead

See who is paired with \`picode-daemon devices\`, undo with \`picode-daemon revoke <id>\`.
Stop publishing with \`tailscale serve --http=<port> off\`.`;

export interface PairOptions {
  home: string;
  port: number;
  /** What starts the daemon when nothing listens. */
  serve: string[];
}

export async function pairCommand(args: string[], options: PairOptions): Promise<number> {
  try {
    const { values } = parseArgs({
      args,
      options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    await ensureDaemon(options);
    const name = await publish(options.port);
    const auth = new AuthStore(authStorePath(defaultConfig({ port: options.port })));
    const { token, code, expiresAt } = auth.createPairing();
    const address = `${name}:${options.port}`;
    // In the fragment, which no server or access log ever sees.
    const link = `picode://${address}/#pt=${token}`;
    if (values.json) {
      console.log(JSON.stringify({ link, code, expiresAt, address }));
      return 0;
    }
    const qr = await qrCode(link);
    console.log(`\nPair a phone within 10 minutes. Tailscale has to be on there too.\n`);
    if (qr) console.log(`${qr}\nScan it with the phone's camera, or paste this link into picode:\n`);
    else console.log("Paste this link into picode on the phone (install qrencode for a QR code):\n");
    console.log(`  ${link}\n`);
    return 0;
  } catch (error) {
    console.error(`picode-daemon pair: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Publishes the port on the tailnet and returns this machine's name there. */
async function publish(port: number): Promise<string> {
  const status = JSON.parse(await tailscale("status", "--json", "--peers=false")) as {
    BackendState?: string;
    Self?: { DNSName?: string };
  };
  const name = status.Self?.DNSName?.replace(/\.$/, "");
  if (status.BackendState !== "Running" || !name) throw new Error("Tailscale is not connected; run `tailscale up` first");

  const target = `http://127.0.0.1:${port}`;
  const serving = await served(name, port);
  if (serving === target) return name;
  // Something else of the user's: never taken over.
  if (serving) throw new Error(`tailscale already serves port ${port} for ${serving}; set PICODE_PORT to another port`);
  // Plain http, because picode's clients have no TLS: WireGuard encrypts it.
  await tailscale("serve", "--bg", `--http=${port}`, target);
  if ((await served(name, port)) !== target) throw new Error(`tailscale serve did not publish port ${port}`);
  return name;
}

interface ServeStatus {
  TCP?: Record<string, { HTTP?: boolean }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
}

/** What tailscale does with the port now; undefined when it is free. */
async function served(name: string, port: number): Promise<string | undefined> {
  const status = JSON.parse((await tailscale("serve", "status", "--json")) || "{}") as ServeStatus;
  const tcp = status.TCP?.[port];
  if (!tcp) return undefined;
  const handlers = status.Web?.[`${name}:${port}`]?.Handlers ?? {};
  const proxy = handlers["/"]?.Proxy;
  return tcp.HTTP && proxy && Object.keys(handlers).length === 1 ? proxy : "something else";
}

async function tailscale(...args: string[]): Promise<string> {
  try {
    // A stdin that is closed, so a question it asks can't hang us.
    const child = run("tailscale", args, { timeout: TAILSCALE_TIMEOUT_MS });
    child.child.stdin?.end();
    return (await child).stdout.trim();
  } catch (error) {
    const failed = error as NodeJS.ErrnoException & { stderr?: string };
    if (failed.code === "ENOENT") throw new Error("tailscale is not installed");
    const why = failed.stderr?.trim() || failed.message;
    const hint = /access denied/i.test(why) ? "\nRun once: sudo tailscale set --operator=$USER" : "";
    throw new Error(`tailscale ${args[0]}: ${why}${hint}`);
  }
}

async function ensureDaemon({ home, port, serve }: PairOptions): Promise<void> {
  if (await listening(port)) return;
  mkdirSync(join(home, "logs"), { recursive: true });
  const log = openSync(join(home, "logs", "daemon.log"), "a");
  const [command, ...args] = serve;
  // Detached: sessions outlive the shell that paired a phone.
  const child = spawn(command!, args, { detached: true, stdio: ["ignore", log, log] });
  child.on("error", () => {});
  child.unref();
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    if (await listening(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the daemon did not start; see ${join(home, "logs", "daemon.log")}`);
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (up: boolean) => {
      socket.destroy();
      resolve(up);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function qrCode(link: string): Promise<string | null> {
  try {
    return (await run("qrencode", ["-t", "ANSIUTF8", "-m", "2", link])).stdout;
  } catch {
    return null;
  }
}
