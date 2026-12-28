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
  if (items.includes("cost") && stats?.cost !== undefined) parts.push({ text: `$${stats.cost.toFixed(3)}`, tone: "plain" });
  if (items.includes("tokens") && stats?.tokens?.total !== undefined) {
    parts.push({ text: `${compact(stats.tokens.total)} tok`, tone: "plain" });
  }
  const context = items.includes("context") ? contextPart(stats?.contextUsage) : null;
  if (context) parts.push(context);
  const plan = planUsagePart(items, usage, now);
  if (plan) parts.push(plan);
  return parts;
}

function contextPart(context: SessionStats["contextUsage"]): StatusLinePart | null {
  if (!context?.contextWindow) return null;
  const { percent } = context;
  return {
    text: `${percent == null ? "?" : percent.toFixed(1)}%/${compact(context.contextWindow)}`,
    tone: contextTone(percent ?? 0),
  };
}

function contextTone(percent: number): StatusLineTone {
  if (percent > 90) return "danger";
  return percent > 70 ? "warn" : "plain";
}

const PLAN_WINDOWS = [
  { key: "session", label: "5h", percentItem: "session", resetItem: "session_reset" },
  { key: "weekly_all", label: "7d", percentItem: "weekly", resetItem: "weekly_reset" },
] as const;

function planUsagePart(items: readonly StatusLineItem[], usage: UsageReport | null, now: number): StatusLinePart | null {
  const texts: string[] = [];
  let highest = 0;
  for (const { key, label, percentItem, resetItem } of PLAN_WINDOWS) {
    const window = readWindow(usage, key, now);
    if (!window) continue;
    if (items.includes(percentItem)) {
      const percent = Math.floor(window.percent);
      highest = Math.max(highest, percent);
      texts.push(`${label}:${percent}%`);
    }
    const left = items.includes(resetItem) && window.resetsAt ? untilReset(window.resetsAt, now) : null;
    if (left) texts.push(`↺${left}`);
  }
  return texts.length ? { text: texts.join(" "), tone: planTone(highest) } : null;
}

function planTone(percent: number): StatusLineTone {
  if (percent >= 80) return "danger";
  return percent >= 50 ? "warn" : "plain";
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
