/**
 * Keeps a string's own reading order inside a right-to-left box.
 *
 * Truncating a path from the front needs `direction: rtl`, which also moves a
 * trailing `/` to the head: "tmp/" renders as "/tmp". The isolate marks the
 * text as one left-to-right run without changing where the ellipsis lands.
 */
export function isolate(text: string): string {
  return `\u2066${text}\u2069`;
}

/** The last segment of a path; callers show the full path elsewhere. */
export function basename(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/** Home prefix as `~`: the leading `/home/<user>` is noise on a phone. */
export function collapseHome(path: string): string {
  return path.replace(/^\/(?:home|Users)\/[^/]+/, "~");
}

/**
 * What to call a session on screen.
 *
 * A name that is really an id says nothing a person picked, so the directory
 * wins: old sessions were already born with id-shaped names and the fallback
 * has to be defensive about them.
 */
export function sessionTitle(
  name: string | undefined,
  cwd: string | undefined,
): { text: string; path: boolean } {
  if (name && !looksGenerated(name)) return { text: name, path: false };
  if (cwd) return { text: collapseHome(cwd), path: true };
  return { text: "New session", path: false };
}

/** A uuid, or a bare run of hex long enough that nobody typed it. */
function looksGenerated(name: string): boolean {
  const text = name.trim();
  if (/\s/.test(text)) return false;
  return /^[0-9a-f-]{8,}$/i.test(text) && /[0-9]/.test(text);
}

export function shortenPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length <= 2 ? path : `.../${parts.slice(-2).join("/")}`;
}

/** Today as a clock time, otherwise a day count: precision decays with age. */
export function relativeTime(at: number): string {
  const days = Math.floor((Date.now() - at) / 86_400_000);
  if (days === 0)
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (days === 1) return "yesterday";
  return `${days}d ago`;
}

/** Where a session another one started works. A folder made for one task has no name worth reading. */
export function folderOf(session: { cwd?: string; scratch?: boolean }): string | undefined {
  if (session.scratch) return "scratch folder";
  return session.cwd ? basename(session.cwd) : undefined;
}

/** The time today, the date before that: when something ended, looked back on over a week. */
export function dayOrTime(at: number, now = Date.now()): string {
  const when = new Date(at);
  return when.toDateString() === new Date(now).toDateString()
    ? when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : when.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const BYTE_UNITS = ["B", "KB", "MB", "GB"];
/** From here a value would print as "1024", which reads better as the next unit. */
const UNIT_ROLLOVER = 1023.5;
/** Below this one decimal still fits; from it, "10.0" would be noise. */
const ONE_DECIMAL_BELOW = 9.95;

/** 1536 as `1.5 KB`: one decimal while it still says something. */
export function byteSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= UNIT_ROLLOVER && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit > 0 && value < ONE_DECIMAL_BELOW ? 1 : 0;
  return `${value.toFixed(digits)} ${BYTE_UNITS[unit]}`;
}

/** 1234 as `1.2k`: token counts are read at a glance, not to the unit. */
export function compactCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}
