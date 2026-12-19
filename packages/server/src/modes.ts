import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import type { SessionMode } from "@pios/protocol";

/** The harness extension, loaded by `-e` in Full mode. */
export const HARNESS_PATH = fileURLToPath(new URL("../../picode-harness/index.ts", import.meta.url));

/** Written out on first start so the presets are there to edit. */
export const DEFAULT_MODES_TOML = `# picode session modes: flags added to your normal pi invocation at spawn.
# {harness} is replaced with the path of the picode-harness extension.
# Mode, folder and worktree are fixed once a session starts.

[full]
flags = ["-e", "{harness}"]

[plain]
flags = []

[bare]
flags = ["--no-tools", "--no-skills", "--no-extensions", "--no-context-files", "--no-session"]
`;

export interface ModeFlags {
  args: string[];
  /** `--no-session`: pi writes nothing, so the session lives only in memory. */
  ephemeral: boolean;
}

export type Modes = Record<SessionMode, ModeFlags>;

export function defaultModes(harnessPath = HARNESS_PATH): Modes {
  return fromToml(DEFAULT_MODES_TOML, harnessPath);
}

/**
 * Presets from `modes.toml`, created with the defaults when missing. A mode
 * the file leaves out, or a file that does not parse, keeps the default:
 * a typo must not start sessions with flags nobody asked for.
 */
export function loadModes(path: string, harnessPath = HARNESS_PATH): { modes: Modes; warning?: string } {
  const defaults = defaultModes(harnessPath);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, DEFAULT_MODES_TOML, { mode: 0o600 });
    return { modes: defaults };
  }
  try {
    return { modes: { ...defaults, ...fromToml(readFileSync(path, "utf8"), harnessPath, true) } };
  } catch (error) {
    return { modes: defaults, warning: `modes.toml: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function fromToml(text: string, harnessPath: string, partial = false): Modes {
  const doc = parse(text) as Record<string, { flags?: unknown }>;
  const modes: Partial<Modes> = {};
  for (const mode of ["full", "plain", "bare"] as const) {
    const flags = doc[mode]?.flags;
    if (flags === undefined && partial) continue;
    if (!Array.isArray(flags) || !flags.every((f) => typeof f === "string")) {
      throw new Error(`[${mode}] flags must be a list of strings`);
    }
    const args = flags.map((f) => f.replaceAll("{harness}", harnessPath));
    modes[mode] = { args, ephemeral: args.includes("--no-session") };
  }
  return modes as Modes;
}
