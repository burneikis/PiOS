import { lazy, Suspense, useEffect, useRef, useState, type ComponentProps } from "react";
import type { TextFile } from "@pios/protocol";
import { accessKey, uploadFile, type FileAccess } from "../files.ts";
import {
  dropDraft,
  isHiddenPath,
  loadDraft,
  loadShowDotfiles,
  loadTextFile,
  loadTree,
  loadWrapLines,
  saveDraft,
  saveShowDotfiles,
  saveWrapLines,
  saveTextFile,
  searchFiles,
  type TreeListing,
} from "../file-edit.ts";
import { basename, isolate, messageOf } from "../format.ts";
import { isComputer, useSettings } from "../settings.ts";
import type { CodeEditor as Editor, EditorHandle } from "./code-editor.tsx";
import {
  ChevronLeftIcon,
  CloseIcon,
  DownloadIcon,
  FileIcon,
  FolderIcon,
  RedoIcon,
  UndoIcon,
  UploadIcon,
  WrapIcon,
} from "./icons.tsx";
import { SaveSheet } from "./save-sheet.tsx";
import { ListRowButton, SearchField, SkeletonLines } from "./ui.tsx";
import type { VimHost } from "./vim.ts";

const CodeEditor = lazy(() =>
  import("./code-editor.tsx").then((module) => ({ default: module.CodeEditor })),
);

const VimEditor = lazy(async () => {
  const [{ CodeEditor }, { vimKeys }] = await Promise.all([import("./code-editor.tsx"), import("./vim.ts")]);
  return {
    default: function VimEditor({ host, ...editor }: ComponentProps<typeof Editor> & { host: { current: VimHost } }) {
      // One extension for the editor's life: a new one would rebuild it.
      const [keys] = useState(() => vimKeys(host));
      return <CodeEditor {...editor} keys={keys} />;
    },
  };
});

const REFUSALS: Record<NonNullable<TextFile["reason"]>, string> = {
  too_large: "Too large to edit. Showing the start of the file.",
  binary: "Not a text file. Showing the start of it as text.",
  long_lines: "Lines are too long to edit. Showing the start of the file.",
};

/**
 * Reading and editing a file in the session's directory.
 *
 * Full screen rather than a sheet: the software keyboard takes most of a
 * phone, and an editor squeezed into what is left is not one.
 */
export function FileView({ access, cwd, path, onOpen, onClose }: {
  access: FileAccess;
  /** Session directory, so paths are shown and stored relative to it. */
  cwd: string;
  /** Null shows the picker. */
  path: string | null;
  onOpen: (path: string | null) => void;
  onClose: () => void;
}) {
  if (!path) {
    return (
      <FilePicker
        access={access}
        onPick={(picked) => onOpen(relativeTo(cwd, picked))}
        onClose={onClose}
      />
    );
  }
  return (
    <FileEditor
      access={access}
      path={path}
      onBrowse={() => onOpen(null)}
      onClose={onClose}
    />
  );
}

