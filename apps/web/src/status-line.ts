import {
  DEFAULT_STATUS_LINE,
  normaliseStatusLine,
  type StatusLineItem,
  type UsageReport,
} from "@pios/protocol";
import { useEffect, useState } from "react";
import { fetchDaemonSettings, saveDaemonSettings } from "./session-modes.ts";
import { fetchUsage } from "./usage.ts";

/**
 * The machine's status line choice and its plan usage, shared by every chat
 * and the settings page: one fetch per machine, and a change in settings
 * reaches an open chat at once.
 */
interface MachineStatus {
  items: StatusLineItem[];
  usage: UsageReport | null;
  usageAt: number;
  loadingItems: boolean;
  loadingUsage: boolean;
  listeners: Set<() => void>;
}

const machines = new Map<string, MachineStatus>();

// The daemon caches the endpoint for five minutes, so asking more often only
// rereads that cache; once a minute keeps the reset countdown moving.
const USAGE_EVERY_MS = 60_000;

function machine(base: string): MachineStatus {
  let entry = machines.get(base);
  if (!entry) {
    entry = {
      items: DEFAULT_STATUS_LINE,
      usage: null,
      usageAt: 0,
      loadingItems: false,
      loadingUsage: false,
      listeners: new Set(),
    };
    machines.set(base, entry);
  }
  return entry;
}

function changed(entry: MachineStatus): void {
  for (const listener of entry.listeners) listener();
}

function loadItems(base: string, token: string): void {
  const entry = machine(base);
  if (entry.loadingItems) return;
  entry.loadingItems = true;
  fetchDaemonSettings(base, token)
    .then((settings) => {
      // An older daemon has no status line setting: it shows the default.
      entry.items = Array.isArray(settings.statusLine) ? normaliseStatusLine(settings.statusLine) : DEFAULT_STATUS_LINE;
      changed(entry);
    })
    .catch(() => {
      entry.loadingItems = false;
    });
}

function loadUsage(base: string, token: string, force: boolean): void {
  const entry = machine(base);
  if (entry.loadingUsage) return;
  if (!force && Date.now() - entry.usageAt < USAGE_EVERY_MS) return;
  entry.loadingUsage = true;
  fetchUsage(base, token)
    .then((usage) => {
      entry.usage = usage;
      entry.usageAt = Date.now();
      changed(entry);
    })
    .catch(() => {})
    .finally(() => {
      entry.loadingUsage = false;
    });
}

function useMachineStatus(base: string | null): MachineStatus | null {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!base) return;
    const entry = machine(base);
    const listener = () => bump((n) => n + 1);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }, [base]);
  return base ? machine(base) : null;
}

/** The parts the machine shows, read once per machine. */
export function useStatusLineItems(base: string | null, token: string): StatusLineItem[] {
  const entry = useMachineStatus(base);
  useEffect(() => {
    if (base) loadItems(base, token);
  }, [base, token]);
  return entry?.items ?? DEFAULT_STATUS_LINE;
}

/**
 * Plan usage, asked for when a chat opens, when its turn ends (when usage
 * moves), and once a minute while one is on screen.
 */
export function usePlanUsage(base: string | null, token: string, turnKey: unknown): UsageReport | null {
  const entry = useMachineStatus(base);
  useEffect(() => {
    if (!base) return;
    loadUsage(base, token, false);
    const timer = setInterval(() => loadUsage(base, token, false), USAGE_EVERY_MS);
    return () => clearInterval(timer);
  }, [base, token]);
  useEffect(() => {
    if (base) loadUsage(base, token, true);
  }, [base, token, turnKey]);
  return entry?.usage ?? null;
}

/** Saves the machine's choice; every open chat redraws at once. */
export async function saveStatusLineItems(base: string, token: string, items: StatusLineItem[]): Promise<void> {
  const entry = machine(base);
  const before = entry.items;
  entry.items = normaliseStatusLine(items);
  changed(entry);
  try {
    const saved = await saveDaemonSettings(base, token, { statusLine: entry.items });
    entry.items = normaliseStatusLine(saved.statusLine ?? entry.items);
  } catch (error) {
    entry.items = before;
    throw error;
  } finally {
    changed(entry);
  }
}
