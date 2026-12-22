import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectSessionDir, subprocessHost } from "@pios/pi-host";
import { PiosServer, TrustStore } from "@pios/server";
import { createRepo } from "./repo.ts";
import { buildEntries } from "./transcript.ts";
import { findScenario } from "./scenarios/index.ts";
import type { Scenario, SessionSpec } from "./scenario.ts";

// The stub pi and its session-file writer live with the host's contract tests,
// which are the things that keep them honest about pi's actual behaviour.
const FAKE_PI = fileURLToPath(new URL("../../pi-host/test/fake-pi.ts", import.meta.url));
const { branchFakeSession } = await import("../../pi-host/test/fake-branch.ts");
const { writeStubSession } = await import("../../pi-host/test/fake-session-file.ts");
type StubEntry = import("../../pi-host/test/fake-session-file.ts").StubEntry;

export interface SandboxOptions {
  scenario?: string | Scenario;
  host?: string;
  port?: number;
  /** Built PWA to serve from the daemon itself. Null means API only. */
  webDir?: string | null;
  /**
   * picode's additions on, rooted at this directory (socket in `run/`).
   * `true` uses `<workdir>/home`.
   */
  picode?: string | true;
}

export interface SandboxSession {
  id: string;
  name: string;
  cwd: string;
  trusted: boolean;
}

export interface Sandbox {
  server: PiosServer;
  scenario: Scenario;
  /** Origin of the daemon. The dev server proxies to it. */
  baseUrl: string;
  deviceToken: string;
  dir: string;
  sessions: SandboxSession[];
  /** picode's home, when picode is on: `picode --home <this>`. */
  picodeHome?: string;
  close(): Promise<void>;
}

/**
 * A whole PiOS stack over the loopback, backed by the stub pi.
 *
 * Same server code the daemon runs, so what is observed here is the real
 * protocol, auth and git handling; only the agent is fake. Everything it
 * writes lives under one temp directory that is removed on close, which is
 * what makes it safe to point at a scenario that dirties a git repo.
 */
