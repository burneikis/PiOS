import { createContext, useContext, useEffect, useState } from "react";
import {
  ARTIFACT_FRAME_PATH,
  ARTIFACT_FRAME_VERSION,
  shownArtifact,
  type ArtifactInfo,
  type ArtifactRef,
  type ArtifactVersion,
  type ToolExecution,
} from "@pios/protocol";
import { authHeaders, type FileAccess } from "./files.ts";

/** Opens one from its card. The chat supplies it, and shows what is opened over itself. */
export const OpenArtifactContext = createContext<(artifact: ArtifactRef) => void>(() => {});

export function useOpenArtifact(): (artifact: ArtifactRef) => void {
  return useContext(OpenArtifactContext);
}

/** From where the app itself came, which may not be the machine it is on now: the app frames nothing else. */
export const artifactFrameUrl = `${ARTIFACT_FRAME_PATH}?v=${ARTIFACT_FRAME_VERSION}`;

/** Why an artifact can't be shown, in words for the user. */
class ArtifactError extends Error {}

async function get(access: FileAccess, path: string): Promise<Response> {
  const response = await fetch(`${access.baseUrl}${path}`, { headers: authHeaders(access) }).catch(() => {
    throw new ArtifactError("Your machine can't be reached, and this hasn't been opened on this device before.");
  });
  if (response.status === 404) throw new ArtifactError("This version is no longer kept.");
  if (!response.ok) throw new ArtifactError("This couldn't be loaded.");
  return response;
}

const TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/**
 * One version's bytes. The daemon marks them as never changing, so the
 * browser keeps what was opened and answers from that with the machine away.
 */
export function useArtifactFile(access: FileAccess, { id, version, name }: ArtifactRef): { file: File | null; error: string | null } {
  const [state, setState] = useState<{ key: string; file: File | null; error: string | null }>();
  const key = `${access.baseUrl} ${id} ${version}`;
  useEffect(() => {
    if (!access.baseUrl) return;
    let live = true;
    void get(access, `/artifact?id=${encodeURIComponent(id)}&v=${version}`)
      .then((response) => response.blob())
      .then(
        (blob) => {
          // Typed only for the pictures, which nothing in them can run: the
          // rest stay the plain bytes the daemon says they are.
          const type = TYPES[name.split(".").at(-1)!.toLowerCase()] ?? "application/octet-stream";
          if (live) setState({ key, file: new File([blob], name, { type }), error: null });
        },
        (cause: unknown) => {
          if (live) setState({ key, file: null, error: cause instanceof ArtifactError ? cause.message : "This couldn't be loaded." });
        },
      );
    return () => {
      live = false;
    };
  }, [key, name, access.deviceToken]); // eslint-disable-line react-hooks/exhaustive-deps
  return state?.key === key ? state : { file: null, error: null };
}

/** The versions still kept, asked for again when the chat has shown a newer one. */
export function useArtifactVersions(access: FileAccess, id: string, seen: number): ArtifactVersion[] {
  const [info, setInfo] = useState<ArtifactInfo | null>(null);
  useEffect(() => {
    if (!access.baseUrl) return;
    let live = true;
    get(access, `/artifacts?id=${encodeURIComponent(id)}`)
      .then((response) => response.json() as Promise<ArtifactInfo>)
      // Without the list the version asked for can still be read.
      .then((next) => live && setInfo(next), () => {});
    return () => {
      live = false;
    };
  }, [access.baseUrl, access.deviceToken, id, seen]); // eslint-disable-line react-hooks/exhaustive-deps
  return info?.id === id ? info.versions : [];
}

/** The highest version of an artifact that this chat has shown. */
export function newestShown(tools: Iterable<ToolExecution>, id: string): number {
  let newest = 0;
  for (const tool of tools) {
    if (tool.toolName !== "artifact") continue;
    const shown = shownArtifact(tool.result);
    if (shown?.id === id) newest = Math.max(newest, shown.version);
  }
  return newest;
}

/** The link a page says was tapped, if that is what its message is. The page could send anything. */
export function tappedLink(data: unknown): string | null {
  const href = (data as { artifactLink?: unknown } | null | undefined)?.artifactLink;
  if (typeof href !== "string" || href.length > 2048) return null;
  try {
    const url = new URL(href);
    // Written with a name and password, an address can pass for another.
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** What goes into the frame: a page as it is, and a drawing on a page of its own. */
export function framedPage(name: string, text: string): string {
  if (!/\.svg$/i.test(name)) return text;
  return `<!doctype html><style>html,body{margin:0;height:100%}body{display:grid;place-items:center}svg{max-width:100%;max-height:100vh}</style>${text}`;
}
