/**
 * What the desktop app keeps between runs, in a JSON file under Electron's
 * userData. Versioned like every persisted structure in PiOS; a file that
 * doesn't read is replaced by the defaults rather than stopping the app.
 */
import { isLoopback, readDestination } from "./links.ts";

export const SETTINGS_VERSION = 2;

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopSettings {
  v: typeof SETTINGS_VERSION;
  /** The machine the window loads: an origin with a trailing slash. */
  machineUrl: string;
  bounds: Bounds | null;
  maximized: boolean;
  /** A machine's app has loaded in the window at least once. */
  connected: boolean;
  /**
   * The machine off this computer last loaded, so a session can be started
   * there or here: the other half of the choice beside this computer.
   */
  remoteUrl: string | null;
}

export function defaultSettings(machineUrl: string): DesktopSettings {
  return { v: SETTINGS_VERSION, machineUrl, bounds: null, maximized: false, connected: false, remoteUrl: null };
}

/** The machine a loaded URL makes the remote one, if it is off this computer. */
export function remoteOf(machineUrl: string): string | null {
  try {
    return isLoopback(new URL(machineUrl).hostname) ? null : machineUrl;
  } catch {
    return null;
  }
}

export function parseSettings(raw: string | null, fallbackUrl: string): DesktopSettings {
  const fallback = defaultSettings(fallbackUrl);
  if (!raw) return fallback;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (!data || typeof data !== "object") return fallback;
  const value = data as Record<string, unknown>;
  // Version 1 had no remote machine; the one it loaded is it, if it is one.
  if (value.v !== SETTINGS_VERSION && value.v !== 1) return fallback;
  const destination = typeof value.machineUrl === "string" ? readDestination(value.machineUrl) : null;
  const machineUrl = destination?.machineUrl ?? fallbackUrl;
  const remote = typeof value.remoteUrl === "string" ? readDestination(value.remoteUrl) : null;
  return {
    v: SETTINGS_VERSION,
    machineUrl,
    bounds: isBounds(value.bounds) ? value.bounds : null,
    maximized: value.maximized === true,
    connected: value.connected === true,
    remoteUrl: value.v === 1 ? remoteOf(machineUrl) : (remote ? remoteOf(remote.machineUrl) : null),
  };
}

function isBounds(value: unknown): value is Bounds {
  if (!value || typeof value !== "object") return false;
  const b = value as Record<string, unknown>;
  return ["x", "y", "width", "height"].every((k) => Number.isFinite(b[k]));
}

/**
 * Saved bounds, if they still fall on a screen, so a window last seen on a
 * monitor that is gone doesn't open out of reach.
 */
export function visibleBounds(saved: Bounds | null, screens: readonly Bounds[]): Bounds | null {
  if (!saved || saved.width < 200 || saved.height < 200) return null;
  const onScreen = screens.some(
    (s) =>
      saved.x + 100 <= s.x + s.width &&
      saved.x + saved.width - 100 >= s.x &&
      saved.y >= s.y - 10 &&
      saved.y + 40 <= s.y + s.height,
  );
  return onScreen ? saved : null;
}

export interface MachineChoice {
  /** The machine's origin with a trailing slash. */
  url: string;
  name: string;
  /** This computer, whose daemon the app starts when nothing answers. */
  local: boolean;
}

/** Where a new session can run: this computer, and the remote machine if one has loaded. */
export function machineChoices(settings: DesktopSettings, localUrl: string, platform: string): MachineChoice[] {
  const here = { url: localUrl, name: platform === "darwin" ? "This Mac" : "This computer", local: true };
  if (!settings.remoteUrl) return [here];
  return [here, { url: settings.remoteUrl, name: machineName(settings.remoteUrl), local: false }];
}

/**
 * A host's first label names the machine: `pios-relay` of a workers.dev
 * relay, `box` of `box.tailnet.ts.net`. The rest would be cut off in a
 * two-way choice anyway. An address stays whole.
 */
export function machineName(url: string): string {
  const { hostname, host } = new URL(url);
  if (/^[\d.]+$/.test(hostname) || hostname.startsWith("[")) return host;
  return hostname.split(".")[0] || host;
}
