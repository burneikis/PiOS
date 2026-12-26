import { readFileSync } from "node:fs";
import { DEFAULT_STATUS_LINE, normaliseStatusLine, SessionModeSchema, type DaemonSettings } from "@pios/protocol";
import { writePrivateJson } from "./private-file.ts";

const VERSION = 1;

/**
 * Normal: the user's own pi setup, without pios's tools on top. Untrusted:
 * trust runs the project's own code, so it is opted into, never assumed.
 */
export const DEFAULT_SETTINGS: DaemonSettings = {
  defaultMode: "plain",
  statusLine: DEFAULT_STATUS_LINE,
  trustNewSessions: false,
};

/**
 * Preferences that belong to the machine rather than to a device.
 *
 * Kept here so every phone and computer paired with the machine starts new
 * sessions the same way; a device that wants otherwise picks per session.
 */
export class DaemonSettingsStore {
  private readonly path: string;
  private settings: DaemonSettings;

  constructor(path: string) {
    this.path = path;
    this.settings = read(path);
  }

  get(): DaemonSettings {
    return this.settings;
  }

  /** Applies the fields given and saves; anything unknown or invalid is refused. */
  update(patch: unknown): DaemonSettings | null {
    if (!patch || typeof patch !== "object") return null;
    const next = { ...this.settings };
    const { defaultMode, statusLine, trustNewSessions } = patch as {
      defaultMode?: unknown;
      statusLine?: unknown;
      trustNewSessions?: unknown;
    };
    if (defaultMode !== undefined) {
      const parsed = SessionModeSchema.safeParse(defaultMode);
      if (!parsed.success) return null;
      next.defaultMode = parsed.data;
    }
    if (statusLine !== undefined) {
      if (!Array.isArray(statusLine)) return null;
      next.statusLine = normaliseStatusLine(statusLine);
    }
    if (trustNewSessions !== undefined) {
      if (typeof trustNewSessions !== "boolean") return null;
      next.trustNewSessions = trustNewSessions;
    }
    this.settings = next;
    writePrivateJson(this.path, { v: VERSION, ...next });
    return next;
  }
}

function read(path: string): DaemonSettings {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as {
      v?: unknown;
      defaultMode?: unknown;
      statusLine?: unknown;
      trustNewSessions?: unknown;
    };
    if (data.v !== VERSION) return { ...DEFAULT_SETTINGS };
    const mode = SessionModeSchema.safeParse(data.defaultMode);
    return {
      defaultMode: mode.success ? mode.data : DEFAULT_SETTINGS.defaultMode,
      // Saved before the status line existed: it shows the default.
      statusLine: Array.isArray(data.statusLine) ? normaliseStatusLine(data.statusLine) : DEFAULT_SETTINGS.statusLine,
      // Saved before this setting existed: untrusted, as before.
      trustNewSessions: data.trustNewSessions === true,
    };
  } catch {
    // Missing or unreadable: the defaults, as on a machine never configured.
    return { ...DEFAULT_SETTINGS };
  }
}