export async function startSandbox(options: SandboxOptions = {}): Promise<Sandbox> {
  const scenario =
    typeof options.scenario === "object"
      ? options.scenario
      : findScenario(options.scenario ?? "chat");

  const dir = mkdtempSync(join(tmpdir(), "pios-sandbox-"));
  const sessionRoot = join(dir, "sessions");
  const projects = join(dir, "projects");
  mkdirSync(projects, { recursive: true });

  const sessions = scenario.sessions.map((spec) => seed(spec, projects, sessionRoot));
  const trust = new TrustStore(join(dir, "agent"));
  for (const session of sessions) trust.set(session.cwd, session.trusted);

  seedPlanUsage(join(dir, "usage-cache.json"));
  const picodeHome = options.picode === true ? join(dir, "home") : options.picode;
  const server = new PiosServer({
    picode: picodeHome
      ? {
          socketPath: join(picodeHome, "run", "picode.sock"),
          dbPath: join(picodeHome, "picode.db"),
          modesPath: join(picodeHome, "modes.toml"),
          configPath: join(picodeHome, "config.toml"),
          worktreesRoot: join(picodeHome, "worktrees"),
        }
      : undefined,
    host: options.host ?? "127.0.0.1",
    port: options.port ?? 0,
    dataDir: join(dir, "data"),
    sessionDir: sessionRoot,
    // Never the developer's own: trust decisions are read and written here.
    agentDir: join(dir, "agent"),
    usageCachePath: join(dir, "usage-cache.json"),
    sessionIdleMs: scenario.sessionIdleMs ?? 30 * 60_000,
    piVersion: "sandbox",
    webDir: options.webDir === undefined ? null : options.webDir,
    // Never the user's relay: a sandbox daemon has no business near it.
    ...(picodeHome ? { relayUrl: null, publicUrl: null } : {}),
    // A real shell, but not the developer's: no rc files, and a home that is
    // deleted with everything else.
    terminals: {
      shell: "/bin/bash",
      args: ["--norc", "--noprofile"],
      env: { HOME: dir, PS1: "\\W $ ", HISTFILE: join(dir, "bash_history") },
    },
    sessionHost: subprocessHost({
      command: process.execPath,
      argsPrefix: [FAKE_PI],
      sessionDir: sessionRoot,
      // Empty: a sandbox must not inherit the developer's own model scope.
      agentDir: join(dir, "agent"),
      branchSessionFile: branchFakeSession,
      requestTimeoutMs: 5_000,
    }),
  });
  await server.listen();

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const deviceToken = await pair(baseUrl, server);

  for (const session of sessions) {
    await server.registry.create({
      id: session.id,
      cwd: session.cwd,
      name: session.name,
      trustProject: session.trusted,
    });
  }
  // A scenario that asks for reaping gets it now, rather than after a wait
  // nobody watching a screenshot is going to sit through.
  if (scenario.sessionIdleMs !== undefined) await server.registry.sweep();

  if (server.metadata) {
    for (const [i, spec] of scenario.sessions.entries()) {
      if (!spec.picode) continue;
      const session = sessions[i]!;
      server.metadata.create({ id: spec.id, origin: spec.picode.origin ?? "alex", mode: spec.picode.mode, cwd: session.cwd, trusted: true, parentId: spec.picode.parentId });
      if (spec.picode.archived) server.metadata.setArchived(spec.id, true);
      if (spec.picode.unread) {
        server.metadata.settled(spec.id);
        server.metadata.setUnread(spec.id, true);
      } else {
        server.metadata.seen(spec.id);
      }
    }
    const projectDir = sessions[0]?.cwd ?? projects;
    for (const bare of scenario.bare ?? []) {
      server.metadata.create({ id: bare.id, origin: "alex", mode: "bare", cwd: projectDir });
      const session = await server.registry.create({
        id: bare.id,
        cwd: projectDir,
        extraArgs: ["--no-tools", "--no-skills", "--no-extensions", "--no-context-files", "--no-session"],
        ephemeral: true,
      });
      await session.prompt(bare.prompt);
    }
  }
  for (const spec of scenario.sessions) {
    if (!spec.prompt) continue;
    const mode = spec.picode?.mode;
    const live = server.registry.get(spec.id);
    if (!live) continue;
    // The live session has to carry its mode's flags, as the daemon would give it.
    if (mode === "full") {
      await server.registry.dispose(spec.id);
      const { HARNESS_PATH } = await import("@pios/server");
      const relaunched = await server.registry.create({
        id: spec.id,
        cwd: live.info.cwd,
        name: spec.name,
        trustProject: true,
        extraArgs: ["-e", HARNESS_PATH],
      });
      await relaunched.prompt(spec.prompt);
    } else {
      await live.prompt(spec.prompt);
    }
  }

  return {
    server,
    scenario,
    baseUrl,
    deviceToken,
    dir,
    sessions,
    picodeHome,
    close: async () => {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Writes the session's repo and its transcript where the stub pi will find it. */
function seed(spec: SessionSpec, projects: string, sessionRoot: string): SandboxSession {
  const dir = join(projects, spec.id);
  let cwd = dir;
  if (spec.repo === false) mkdirSync(dir, { recursive: true });
  else cwd = createRepo(dir, spec.repo);
  const stateDir = projectSessionDir(cwd, sessionRoot);
  mkdirSync(stateDir, { recursive: true });
  const entries = buildEntries(spec.id, spec.entries ?? []);
  writeStubSession(join(stateDir, `${spec.id}.jsonl`), { id: spec.id, cwd }, entries as StubEntry[]);
  return { id: spec.id, name: spec.name, cwd, trusted: spec.trusted ?? true };
}

async function pair(baseUrl: string, server: PiosServer): Promise<string> {
  const { token } = server.auth.createPairing();
  const response = await fetch(`${baseUrl}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingToken: token, label: "sandbox" }),
  });
  if (!response.ok) throw new Error(`sandbox pairing failed (${response.status})`);
  return ((await response.json()) as { deviceToken: string }).deviceToken;
}

/** A cached answer from Anthropic: with no login here, the server keeps showing it. */
function seedPlanUsage(path: string): void {
  const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const limits = [
    { kind: "session", percent: 34, resets_at: inHours(2.2) },
    { kind: "weekly_all", percent: 78, resets_at: inHours(75) },
    { kind: "weekly_opus", percent: 93, resets_at: inHours(75) },
  ];
  writeFileSync(path, JSON.stringify({ timestamp: Date.now(), data: { limits } }));
}
