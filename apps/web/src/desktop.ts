import { useEffect, useRef, useState } from "react";
import type { SessionSummary } from "@pios/protocol";
import { shortenPath } from "./format.ts";

/**
 * What the desktop app's preload hands the page. Absent in a browser.
 *
 * Web Push has no push service inside Electron, so the desktop app notifies
 * from this open socket instead, and only while the app runs.
 */
export interface DesktopBridge {
  isDesktop: true;
  notify(title: string, body: string, sessionId: string): void;
  /** Called with the session a clicked notification names. Returns an unsubscribe. */
  onOpenSession(callback: (sessionId: string) => void): () => void;
  // Optional: an app older than the daemon serving this page lacks them.
  /** Where a new session can run, as `DesktopMachine`s. */
  machines?(): Promise<unknown>;
  /** Loads that machine's app in the window, with the new session sheet open. */
  runOn?(url: string): void;
  /** A pairing token, when this page is the app's own computer's daemon. */
  localPairingToken?(): Promise<unknown>;
}

/** A place a session can run, as the desktop app lists them. */
export interface DesktopMachine {
  url: string;
  name: string;
  /** This computer, whose daemon the app starts when it isn't running. */
  local: boolean;
  /** The machine this page belongs to. */
  current: boolean;
  /** Answered just now; this computer always counts, since picking starts it. */
  up: boolean;
}

/** The desktop app's list, checked: anything that doesn't read is left out. */
export function readMachines(value: unknown): DesktopMachine[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const m = (item ?? {}) as Record<string, unknown>;
    if (typeof m.url !== "string" || typeof m.name !== "string") return [];
    return [{ url: m.url, name: m.name, local: m.local === true, current: m.current === true, up: m.up !== false }];
  });
}

/** A machine that didn't answer says so, rather than failing after the pick. */
export function machineLabel(machine: DesktopMachine): string {
  return machine.up ? machine.name : `${machine.name} (off)`;
}

/** The desktop app's machines, once it answers; empty in a browser. */
export function useDesktopMachines(): DesktopMachine[] {
  const [machines, setMachines] = useState<DesktopMachine[]>([]);
  useEffect(() => {
    let live = true;
    desktopBridge()
      ?.machines?.()
      .then((value) => live && setMachines(readMachines(value)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return machines;
}

declare global {
  interface Window {
    piosDesktop?: DesktopBridge;
  }
}

export function desktopBridge(): DesktopBridge | null {
  return typeof window !== "undefined" && window.piosDesktop?.isDesktop ? window.piosDesktop : null;
}

type Seen = Pick<SessionSummary, "status" | "awaitingInput">;

export interface Alert {
  sessionId: string;
  title: string;
  body: string;
}

/**
 * The notifications a change in the session list is worth.
 *
 * Only transitions count: a session seen for the first time says nothing new,
 * so opening the app never floods the desktop with old work. A session the
 * user is looking at, in a focused window, is never announced.
 */
export function desktopAlerts(
  before: ReadonlyMap<string, Seen>,
  sessions: readonly SessionSummary[],
  watching: { activeId: string | null; focused: boolean },
): Alert[] {
  const alerts: Alert[] = [];
  for (const session of sessions) {
    const prev = before.get(session.sessionId);
    if (!prev) continue;
    if (watching.focused && watching.activeId === session.sessionId) continue;
    const body = change(prev, session);
    if (body) alerts.push({ sessionId: session.sessionId, title: titleOf(session), body });
  }
  return alerts;
}

function change(prev: Seen, next: Seen): string | null {
  if (next.awaitingInput && !prev.awaitingInput) return "is asking you";
  if (prev.status !== "running" || next.status === "running") return null;
  if (next.status === "crashed") return "stopped with an error";
  // A turn that ended on a question is announced as the question, above.
  return next.awaitingInput ? null : "finished";
}

function titleOf(session: SessionSummary): string {
  return session.name ?? session.preview ?? shortenPath(session.cwd);
}

/**
 * Notifies through the desktop app when a session finishes, fails or asks,
 * and opens the session a clicked notification names. Does nothing in a
 * browser, where the daemon's Web Push does this job.
 */
export function useDesktopNotifications(
  sessions: readonly SessionSummary[],
  activeId: string | null,
  onOpen: (sessionId: string) => void,
): void {
  const last = useRef<Map<string, Seen>>(new Map());
  const open = useRef(onOpen);
  open.current = onOpen;

  useEffect(() => {
    const bridge = desktopBridge();
    const next = new Map(sessions.map((s) => [s.sessionId, { status: s.status, awaitingInput: s.awaitingInput }]));
    if (bridge) {
      const focused = document.visibilityState === "visible" && document.hasFocus();
      for (const alert of desktopAlerts(last.current, sessions, { activeId, focused })) {
        bridge.notify(alert.title, alert.body, alert.sessionId);
      }
    }
    // Merged, not replaced: a session off the current page or search keeps
    // its last known state, so coming back to it is not a transition.
    for (const [id, seen] of next) last.current.set(id, seen);
  }, [sessions, activeId]);

  useEffect(() => desktopBridge()?.onOpenSession((id) => open.current(id)), []);
}
