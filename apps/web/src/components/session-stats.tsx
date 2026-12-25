import type { SessionStats } from "@pios/protocol";
import { compactCount } from "../format.ts";

/** Null until pi knows the window, and again until a post-compaction reply. */
export function contextLine(stats: SessionStats): string | null {
  const usage = stats.contextUsage;
  if (!usage || usage.tokens == null) return null;
  const window = usage.contextWindow;
  const percent = usage.percent;
  const of = window ? ` of ${compactCount(window)}` : "";
  return `context ${compactCount(usage.tokens)}${of}${percent == null ? "" : ` (${Math.round(percent)}%)`}`;
}

export function cost(amount: number): string {
  // Sub-cent turns are the common case, so two decimals would read as free.
  const digits = amount > 0 && amount < 0.01 ? 4 : 2;
  return `$${amount.toFixed(digits)}`;
}
