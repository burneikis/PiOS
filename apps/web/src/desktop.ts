import { useEffect, useRef } from "react";
import type { Pilot, Project } from "@pios/client-core";
import type { SessionSummary, SubSession } from "@pios/protocol";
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

function windowFocused(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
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
  /** Sessions a chat speaks for: it says itself what came of them. */
  spokenFor: (sessionId: string) => boolean = () => false,
): Alert[] {
  const alerts: Alert[] = [];
  for (const session of sessions) {
    const prev = before.get(session.sessionId);
    if (!prev || spokenFor(session.sessionId)) continue;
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

/** The daemon's two reports of one ending can arrive either way round. */
const JUST_ENDED_MS = 5_000;

/** Whether pilot or a project's chat started this session and still owes the user word of it. */
export function pilotSpeaksFor(
  sessionId: string,
  chatIds: readonly string[],
  subs: readonly SubSession[],
  now = Date.now(),
): boolean {
  const sub = subs.find((s) => s.sessionId === sessionId);
  if (!sub || !chatIds.includes(sub.parentId)) return false;
  return sub.status === "running" || now - (sub.endedAt ?? 0) < JUST_ENDED_MS;
}

/**
 * What pilot or a project's chat has to announce, given when its last announced alert was. The
 * daemon words it, so a push and this say the same thing. What was there on
 * arrival is old: only what comes after it is announced.
 */
export function pilotAlert(pilot: Pick<Pilot, "alert" | "live">, last: number | null): { text?: string; at: number | null } {
  if (!pilot.live) return { at: last };
  const at = Math.max(last ?? 0, pilot.alert?.at ?? 0);
  return { text: last !== null && at > last ? pilot.alert!.text : undefined, at };
}

/**
 * Notifies through the desktop app when a session finishes, fails or asks,
 * and opens the session a clicked notification names. Does nothing in a
 * browser, where the daemon's Web Push does this job.
 */
export function useDesktopNotifications(
  sessions: readonly SessionSummary[],
  pilot: Pilot | null,
  projects: readonly Project[],
  subs: readonly SubSession[],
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
      const focused = windowFocused();
      for (const alert of desktopAlerts(last.current, sessions, { activeId, focused }, (id) =>
        pilotSpeaksFor(id, [...(pilot ? [pilot.sessionId] : []), ...projects.map((p) => p.projectId)], subs),
      )) {
        bridge.notify(alert.title, alert.body, alert.sessionId);
      }
    }
    // Merged, not replaced: a session off the current page or search keeps
    // its last known state, so coming back to it is not a transition.
    for (const [id, seen] of next) last.current.set(id, seen);
  }, [sessions, activeId]);

  const announced = useRef(new Map<string, number | null>());
  useEffect(() => {
    const focused = windowFocused();
    const chats = [...(pilot ? [{ ...pilot, name: "pilot" }] : []), ...projects.map((p) => ({ ...p, sessionId: p.projectId }))];
    for (const chat of chats) {
      const { text, at } = pilotAlert(chat, announced.current.get(chat.sessionId) ?? null);
      announced.current.set(chat.sessionId, at);
      if (text && !(focused && activeId === chat.sessionId)) desktopBridge()?.notify(chat.name, text, chat.sessionId);
    }
  }, [pilot, projects, activeId]);

  useEffect(() => desktopBridge()?.onOpenSession((id) => open.current(id)), []);
}
