import { useCallback, useEffect, useMemo, useState } from "react";
import type { SessionMode } from "@pios/protocol";
import { useSettings } from "../settings.ts";
import { messageOf } from "../format.ts";
import { ChevronRightIcon, FolderIcon, FolderUpIcon } from "./icons.tsx";
import { ListRowButton, ModalCard, PickerHeader } from "./ui.tsx";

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
  // pios's own tools (ask_user) are on unless asked otherwise; Fresh is the
  // bare model, so it has none of them either.
  const [tools, setTools] = useState(true);
  const [fresh, setFresh] = useState(false);
  const mode: SessionMode = fresh ? "fresh" : tools ? "full" : "plain";
  const [path, setPath] = useState<string | null>(null);
  const sort = useSettings().directorySort;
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
      <p className="muted path">{path ?? "loading..."}</p>
      {error ? <p className="error">{error}</p> : null}

      <label className="row inline">
        <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
        {/* Trust loads project-local extensions and settings, which is code
            execution the user has to be able to decline. */}
        <span>Trust this directory (loads project extensions and settings)</span>
      </label>

      <label className="row inline">
        <input
          type="checkbox"
          checked={tools && !fresh}
          disabled={fresh}
          onChange={(e) => setTools(e.target.checked)}
        />
        <span>Agent tools (lets the agent ask you questions)</span>
      </label>

      <label className="row inline">
        <input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} />
        <span>Fresh (just the model: no AGENTS.md, extensions, skills or tools)</span>
      </label>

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
