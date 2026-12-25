import type { SessionStats } from "./commands.ts";
import type { UsageReport, UsageWindow } from "./http.ts";

/**
 * The parts of the status line under the composer, in the order they show.
 * Modelled on the pi-status footer: `$0.229  2.7%/1.0M  5h:63% ↺2h16m`.
 */
export const STATUS_LINE_ITEMS = [
  "cost",
  "tokens",
  "context",
  "session",
  "session_reset",
  "weekly",
  "weekly_reset",
] as const;

export type StatusLineItem = (typeof STATUS_LINE_ITEMS)[number];

/** What a machine shows until someone picks: everything but tokens. */
export const DEFAULT_STATUS_LINE: StatusLineItem[] = [
  "cost",
  "context",
  "session",
  "session_reset",
  "weekly",
  "weekly_reset",
];

export const STATUS_LINE_LABELS: Record<StatusLineItem, string> = {
  cost: "Session cost",
  tokens: "Tokens used",
  context: "Context used",
  session: "5-hour usage",
  session_reset: "5-hour reset",
  weekly: "Weekly usage",
  weekly_reset: "Weekly reset",
};

export function isStatusLineItem(value: unknown): value is StatusLineItem {
  return STATUS_LINE_ITEMS.includes(value as StatusLineItem);
}

/** Known items only, each once, in the line's own order. */
export function normaliseStatusLine(items: readonly unknown[]): StatusLineItem[] {
  return STATUS_LINE_ITEMS.filter((item) => items.includes(item));
}

/** How a part is coloured: plain, worth a look, or close to the limit. */
export type StatusLineTone = "plain" | "warn" | "danger";

/** One group of the line; the apps put two spaces between groups. */
export interface StatusLinePart {
  text: string;
  tone: StatusLineTone;
}

/**
 * The status line's text, grouped as pi-status draws it: cost, then context,
 * then plan usage as one group coloured by its highest percent. Parts with
 * nothing to show yet are left out.
 */
export function statusLineParts(
  items: readonly StatusLineItem[],
  stats: SessionStats | null,
  usage: UsageReport | null,
  now = Date.now(),
): StatusLinePart[] {
  const parts: StatusLinePart[] = [];
  const shows = (item: StatusLineItem) => items.includes(item);

  if (shows("cost") && stats?.cost !== undefined) parts.push({ text: `$${stats.cost.toFixed(3)}`, tone: "plain" });
  if (shows("tokens") && stats?.tokens?.total !== undefined) {
    parts.push({ text: `${compact(stats.tokens.total)} tok`, tone: "plain" });
  }
  const context = stats?.contextUsage;
  if (shows("context") && context?.contextWindow) {
    const percent = context.percent;
    parts.push({
      text: `${percent == null ? "?" : percent.toFixed(1)}%/${compact(context.contextWindow)}`,
      tone: percent != null && percent > 90 ? "danger" : percent != null && percent > 70 ? "warn" : "plain",
    });
  }

  const usageTexts: string[] = [];
  let worst = 0;
  const windowPart = (key: string, label: string, percentItem: StatusLineItem, resetItem: StatusLineItem) => {
    const window = readWindow(usage, key, now);
    if (!window) return;
    if (shows(percentItem)) {
      const percent = Math.floor(window.percent);
      worst = Math.max(worst, percent);
      usageTexts.push(`${label}:${percent}%`);
    }
    if (shows(resetItem) && window.resetsAt) {
      const left = untilReset(window.resetsAt, now);
      if (left) usageTexts.push(`↺${left}`);
    }
  };
  windowPart("session", "5h", "session", "session_reset");
  windowPart("weekly_all", "7d", "weekly", "weekly_reset");
  if (usageTexts.length) {
    parts.push({ text: usageTexts.join(" "), tone: worst >= 80 ? "danger" : worst >= 50 ? "warn" : "plain" });
  }
  return parts;
}

/** A window past its reset has restarted: near zero until read again. */
function readWindow(usage: UsageReport | null, key: string, now: number): UsageWindow | null {
  const window = usage?.windows.find((w) => w.key === key);
  if (!window) return null;
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (Number.isFinite(resetsAt) && resetsAt <= now) return { ...window, percent: 0, resetsAt: null };
  return window;
}

/** "2h16m" or "2d10h", as pi-status writes it. */
export function untilReset(iso: string, now = Date.now()): string | null {
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes % 60}m`;
  return `${minutes % 60}m`;
}

function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}
