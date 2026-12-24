import { useEffect, useRef } from "react";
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