/** Fuzzy search when there is a query, the directory tree when there is not. */
function FilePicker({ access, onPick, onClose }: {
  access: FileAccess;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<string[]>([]);
  const [listing, setListing] = useState<TreeListing | null>(null);
  const [dir, setDir] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [showDotfiles, setShowDotfiles] = useState(loadShowDotfiles);
  const [savingToDevice, setSavingToDevice] = useState<string | null>(null);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const at = useRef(access);
  at.current = access;
  const key = accessKey(access);

  async function upload(picked: FileList | null) {
    const target = listing?.path;
    const chosen = Array.from(picked ?? []);
    if (!target || chosen.length === 0) return;
    setError(null);
    const landed: string[] = [];
    for (const [index, file] of chosen.entries()) {
      setUploadNote(`Uploading ${index + 1} of ${chosen.length}\u2026`);
      try {
        landed.push(basename((await uploadFile(at.current, file, target)).path));
      } catch (cause) {
        setError(`${file.name} was not uploaded: ${messageOf(cause)}`);
      }
    }
    // A renamed file is only noticed if it is named.
    setUploadNote(landed.length > 0 ? `Uploaded ${landed.join(", ")}` : null);
    setReloads((n) => n + 1);
  }

  function rememberShowDotfiles(show: boolean) {
    saveShowDotfiles(show);
    setShowDotfiles(show);
  }

  const shown = (path: string) => showDotfiles || !isHiddenPath(path);

  useEffect(() => {
    if (!query.trim()) return;
    let live = true;
    // The daemon caches its index, so a keystroke is cheap; a debounce would
    // cost more in perceived lag than it saves in requests.
    void searchFiles(at.current, query)
      .then((files) => live && setMatches(files))
      .catch(() => live && setError("Search unavailable."));
    return () => {
      live = false;
    };
  }, [key, query]);

  useEffect(() => {
    let live = true;
    void loadTree(at.current, dir)
      .then((next) => live && setListing(next))
      .catch(() => live && setError("This directory could not be read."));
    return () => {
      live = false;
    };
  }, [key, dir, reloads]);

  const browsing = !query.trim();
  // At the top it is the project; below it, the path inside the project.
  const here = listing ? (listing.parent ? relativeTo(listing.root, listing.path) : listing.name) : null;
  return (
    <section className="subview file-view">
      <header className="subview-head">
        <button type="button" className="ghost icon" aria-label="back to chat" onClick={onClose}>
          <ChevronLeftIcon />
        </button>
        <h2 className="line tail">{here ? isolate(here) : "Files"}</h2>
        <label className="check">
          <input
            type="checkbox"
            checked={showDotfiles}
            onChange={(event) => rememberShowDotfiles(event.target.checked)}
          />
          Show hidden
        </label>
        {browsing && listing ? (
          <label className="attach ghost icon" title="Upload to this folder" aria-label="upload to this folder">
            <input
              type="file"
              multiple
              onChange={(event) => {
                void upload(event.target.files);
                event.target.value = "";
              }}
            />
            <UploadIcon />
          </label>
        ) : null}
      </header>

      <SearchField value={query} placeholder="Search files" onChange={setQuery} />
      {error ? <p className="banner error">{error}</p> : null}
      {uploadNote ? <p className="banner">{uploadNote}</p> : null}

      <div className="scroll-y file-list">
        {browsing ? (
          <>
            {listing?.parent ? (
              <ListRowButton icon={<FolderIcon />} onClick={() => setDir(listing.parent!)}>
                ..
              </ListRowButton>
            ) : null}
            {listing?.entries
              .filter((entry) => shown(entry.name))
              .map((entry) => (
                <ListRowButton
                  key={entry.path}
                  icon={entry.dir ? <FolderIcon /> : <FileIcon />}
                  onClick={() => (entry.dir ? setDir(entry.path) : onPick(entry.path))}
                  onLongPress={entry.dir ? undefined : () => setSavingToDevice(entry.path)}
                >
                  {isolate(entry.name)}
                </ListRowButton>
              ))}
          </>
        ) : (
          matches.filter(shown).map((match) => (
            <ListRowButton
              key={match}
              icon={<FileIcon />}
              onClick={() => onPick(match)}
              onLongPress={() => setSavingToDevice(match)}
            >
              {isolate(match)}
            </ListRowButton>
          ))
        )}
      </div>

      {savingToDevice ? (
        <SaveSheet access={access} path={savingToDevice} onClose={() => setSavingToDevice(null)} />
      ) : null}
    </section>
  );
}

type Conflict = { etag: string };

function FileEditor({ access, path, onBrowse, onClose }: {
  access: FileAccess;
  path: string;
  onBrowse: () => void;
  onClose: () => void;
}) {
  const [file, setFile] = useState<TextFile | null>(null);
  const [text, setText] = useState("");
  const [dirty, setDirty] = useState(false);
  const [editing, setEditing] = useState(false);
  const [restored, setRestored] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [wrap, setWrap] = useState(loadWrapLines);
  const [savingToDevice, setSavingToDevice] = useState(false);
  const handle = useRef<EditorHandle | null>(null);
  const latest = useRef(text);
  latest.current = text;
  const at = useRef(access);
  at.current = access;
  const key = accessKey(access);
  const vim = useSettings().vimKeys && isComputer();
  // Normal mode is already a mode for reading, so vim needs no Edit first.
  const opensEditing = useRef(vim);
  opensEditing.current = vim;

  useEffect(() => {
    let live = true;
    setFile(null);
    setError(null);
    setConflict(null);
    setRestored(false);
    setDirty(false);
    setEditing(false);

    void (async () => {
      try {
        const loaded = await loadTextFile(at.current, path);
        const draft = await loadDraft(at.current.sessionId, path);
        if (!live) return;
        setFile(loaded);
        // A draft from an older version of the file is still the user's work:
        // it is shown, and the stale etag surfaces as a conflict on save.
        setText(draft ? draft.text : loaded.text);
        setDirty(Boolean(draft));
        setRestored(Boolean(draft));
        if (draft || opensEditing.current) setEditing(true);
      } catch (cause) {
        if (live) setError(cause instanceof Error ? cause.message : "Unavailable");
      }
    })();
    return () => {
      live = false;
    };
  }, [key, path]);

  function edited(next: string) {
    setText(next);
    setDirty(true);
    if (file) {
      void saveDraft({ sessionId: access.sessionId, path, text: next, etag: file.etag });
    }
  }

  /** Resolves to whether the file was written. */
  async function save(force = false): Promise<boolean> {
    if (!file) return false;
    setSaving(true);
    setError(null);
    const result = await saveTextFile(access, path, text, {
      ...file,
      etag: force ? "*" : file.etag,
    }).catch((cause: unknown) => ({ ok: false, conflict: false, message: messageOf(cause) }) as const);
    setSaving(false);

    if (result.ok) {
      setFile({ ...file, etag: result.etag });
      setRestored(false);
      setConflict(null);
      const now = latest.current;
      if (now === text) {
        setDirty(false);
        void dropDraft(access.sessionId, path);
      } else {
        // Typed while it was saving: still unsaved, on top of what was.
        void saveDraft({ sessionId: access.sessionId, path, text: now, etag: result.etag });
      }
      return true;
    }
    if (result.conflict) setConflict({ etag: result.etag });
    else setError(result.message);
    return false;
  }

  async function reload(): Promise<void> {
    const loaded = await loadTextFile(access, path);
    setFile(loaded);
    setText(loaded.text);
    setDirty(false);
    setRestored(false);
    setConflict(null);
    void dropDraft(access.sessionId, path);
  }

  function toggleWrap() {
    saveWrapLines(!wrap);
    setWrap(!wrap);
  }

  const vimHost = useRef<VimHost>(null!);
  vimHost.current = {
    dirty: () => dirty,
    save,
    reload,
    close(discard) {
      if (discard) void dropDraft(access.sessionId, path);
      onClose();
    },
  };

  const readOnly = !editing || !file?.editable;
  const editor = { text, path, readOnly, wrap, handle, onChange: edited };
  return (
    <section className="subview file-view">
      <header className="subview-head">
        <button
          type="button"
          className="ghost icon"
          aria-label="back to chat"
          onClick={onClose}
        >
          <ChevronLeftIcon />
        </button>
        {/* The dot sits outside the clipped path: inside, the reversed
            direction would put it ahead of the name. */}
        <h2 className="file-title" onClick={onBrowse}>
          <span className="line tail">{isolate(path)}</span>
          {dirty ? <span className="dirty-dot" aria-label="unsaved changes" /> : null}
        </h2>
        <button
          type="button"
          className="ghost icon"
          aria-label="save to device"
          onClick={() => setSavingToDevice(true)}
        >
          <DownloadIcon />
        </button>
        <button
          type="button"
          className="ghost icon"
          aria-label="wrap lines"
          aria-pressed={wrap}
          onClick={toggleWrap}
        >
          <WrapIcon />
        </button>
        {file?.editable ? (
          editing ? (
            <button
              type="button"
              className="primary"
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          ) : (
            <button type="button" onClick={() => setEditing(true)}>
              Edit
            </button>
          )
        ) : null}
      </header>

      {error ? <p className="banner error">{error}</p> : null}
      {file && !file.editable ? <p className="banner warn">{REFUSALS[file.reason!]}</p> : null}
      {restored ? <p className="banner">Restored unsaved edits from this device.</p> : null}

      {conflict ? (
        <div className="banner warn file-conflict">
          <span>This file changed on disk since you opened it.</span>
          <span className="row">
            <button type="button" onClick={() => void reload()}>
              Reload
            </button>
            <button type="button" className="danger" onClick={() => void save(true)}>
              Overwrite
            </button>
          </span>
        </div>
      ) : null}

      {file ? (
        // The same placeholder as while the file is read, so fetching the
        // file and then the editor reads as one wait, not two.
        <Suspense fallback={<SkeletonLines count={14} />}>
          {vim ? <VimEditor {...editor} host={vimHost} /> : <CodeEditor {...editor} />}
        </Suspense>
      ) : error ? null : (
        <SkeletonLines count={14} />
      )}

      {editing && file?.editable ? (
        // Above the keyboard: the keys a code editor needs that a phone
        // keyboard does not have. They keep focus, and so the keyboard, on
        // the editor.
        <div className="file-keys row">
          <button type="button" onMouseDown={keepFocus} onClick={() => handle.current?.outdent()} aria-label="outdent">
            ⇤
          </button>
          <button type="button" onMouseDown={keepFocus} onClick={() => handle.current?.indent()} aria-label="indent">
            ⇥
          </button>
          <button type="button" onMouseDown={keepFocus} onClick={() => handle.current?.undo()} aria-label="undo">
            <UndoIcon />
          </button>
          <button type="button" onMouseDown={keepFocus} onClick={() => handle.current?.redo()} aria-label="redo">
            <RedoIcon />
          </button>
          <button
            type="button"
            className="ghost icon"
            aria-label="stop editing"
            onClick={() => setEditing(false)}
          >
            <CloseIcon />
          </button>
        </div>
      ) : null}

      {savingToDevice ? (
        <SaveSheet access={access} path={path} onClose={() => setSavingToDevice(false)} />
      ) : null}
    </section>
  );
}

const keepFocus = (event: React.MouseEvent) => event.preventDefault();

/** Paths are shown, stored and sent relative to the session directory. */
function relativeTo(root: string, path: string): string {
  if (path === root) return ".";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}
