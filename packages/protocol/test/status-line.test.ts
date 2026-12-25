import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_STATUS_LINE,
  normaliseStatusLine,
  statusLineParts,
  untilReset,
  type UsageReport,
} from "../src/index.ts";

const now = Date.parse("2026-12-25T10:00:00Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

const usage: UsageReport = {
  windows: [
    { key: "session", label: "Current session (5h)", percent: 63.4, resetsAt: at(136) },
    { key: "weekly_all", label: "This week, all models", percent: 73, resetsAt: at(2 * 1440 + 600) },
  ],
  spend: null,
  fetchedAt: now,
};

const stats = { cost: 0.229, tokens: { total: 12_345 }, contextUsage: { tokens: 27_000, contextWindow: 1_000_000, percent: 2.7 } };

test("the default line reads like the pi-status footer", () => {
  const parts = statusLineParts(DEFAULT_STATUS_LINE, stats, usage, now);
  assert.deepEqual(
    parts.map((p) => p.text),
    ["$0.229", "2.7%/1.0M", "5h:63% ↺2h16m 7d:73% ↺2d10h"],
  );
  assert.equal(parts[2]!.tone, "warn", "usage is coloured by its highest percent");
});

test("only the picked parts show, and missing data drops a part", () => {
  assert.deepEqual(
    statusLineParts(["tokens", "weekly"], stats, usage, now).map((p) => p.text),
    ["12k tok", "7d:73%"],
  );
  assert.deepEqual(statusLineParts(DEFAULT_STATUS_LINE, null, null, now), []);
});

test("context and usage turn red near their limits", () => {
  const full = { contextUsage: { tokens: 950_000, contextWindow: 1_000_000, percent: 95 } };
  assert.equal(statusLineParts(["context"], full, null, now)[0]!.tone, "danger");
  const high = { ...usage, windows: [{ ...usage.windows[0]!, percent: 85 }] };
  assert.equal(statusLineParts(["session"], null, high, now)[0]!.tone, "danger");
});

test("a window past its reset reads as restarted", () => {
  const old = { ...usage, windows: [{ ...usage.windows[0]!, resetsAt: at(-5) }] };
  assert.deepEqual(
    statusLineParts(["session", "session_reset"], null, old, now).map((p) => p.text),
    ["5h:0%"],
  );
});

test("items are kept known, once each, in the line's order", () => {
  assert.deepEqual(normaliseStatusLine(["weekly", "cost", "nope", "cost"]), ["cost", "weekly"]);
  assert.equal(untilReset(at(45), now), "45m");
  assert.equal(untilReset(at(-1), now), null);
});
