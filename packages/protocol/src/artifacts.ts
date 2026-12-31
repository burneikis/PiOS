import { z } from "zod";

/**
 * Artifacts: things an agent made for the user to look at, such as a plan, a
 * mockup or a chart. The agent writes a file and shows it; the daemon keeps a
 * copy of each version, so a card in the chat still opens what it was made
 * for after the file has changed or gone.
 */

export const ARTIFACT_KINDS = ["markdown", "page", "image", "diff", "text"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** The most one version may weigh: opened on a phone, over a relay. */
export const ARTIFACT_MAX_BYTES = 10 * 1024 * 1024;
/** Versions kept of each; an older card says its version is gone. */
export const ARTIFACT_VERSIONS = 10;

/** What a card needs, and all the chat carries: the bytes are fetched when it is opened. */
export const ArtifactRefSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  title: z.string(),
  /** File name, which says what to save it as and how to colour it. */
  name: z.string(),
  // A kind this client doesn't know yet can still be read as text.
  kind: z.enum(ARTIFACT_KINDS).catch("text"),
  bytes: z.number().nonnegative(),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

/** One version as the daemon lists it. */
export interface ArtifactVersion extends ArtifactRef {
  /** Daemon epoch ms. */
  at: number;
}

/** Body of `GET /artifacts?id=`: the versions still kept, newest last. */
export interface ArtifactInfo {
  id: string;
  versions: ArtifactVersion[];
}

const KINDS: Record<string, ArtifactKind> = {
  md: "markdown",
  markdown: "markdown",
  html: "page",
  htm: "page",
  svg: "page",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  diff: "diff",
  patch: "diff",
};

export function artifactKind(name: string): ArtifactKind {
  return KINDS[/\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "text";
}

/** What the user reads under the title. */
export function artifactLabel(ref: Pick<ArtifactRef, "kind" | "name">): string {
  switch (ref.kind) {
    case "markdown":
      return "Document";
    case "page":
      return /\.svg$/i.test(ref.name) ? "Drawing" : "Web page";
    case "image":
      return "Picture";
    case "diff":
      return "Changes";
    case "text":
      return "File";
  }
}

/** The artifact an `artifact` call left for the apps to show, or null. */
export function shownArtifact(result: unknown): ArtifactRef | null {
  const details = (result as { details?: { artifact?: unknown } } | null | undefined)?.details;
  const parsed = ArtifactRefSchema.safeParse(details?.artifact);
  return parsed.success ? parsed.data : null;
}

/** The artifacts named in an attribute of a message, dropping any it can't read. */
export function parseArtifactList(json: string | undefined): ArtifactRef[] {
  if (!json) return [];
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const parsed = ArtifactRefSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Where a web page an agent wrote runs: an empty document the daemon serves
 * under a policy of its own, since one the app made would inherit the app's,
 * which refuses the page's scripts.
 */
export const ARTIFACT_FRAME_PATH = "/artifact-frame";
/**
 * Asked for as `?v=`, so devices can keep the frame for good and open what
 * they hold with the machine away. Raise it when the frame or its policy changes.
 */
export const ARTIFACT_FRAME_VERSION = 1;

/**
 * What a page may do: run and draw what it carries. Without
 * `allow-same-origin` it has an origin of its own, so the app's storage,
 * cookies and document are out of reach, and nothing here lets it load or
 * send anything.
 */
export const ARTIFACT_PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "webrtc 'block'",
].join("; ");
