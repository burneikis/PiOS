/**
 * Addresses the desktop app is handed: typed into its connect page, or opened
 * as a `pios://` link. Pure, so the rules are tested without Electron.
 */

/** The daemon's default port, as `pios-server` uses it. */
export const DEFAULT_PORT = 4111;

export function defaultMachineUrl(env: Record<string, string | undefined> = {}): string {
  const port = Number(env.PIOS_PORT);
  return `http://127.0.0.1:${Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT}/`;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host.toLowerCase());
}

export interface Destination {
  /** The machine's origin with a trailing slash: what the window loads from now on. */
  machineUrl: string;
  /** What to load once: the pairing link itself, or the machine's page. */
  load: string;
  /** Carries a pairing token in its fragment. */
  pairing: boolean;
}

/**
 * Reads a machine address or a pairing link, as `pios-server pair` prints it
 * or with its scheme swapped to `pios://` as the iOS app takes it.
 *
 * `pios://` means HTTPS, as on the phone, except on this machine's loopback,
 * where the daemon speaks plain HTTP. Anything but a web origin is refused.
 */
export function readDestination(text: string): Destination | null {
  let input = text.trim();
  if (!input) return null;
  if (/^pios:\/\//i.test(input)) {
    const rest = input.slice("pios://".length);
    const host = rest.split(/[/#?]/, 1)[0]?.replace(/:\d+$/, "") ?? "";
    input = `${isLoopback(host) ? "http" : "https"}://${rest}`;
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    // A bare host or host:port, typed by hand.
    const host = input.split(/[/#?]/, 1)[0]?.replace(/:\d+$/, "") ?? "";
    input = `${isLoopback(host) ? "http" : "https"}://${input}`;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname || url.username || url.password) return null;
  // Plain HTTP would carry the device token in the clear off this machine.
  if (url.protocol === "http:" && !isLoopback(url.hostname)) return null;
  // One name for this machine: the app's storage, pairing included, is per
  // origin, so localhost and 127.0.0.1 would otherwise be two machines.
  if (isLoopback(url.hostname)) url.hostname = "127.0.0.1";
  const pairing = new URLSearchParams(url.hash.slice(1)).has("pt");
  const machineUrl = `${url.origin}/`;
  return { machineUrl, load: pairing ? `${machineUrl}${url.hash}` : machineUrl, pairing };
}

/** Whether a navigation stays on the machine the window belongs to. */
export function sameOrigin(target: string, machineUrl: string): boolean {
  try {
    return new URL(target).origin === new URL(machineUrl).origin;
  } catch {
    return false;
  }
}

/** Only web links leave the app, so a page can't make the OS open anything else. */
export function isExternalWebLink(target: string): boolean {
  try {
    const { protocol } = new URL(target);
    return protocol === "https:" || protocol === "http:" || protocol === "mailto:";
  } catch {
    return false;
  }
}

/** The `pios://` link among a second launch's arguments, if any. */
export function linkInArgv(argv: readonly string[]): string | null {
  return argv.find((arg) => /^pios:\/\//i.test(arg)) ?? null;
}
