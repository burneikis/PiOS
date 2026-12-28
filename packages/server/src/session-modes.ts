import { readFileSync } from "node:fs";
import type { SessionMode } from "@pios/protocol";
import { pilotArgs } from "./pilot.ts";
import { writePrivateJson } from "./private-file.ts";

/**
 * pi with nothing but the model: no extensions (pios's harness included,
 * since it is never added), no AGENTS.md or CLAUDE.md, no skills, prompt
 * templates, MCP servers or tools. For asking a plain question. The session
 * is still saved, so it shows in the list and can be read and continued.
 */
export const BARE_FLAGS = [
  "--no-extensions",
  "--no-context-files",
  "--no-skills",
  "--no-prompt-templates",
  "--no-mcp",
  "--no-tools",
];

/** The last two are the daemon's own: pilot and a project's chat run in them, and no client can ask for one. */
export type LaunchMode = SessionMode | "pilot" | "project";

/** What a session's pi is started with, on top of the user's own setup. */
export function modeArgs(mode: LaunchMode, harnessPath: string | null): string[] {
  if (mode === "bare") return [...BARE_FLAGS];
  if (mode === "pilot" || mode === "project") return harnessPath ? pilotArgs(harnessPath) : [...BARE_FLAGS];
  if (mode === "plain" || !harnessPath) return [];
  return ["-e", harnessPath];
}

const VERSION = 1;

/**
 * The mode each session was started in, by id.
 *
 * pi does not record how it was launched, and a session is restarted every
 * time it is woken, so the daemon has to remember: a Bare session that came
 * back with AGENTS.md and its tools would no longer be what was asked for.
 * Only the exceptions are stored; a session the TUI started, or one from
 * before modes existed, is `full`.
 */
export class SessionModes {
  private readonly path: string;
  private modes: Record<string, SessionMode>;

  constructor(path: string) {
    this.path = path;
    this.modes = read(path);
  }

  get(sessionId: string): SessionMode {
    return this.modes[sessionId] ?? "full";
  }

  /** First answer wins: a session's mode is fixed once it has started. */
  remember(sessionId: string, mode: SessionMode): void {
    if (mode === "full" || this.modes[sessionId]) return;
    this.modes = { ...this.modes, [sessionId]: mode };
    writePrivateJson(this.path, { v: VERSION, modes: this.modes });
  }
}

function read(path: string): Record<string, SessionMode> {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { v?: unknown; modes?: unknown };
    if (data.v !== VERSION || !data.modes || typeof data.modes !== "object") return {};
    const out: Record<string, SessionMode> = {};
    for (const [id, mode] of Object.entries(data.modes as Record<string, unknown>)) {
      if (mode === "plain" || mode === "bare") out[id] = mode;
    }
    return out;
  } catch {
    // Missing or unreadable: every session is `full`, as before modes existed.
    return {};
  }
}
