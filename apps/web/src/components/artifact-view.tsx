import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { ArtifactRef } from "@pios/protocol";
import { artifactFrameUrl, framedPage, tappedLink, useArtifactFile, useArtifactVersions } from "../artifacts.ts";
import { useEdgeSwipe } from "../edge-swipe.ts";
import { loadWrapLines, saveWrapLines } from "../file-edit.ts";
import { saveToDevice, type FileAccess } from "../files.ts";
import { messageOf } from "../format.ts";
import { usePinchZoom } from "../pinch-zoom.ts";
import type { EditorHandle } from "./code-editor.tsx";
import { ConfirmBar, DiffPane } from "./git/parts.tsx";
import { ChevronLeftIcon, DownloadIcon, WrapIcon } from "./icons.tsx";
import { Markdown } from "./markdown.tsx";
import { SkeletonLines } from "./ui.tsx";

const CodeEditor = lazy(() => import("./code-editor.tsx").then((module) => ({ default: module.CodeEditor })));

/**
 * An artifact, over the chat it was opened from.
 *
 * The bar is always pios's own: a page may draw what it likes under it, a
 * login form too, so what the user is looking at and the way out never are
 * the page's to draw.
 */
export function ArtifactView({ artifact, seen, access, onClose }: {
  artifact: ArtifactRef;
  /** The newest version the chat has shown, so one that arrives while this is open is noticed. */
  seen: number;
  access: FileAccess;
  onClose: () => void;
}) {
  const versions = useArtifactVersions(access, artifact.id, seen);
  const newest = versions.at(-1) ?? artifact;
  const [shown, setShown] = useState(artifact);
  const [wrap, setWrap] = useState(loadWrapLines);
  const [error, setError] = useState<string | null>(null);
  const { file, error: failure } = useArtifactFile(access, shown);
  const edgeSwipe = useEdgeSwipe(onClose);
  const pane = useRef<HTMLElement>(null);

  // Someone on the newest is following the work, and moves along with it;
  // someone on an older one asked for that one.
  const known = useRef<number | null>(null);
  const latest = versions.at(-1);
  useEffect(() => {
    if (!latest) return;
    const before = known.current;
    known.current = latest.version;
    if (before !== null && latest.version > before) setShown((now) => (now.version === before ? latest : now));
  }, [latest]);

  useEffect(() => {
    pane.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const save = () => {
    if (file) saveToDevice(file).catch((cause: unknown) => setError(messageOf(cause)));
  };

  return (
    <section
      className={`subview artifact-view ${shown.kind}`}
      role="dialog"
      aria-label={shown.title}
      tabIndex={-1}
      ref={pane}
      {...edgeSwipe}
    >
      <header className="subview-head">
        <button type="button" className="ghost icon" aria-label="back to chat" onClick={onClose}>
          <ChevronLeftIcon />
        </button>
        <h2>
          <span className="line">{shown.title}</span>
          {newest.version > 1 ? (
            <span className="muted line">
              {shown.version === newest.version ? `Version ${shown.version}` : `Version ${shown.version} of ${newest.version}`}
            </span>
          ) : null}
        </h2>
        {shown.version < newest.version ? (
          <button type="button" onClick={() => setShown(newest)}>
            Show newest
          </button>
        ) : null}
        {shown.kind === "text" ? (
          <button
            type="button"
            className="ghost icon"
            aria-label="wrap lines"
            aria-pressed={wrap}
            onClick={() => {
              saveWrapLines(!wrap);
              setWrap(!wrap);
            }}
          >
            <WrapIcon />
          </button>
        ) : null}
        <button type="button" className="ghost icon" aria-label="save to device" disabled={!file} onClick={save}>
          <DownloadIcon />
        </button>
      </header>
      {failure || error ? <p className="banner error">{failure ?? error}</p> : null}
      {file ? (
        <Contents key={`${shown.id} ${shown.version}`} artifact={shown} file={file} access={access} wrap={wrap} />
      ) : failure ? null : (
        <SkeletonLines count={14} />
      )}
    </section>
  );
}

function Contents({ artifact, file, access, wrap }: { artifact: ArtifactRef; file: File; access: FileAccess; wrap: boolean }) {
  const text = useText(artifact.kind === "image" ? null : file);
  const handle = useRef<EditorHandle | null>(null);
  if (artifact.kind === "image") return <Picture file={file} alt={artifact.title} />;
  if (text === null) return <SkeletonLines count={14} />;
  switch (artifact.kind) {
    case "markdown":
      return (
        <div className="scroll-y artifact-document">
          <Markdown text={text} />
        </div>
      );
    case "page":
      return <PageFrame url={artifactFrameUrl(access)} title={artifact.title} page={framedPage(artifact.name, text)} />;
    case "diff":
      return (
        <div className="scroll-y git-view">
          <DiffPane subject={`${artifact.id} ${artifact.version}`} load={async () => text} />
        </div>
      );
    case "text":
      return (
        <Suspense fallback={<SkeletonLines count={14} />}>
          <CodeEditor text={text} path={artifact.name} readOnly wrap={wrap} handle={handle} onChange={() => {}} />
        </Suspense>
      );
  }
}

function useText(file: File | null): string | null {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void file?.text().then((read) => live && setText(read));
    return () => {
      live = false;
    };
  }, [file]);
  return text;
}

/**
 * A page an agent wrote, in the daemon's empty frame.
 *
 * `sandbox` without `allow-same-origin` puts it in an origin of its own, so
 * it can reach neither the app nor its storage; the frame's own policy shuts
 * the network. It is written in once: a page that navigates or reloads
 * itself ends up blank, not somewhere else.
 */
function PageFrame({ url, title, page }: { url: string; title: string; page: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const written = useRef(false);
  const [link, setLink] = useState<string | null>(null);

  const write = useCallback(() => {
    if (written.current) return;
    written.current = true;
    // Its origin has no name to address the message to.
    frame.current?.contentWindow?.postMessage(page, "*");
  }, [page]);

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const href = tappedLink(event.data);
      if (href) setLink(href);
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);

  return (
    <>
      {link ? (
        <ConfirmBar
          text={`Open ${link}? The page asked for this, and what it added to the address goes with it.`}
          confirmLabel="Open"
          onCancel={() => setLink(null)}
          onConfirm={() => {
            window.open(link, "_blank", "noopener,noreferrer");
            setLink(null);
          }}
        />
      ) : null}
      <iframe ref={frame} className="artifact-frame" title={title} src={url} sandbox="allow-scripts" allow="" referrerPolicy="no-referrer" onLoad={write} />
    </>
  );
}

function Picture({ file, alt }: { file: File; alt: string }) {
  const { frame, target } = usePinchZoom<HTMLDivElement, HTMLImageElement>(() => {});
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const made = URL.createObjectURL(file);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file]);
  return (
    <div className="artifact-picture" ref={frame}>
      <img ref={target} alt={alt} src={url} draggable={false} />
    </div>
  );
}
