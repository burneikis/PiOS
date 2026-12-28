import type { Pilot } from "@pios/client-core";
import type { SessionSummary } from "@pios/protocol";
import { useState } from "react";
import { browserStorage } from "./storage.ts";

/** The two ways of using the app: your sessions, or pilot, which runs them for you. */
export type AppMode = "sessions" | "pilot";

/** Pilot's own screens. */
export type PilotTab = "chat" | "projects" | "tasks" | "todos";

const modeKey = (machineId: string) => `pios.app-mode.${machineId}`;

/** Remembered per machine, except that a launch from a notification goes where that points. */
export function useAppMode(machineId: string, linked: boolean): [AppMode, (mode: AppMode) => void] {
  const [mode, setModeState] = useState<AppMode>(() =>
    !linked && browserStorage.get(modeKey(machineId)) === "pilot" ? "pilot" : "sessions",
  );
  const setMode = (next: AppMode) => {
    browserStorage.set(modeKey(machineId), next);
    setModeState(next);
  };
  return [mode, setMode];
}

/** Whether pilot, or a project's chat, has something the user has not seen: an answer that came back, or a question. */
export function pilotHasNews(pilot: Pick<Pilot, "session">, unseen: boolean): boolean {
  const { status, awaitingInput } = pilot.session;
  return awaitingInput || (unseen && status !== "running");
}

export interface PilotGroups {
  waiting: SessionSummary[];
  running: SessionSummary[];
  finished: SessionSummary[];
}

/** What pilot's sidebar lists: only sessions that want something, move, or have news. */
export function pilotGroups(
  sessions: readonly SessionSummary[],
  unseen: (session: SessionSummary) => boolean,
): PilotGroups {
  const groups: PilotGroups = { waiting: [], running: [], finished: [] };
  for (const session of [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (session.awaitingInput && session.status !== "cold") groups.waiting.push(session);
    else if (session.status === "running") groups.running.push(session);
    else if (unseen(session)) groups.finished.push(session);
  }
  return groups;
}

/** One line for the pilot row: what there is, not what there isn't. */
export function pilotLine(groups: PilotGroups): string {
  const parts = [
    groups.waiting.length ? `${groups.waiting.length} waiting on you` : "",
    groups.running.length ? `${groups.running.length} running` : "",
    groups.finished.length ? `${groups.finished.length} finished` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "nothing running";
}

const GAP_MS = 5 * 60_000;

/** "8 minutes later", between two messages far enough apart that the pause says something. */
export function gapText(before: number | undefined, after: number | undefined): string | null {
  if (before === undefined || after === undefined || after - before < GAP_MS) return null;
  const minutes = Math.round((after - before) / 60_000);
  if (minutes < 60) return `${minutes} minutes later`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? "an hour later" : `${hours} hours later`;
  const days = Math.round(hours / 24);
  return days === 1 ? "a day later" : `${days} days later`;
}
