#!/usr/bin/env node
/**
 * picode-daemon: today's PiOS server with picode's additions switched on,
 * rooted at ~/.picode so it can run beside an existing PiOS install.
 *
 *   picode-daemon [serve]       socket ~/.picode/run/picode.sock, port 4141
 *   picode-daemon trigger ...   an event from another program; see --help
 *   picode-daemon pair          a link and QR code for a phone, over Tailscale
 *   picode-daemon devices|revoke ...   as pios-server, for this daemon
 *
 * Env: PICODE_HOME (default ~/.picode), PICODE_PORT (4141), PICODE_BIND
 * (127.0.0.1), PICODE_SOCKET, PICODE_RELAY_URL / PICODE_PUBLIC_URL. PiOS's own
 * PIOS_* routes are deliberately not inherited: two daemons enrolled at one
 * relay would take it from each other.
 */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pairCommand } from "./pair-cli.ts";
import { PiosServer } from "./server.ts";
import { triggerCommand } from "./trigger-cli.ts";

const home = process.env.PICODE_HOME ?? join(homedir(), ".picode");
const port = Number(process.env.PICODE_PORT ?? 4141);
process.env.PIOS_DATA_DIR = home;
process.env.PIOS_PORT = String(port);
process.env.PIOS_BIND = process.env.PICODE_BIND ?? "127.0.0.1";
setOrDelete("PIOS_RELAY_URL", process.env.PICODE_RELAY_URL);
setOrDelete("PIOS_PUBLIC_URL", process.env.PICODE_PUBLIC_URL);

const socketPath = process.env.PICODE_SOCKET ?? join(home, "run", "picode.sock");
const [command = "serve", ...rest] = process.argv.slice(2);
if (command === "trigger") {
  process.exitCode = await triggerCommand(rest, socketPath);
} else if (command === "pair" && !process.env.PIOS_RELAY_URL && !process.env.PIOS_PUBLIC_URL) {
  // With a relay or a public URL, the link names that route instead.
  const serve = [process.execPath, fileURLToPath(import.meta.url), "serve"];
  process.exitCode = await pairCommand(rest, { home, port, serve });
} else if (command !== "serve") {
  await import("./cli.ts");
} else {
  const server = new PiosServer({
    port,
    piVersion: piVersion(),
    picode: {
      socketPath,
      dbPath: join(home, "picode.db"),
      modesPath: join(home, "modes.toml"),
      configPath: join(home, "config.toml"),
      worktreesRoot: join(home, "worktrees"),
    },
  });
  await server.listen();
  console.log(`picode-daemon ${new Date().toISOString()} listening on ${server.config.host}:${server.port}`);
  console.log(`  socket ${socketPath}, data ${home}`);
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function setOrDelete(name: string, value: string | undefined): void {
  if (value) process.env[name] = value;
  else delete process.env[name];
}

function piVersion(): string {
  try {
    return execFileSync("pi", ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
  } catch {
    return "unknown";
  }
}
