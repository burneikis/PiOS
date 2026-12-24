/**
 * What the desktop app keeps between runs, in a JSON file under Electron's
 * userData. Versioned like every persisted structure in PiOS; a file that
 * doesn't read is replaced by the defaults rather than stopping the app.
 */
import { readDestination } from "./links.ts";

export const SETTINGS_VERSION = 1;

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
}

export function defaultSettings(machineUrl: string): DesktopSettings {
  return { v: SETTINGS_VERSION, machineUrl, bounds: null, maximized: false, connected: false };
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
  if (value.v !== SETTINGS_VERSION) return fallback;
  const destination = typeof value.machineUrl === "string" ? readDestination(value.machineUrl) : null;
  return {
    v: SETTINGS_VERSION,
    machineUrl: destination?.machineUrl ?? fallbackUrl,
    bounds: isBounds(value.bounds) ? value.bounds : null,
    maximized: value.maximized === true,
    connected: value.connected === true,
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
