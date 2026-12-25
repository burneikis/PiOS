import { createContext, useContext, useEffect, useState } from "react";
import { FILE_SIZE_HEADER } from "@pios/protocol";
import { basename } from "./format.ts";

export interface FileAccess {
  /** HTTP origin of the daemon, or null while no endpoint is chosen. */
  baseUrl: string | null;
  deviceToken: string;
  /** Session whose cwd a relative path is resolved against. */
  sessionId: string;
  /** Set for a draft, which has a directory before it has a session. */
  cwd?: string;
}

/**
 * Identity of an access, for effect dependencies.
 *
 * The chat re-renders on every streamed entry, and an effect keyed on the
 * access object would refetch the file each time one arrives.
 */
export function accessKey(access: FileAccess): string {
  return `${access.baseUrl}\u0000${access.deviceToken}\u0000${access.sessionId}\u0000${access.cwd ?? ""}`;
}

/** Query naming the project a file request is about. */
export function projectQuery(access: FileAccess): string {
  const session = `session=${encodeURIComponent(access.sessionId)}`;
  return access.cwd ? `${session}&cwd=${encodeURIComponent(access.cwd)}` : session;
}

/** A project file as the daemon serves it. */
export function fileUrl(access: FileAccess, path: string): string {
  return `${access.baseUrl}/file?${projectQuery(access)}&path=${encodeURIComponent(path)}`;
}

export function authHeaders(access: FileAccess): Record<string, string> {
  return { authorization: `Bearer ${access.deviceToken}` };
}

export const FileAccessContext = createContext<FileAccess | null>(null);

export function useFileAccess(): FileAccess | null {
  return useContext(FileAccessContext);
}

/** Paths the browser can load on its own; everything else goes through /file. */
export function isDirectSrc(src: string): boolean {
  return /^(https?:|data:|blob:)/i.test(src);
}

/** Prefix of an image the daemon holds by name rather than by path. */
export const IMAGE_REF = "pios-image:";

const cache = new Map<string, string>();

/**
 * Object URL for a file served by the daemon.
 *
 * `/file` needs a bearer token, and an `<img src>` cannot carry one, so the
 * bytes are fetched and handed to the DOM as a blob. Object URLs are cached
 * per request URL and never revoked: the same image reappears on every
 * re-render of the transcript, and a revoked URL renders as a broken image.
 */
export function useFileObjectUrl(path: string | null): {
  url: string | null;
  error: string | null;
} {
  const access = useFileAccess();
  const key =
    access?.baseUrl && path
      ? path.startsWith(IMAGE_REF)
        ? `${access.baseUrl}/image?name=${encodeURIComponent(path.slice(IMAGE_REF.length))}`
        : fileUrl(access, path)
      : null;
  const [url, setUrl] = useState<string | null>(() => (key ? (cache.get(key) ?? null) : null));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!key || !access) {
      setUrl(null);
      return;
    }
    const hit = cache.get(key);
    if (hit) {
      setUrl(hit);
      setError(null);
      return;
    }

    let live = true;
    setUrl(null);
    setError(null);
    void (async () => {
      try {
        const response = await fetch(key, { headers: authHeaders(access) });
        if (!response.ok) throw new Error(response.status === 404 ? "not found" : "unavailable");
        const objectUrl = URL.createObjectURL(await response.blob());
        cache.set(key, objectUrl);
        if (live) setUrl(objectUrl);
      } catch (cause) {
        if (live) setError(cause instanceof Error ? cause.message : "unavailable");
      }
    })();
    return () => {
      live = false;
    };
  }, [key, access?.deviceToken]);

  return { url, error };
}

/** Saves a file from the project to this device. */
export async function downloadFile(access: FileAccess, path: string): Promise<void> {
  await saveToDevice(await (await openFile(access, path)).read());
}

/** A file whose headers have arrived and whose bytes have not been read yet. */
export interface IncomingFile {
  /** Null when the daemon did not declare it. */
  size: number | null;
  read(): Promise<File>;
}

/**
 * Starts fetching a file and stops at its headers, so its size can be judged
 * before any bytes move. Aborting `signal` drops the transfer.
 */
export async function openFile(
  access: FileAccess,
  path: string,
  signal?: AbortSignal,
): Promise<IncomingFile> {
  if (!access.baseUrl) throw new Error("not connected");
  const response = await fetch(fileUrl(access, path), { headers: authHeaders(access), signal });
  if (!response.ok) throw new Error(response.status === 404 ? "not found" : "unavailable");
  const declared = response.headers.get(FILE_SIZE_HEADER);
  return {
    size: declared === null ? null : Number(declared),
    async read() {
      const type = response.headers.get("content-type") ?? "application/octet-stream";
      return new File([await response.blob()], basename(path) || "download", { type });
    },
  };
}

export interface Uploaded {
  path: string;
  /**
   * Relative to the project for an upload into one of its folders. A chat
   * attachment lives in the system temp folder, so for one this is the
   * whole path, the same as `path`.
   */
  relativePath: string;
  bytes: number;
}

/**
 * Copies a file from this device to the machine.
 *
 * Without `dir` it is a chat attachment, kept in the system temp folder
 * outside the project, and the agent is given its whole `path`. The daemon never
 * overwrites, so the name it answers with may differ from the one sent.
 */
export async function uploadFile(access: FileAccess, file: File, dir?: string): Promise<Uploaded> {
  if (!access.baseUrl) throw new Error("not connected");
  const at = dir ? `&dir=${encodeURIComponent(dir)}` : "";
  const url = `${access.baseUrl}/upload?${projectQuery(access)}&name=${encodeURIComponent(file.name)}${at}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${access.deviceToken}` },
    body: file,
  }).catch(() => {
    throw new Error("connection lost");
  });
  if (response.status === 413) throw new Error("too large");
  if (!response.ok) throw new Error(response.status === 404 ? "folder not found" : "unavailable");
  return (await response.json()) as Uploaded;
}

/**
 * Hands a file to the platform: the share sheet on a phone, a download
 * elsewhere.
 *
 * An installed iOS app has no usable download for a blob, so "Save to Files"
 * in the share sheet is the way out. Sharing needs a fresh tap, so call this
 * synchronously from one; without it the share is refused and this falls back
 * to a download.
 */
export async function saveToDevice(file: File): Promise<void> {
  if (prefersShareSheet(file)) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (cause) {
      if (isDismissal(cause)) return;
    }
  }
  triggerDownload(file);
}

function prefersShareSheet(file: File): boolean {
  const touch = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  return touch && navigator.canShare?.({ files: [file] }) === true;
}

/** The user closing the share sheet is an answer, not a failure to fall back from. */
function isDismissal(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "AbortError";
}

/**
 * Typed as opaque bytes rather than the file's own type: a blob URL shares
 * the app's origin, and an HTML file rendered there could run as the app.
 */
function triggerDownload(file: File): void {
  const objectUrl = URL.createObjectURL(new Blob([file], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  // Long enough for the browser to have started reading it.
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}
