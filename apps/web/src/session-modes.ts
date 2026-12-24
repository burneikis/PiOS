import type { DaemonSettings, SessionMode } from "@pios/protocol";

/** The three ways a session can start, lightest first, as the row shows them. */
export const SESSION_MODES: { mode: SessionMode; label: string; blurb: string }[] = [
  { mode: "bare", label: "Bare", blurb: "Just the model. No AGENTS.md, extensions, skills or tools." },
  { mode: "plain", label: "Normal", blurb: "Your pi setup as usual: AGENTS.md, extensions, skills and tools." },
  { mode: "full", label: "Full", blurb: "Your pi setup plus pios tools, so the agent can ask you questions." },
];

export function modeBlurb(mode: SessionMode): string {
  return SESSION_MODES.find((m) => m.mode === mode)?.blurb ?? "";
}

/** What a machine that never answered starts in: Normal, as the daemon does. */
export const FALLBACK_MODE: SessionMode = "plain";

export async function fetchDaemonSettings(baseUrl: string, token: string): Promise<DaemonSettings> {
  const response = await fetch(new URL("/settings", baseUrl), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`settings failed (${response.status})`);
  return ((await response.json()) as { settings: DaemonSettings }).settings;
}

export async function saveDaemonSettings(
  baseUrl: string,
  token: string,
  patch: Partial<DaemonSettings>,
): Promise<DaemonSettings> {
  const response = await fetch(new URL("/settings", baseUrl), {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!response.ok) throw new Error(`saving settings failed (${response.status})`);
  return ((await response.json()) as { settings: DaemonSettings }).settings;
}
