import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionMode } from "@pios/protocol";
import { useSettings } from "../settings.ts";
import { messageOf } from "../format.ts";
import { ChevronRightIcon, FolderIcon, FolderUpIcon } from "./icons.tsx";
import { ModeRow } from "./mode-row.tsx";
import { FALLBACK_MODE, fetchDaemonSettings, modeBlurb } from "../session-modes.ts";
import { ListRowButton, ModalCard, PickerHeader, SkeletonText } from "./ui.tsx";
import { desktopBridge, machineLabel, useDesktopMachines } from "../desktop.ts";

interface Listing {
  root: string;
  path: string;
  name: string;
  parent: string | null;
  /** Server-ordered: most recent pi session first, then alphabetical. */
  entries: { name: string; path: string; lastSessionAt: number | null }[];
}

/** Browses the daemon's home directory to pick a session cwd. */
export function DirectoryPicker({ baseUrl, token, startPath, onPick, onCancel }: {
  baseUrl: string;
  token: string;
  /** Where to open the browser; the current session's cwd when there is one. */
  startPath?: string | null;
  onPick: (path: string, trustProject: boolean, mode: SessionMode) => void;
  onCancel: () => void;
}) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Checked by default: a session without project extensions and settings is
  // not what someone picking their own project directory expects.
  const [trust, setTrust] = useState(true);
  // Starts on the machine's default, set in Settings and shared by every
  // device; a pick here is for this session alone.
  const [mode, setMode] = useState<SessionMode>(FALLBACK_MODE);
  // A ref: the answer is awaited by an effect that never sees a later render.
  const picked = useRef(false);
  const [path, setPath] = useState<string | null>(null);
  const sort = useSettings().directorySort;
  // In the desktop app: this computer, or the machine that stays on.
  const machines = useDesktopMachines();
  const here = machines.find((m) => m.current);
  // The server orders by recency; alphabetical is a re-sort here, so switching
  // the preference does not cost a round trip.
  const entries = useMemo(() => {
    const list = listing?.entries ?? [];
    if (sort !== "alphabetical") return list;
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [listing, sort]);

  const load = useCallback(
    async (target: string | null, fallbackToRoot = false): Promise<void> => {
      setError(null);
      const url = new URL("/dirs", baseUrl);
      if (target) url.searchParams.set("path", target);
      try {
        const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
        if (!response.ok) throw new Error(`listing failed (${response.status})`);
        const next = (await response.json()) as Listing;
        setListing(next);
        setPath(next.path);
      } catch (cause) {
        // A session cwd outside the daemon's home is not browsable; the root
        // listing is still better than an empty picker.
        if (fallbackToRoot) return await load(null);
        setError(messageOf(cause));
      }
    },
    [baseUrl, token],
  );

  useEffect(() => {
    void load(startPath ?? null, startPath != null);
  }, [load, startPath]);

  useEffect(() => {
    let live = true;
    fetchDaemonSettings(baseUrl, token)
      // A pick made before the answer came is the one that counts.
      .then((settings) => live && !picked.current && setMode(settings.defaultMode))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [baseUrl, token]);

  return (
    <ModalCard className="picker">
      <PickerHeader
        title="New session"
        onCancel={onCancel}
        action={
          <button type="button" disabled={!path} onClick={() => path && onPick(path, trust, mode)}>
            Start here
          </button>
        }
      />
      {machines.length > 1 ? (
        <>
          {/* Another machine's app keeps its own pairing and directories, so
              picking it loads that app, with this sheet open there. */}
          <div className="mode-row" role="radiogroup" aria-label="Run on">
            {machines.map((m) => (
              <button
                key={m.url}
                type="button"
                role="radio"
                aria-checked={m.current}
                className={m.current ? "on" : undefined}
                onClick={() => !m.current && desktopBridge()?.runOn?.(m.url)}
              >
                <span className="line">{machineLabel(m)}</span>
              </button>
            ))}
          </div>
          {here?.local ? (
            <p className="muted mode-blurb">Runs on this computer, and stops while it sleeps or the app is closed.</p>
          ) : null}
        </>
      ) : null}
      <p className="muted path">{path ?? <SkeletonText width="40%" />}</p>
      {error ? <p className="error">{error}</p> : null}

      <label className="row inline">
        <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
        {/* Trust loads project-local extensions and settings, which is code
            execution the user has to be able to decline. */}
        <span>Trust this directory (loads project extensions and settings)</span>
      </label>

      <ModeRow
        label="Session mode"
        value={mode}
        onChange={(next) => {
          picked.current = true;
          setMode(next);
        }}
      />
      <p className="muted mode-blurb">{modeBlurb(mode)}</p>

      <ul className="dirlist scroll-y">
        {listing?.parent ? (
          <li>
            <ListRowButton icon={<FolderUpIcon />} onClick={() => void load(listing.parent)}>
              <span className="name line">../</span>
            </ListRowButton>
          </li>
        ) : null}
        {entries.map((entry) => (
          <li key={entry.path}>
            <ListRowButton
              icon={<FolderIcon />}
              trailing={<ChevronRightIcon />}
              onClick={() => void load(entry.path)}
            >
              <span className="name line">{entry.name}</span>
            </ListRowButton>
          </li>
        ))}
      </ul>
    </ModalCard>
  );
}
