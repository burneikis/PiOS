import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_PAGE_POLICY,
  ARTIFACT_VERSIONS,
  artifactKind,
  type ArtifactInfo,
  type ArtifactRef,
  type ArtifactVersion,
} from "@pios/protocol";
import { writePrivateJson } from "./private-file.ts";

const FORMAT = 1;
const TITLE_CHARS = 120;
const HASH = /^[0-9a-f]{64}$/;

interface StoredVersion extends Omit<ArtifactVersion, "id"> {
  hash: string;
}

interface Stored {
  id: string;
  /** The session that made it, and the folder it worked in, which decide who else may change it. */
  sessionId: string;
  cwd: string;
  /** The files whose next showing is another version of this: one per session that has shown it. */
  sources: { sessionId: string; path: string }[];
  versions: StoredVersion[];
}

export interface ShowRequest {
  sessionId: string;
  cwd: string;
  /** Absolute. */
  path: string;
  title?: string;
  /** Another artifact's id, to carry that one on. */
  update?: string;
  /** Whether this session may see what that one made. */
  mayChange?: (owner: { id: string; cwd: string }) => boolean;
}

export type ShowResult = { artifact: ArtifactRef; unchanged: boolean; blocked: string[] } | { error: string };

/**
 * What agents made for the user to look at, a copy of every version.
 *
 * Copies, because the file it came from is the agent's to rewrite or delete,
 * and a card from last week should still open what it opened then. Contents
 * are kept under their hash, so the same file shown twice is stored once.
 */
export class ArtifactStore {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly all = new Map<string, Stored>();

  constructor(dir: string, options: { now?: () => number } = {}) {
    this.dir = dir;
    this.now = options.now ?? Date.now;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.load();
  }

  async show(request: ShowRequest): Promise<ShowResult> {
    const { sessionId, path } = request;
    const file = await readRegularFile(path);
    if ("error" in file) return file;
    const { bytes } = file;

    let stored: Stored | undefined;
    if (request.update) {
      stored = this.all.get(request.update);
      if (!stored || (stored.sessionId !== sessionId && request.mayChange?.({ id: stored.sessionId, cwd: stored.cwd }) === false)) {
        return { error: `There is no artifact ${request.update}.` };
      }
    } else {
      stored = [...this.all.values()].find((a) => a.sources.some((s) => s.sessionId === sessionId && s.path === path));
    }

    const name = basename(path);
    const kind = artifactKind(name);
    const text = kind === "image" ? "" : bytes.toString("utf8");
    const latest = stored?.versions.at(-1);
    const title = tidyTitle(request.title) || latest?.title || titleOf(name, text);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const blocked = kind === "page" ? outsideLoads(text) : [];

    if (stored && !stored.sources.some((s) => s.sessionId === sessionId && s.path === path)) {
      stored.sources.push({ sessionId, path });
    }
    if (stored && latest && latest.hash === hash && latest.name === name && latest.title === title) {
      this.save();
      return { artifact: refOf(stored.id, latest), unchanged: true, blocked };
    }

    const contents = join(this.dir, hash);
    if (!existsSync(contents)) writeFileSync(contents, bytes, { mode: 0o600 });
    const version: StoredVersion = {
      version: (latest?.version ?? 0) + 1,
      title,
      name,
      kind,
      bytes: bytes.length,
      at: this.now(),
      hash,
    };
    if (!stored) {
      stored = { id: this.newId(), sessionId, cwd: request.cwd, sources: [{ sessionId, path }], versions: [] };
      this.all.set(stored.id, stored);
    }
    stored.versions.push(version);
    const dropped = stored.versions.splice(0, Math.max(0, stored.versions.length - ARTIFACT_VERSIONS));
    this.save();
    if (dropped.length) this.prune();
    return { artifact: refOf(stored.id, version), unchanged: false, blocked };
  }

  info(id: string): ArtifactInfo | null {
    const stored = this.all.get(id);
    if (!stored) return null;
    return { id, versions: stored.versions.map((version) => ({ ...refOf(id, version), at: version.at })) };
  }

  /** Path of a version's contents. Only hashes this store wrote are ever joined to it. */
  path(id: string, version: number): string | null {
    const hash = this.all.get(id)?.versions.find((v) => v.version === version)?.hash;
    return hash ? join(this.dir, hash) : null;
  }

  /** What a session made, or carried on, each at its latest version. */
  madeBy(sessionId: string): ArtifactRef[] {
    return [...this.all.values()]
      .filter((stored) => stored.sources.some((s) => s.sessionId === sessionId))
      .map((stored) => refOf(stored.id, stored.versions.at(-1)!));
  }

  /** Short, since agents pass it on to each other. */
  private newId(): string {
    for (;;) {
      const id = randomBytes(4).toString("hex");
      if (!this.all.has(id)) return id;
    }
  }

  private save(): void {
    writePrivateJson(join(this.dir, "index.json"), { v: FORMAT, artifacts: [...this.all.values()] });
  }

  private load(): void {
    try {
      const data = JSON.parse(readFileSync(join(this.dir, "index.json"), "utf8")) as { v?: unknown; artifacts?: unknown };
      if (data.v !== FORMAT || !Array.isArray(data.artifacts)) return;
      for (const raw of data.artifacts as Stored[]) {
        if (typeof raw?.id !== "string" || !Array.isArray(raw.sources) || !Array.isArray(raw.versions)) continue;
        raw.versions = raw.versions.filter((version) => HASH.test(version?.hash));
        if (raw.versions.length) this.all.set(raw.id, raw);
      }
    } catch {
      // Missing or unreadable: the cards say their contents are gone.
    }
  }

  /** Drops contents that no version names any more. */
  private prune(): void {
    const kept = new Set([...this.all.values()].flatMap((stored) => stored.versions.map((v) => v.hash)));
    for (const name of readdirSync(this.dir)) {
      if (!HASH.test(name) || kept.has(name)) continue;
      try {
        unlinkSync(join(this.dir, name));
      } catch {
        // Gone already.
      }
    }
  }
}

function refOf(id: string, { version, title, name, kind, bytes }: StoredVersion): ArtifactRef {
  return { id, version, title, name, kind, bytes };
}

/** Non-blocking, so naming a FIFO is an error instead of a hang. */
async function readRegularFile(path: string): Promise<{ bytes: Buffer } | { error: string }> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return { error: `There is no file at ${path}.` };
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return { error: `${path} is not a file.` };
    const tooBig = { error: `That file is over ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB, the most an artifact can be.` };
    if (stats.size > ARTIFACT_MAX_BYTES) return tooBig;
    if (stats.size === 0) return { error: "That file is empty." };
    const bytes = await handle.readFile();
    return bytes.length > ARTIFACT_MAX_BYTES ? tooBig : { bytes };
  } finally {
    await handle.close();
  }
}

function tidyTitle(title: string | undefined): string {
  const line = title?.replace(/\s+/g, " ").trim() ?? "";
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line;
}

/** What the file calls itself, for an agent that gave no title. */
function titleOf(name: string, text: string): string {
  const kind = artifactKind(name);
  if (kind === "text") return name;
  const found = { markdown: /^#\s+(.+)$/m, page: /<title[^>]*>([^<]+)<\/title>/i, image: null, diff: null }[kind]?.exec(text)?.[1];
  return tidyTitle(found) || basename(name, extname(name));
}

/**
 * What a page asks for that it won't get, so the agent can put it in the file
 * instead of the user finding a page with holes in it. A help, not a check:
 * the page's policy is what stops the loads.
 */
export function outsideLoads(html: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /<(?:script|img|iframe|video|audio|source|embed)\b[^>]*?\ssrc\s*=\s*["']?([^"'\s>]+)/gi,
    /<link\b[^>]*?\shref\s*=\s*["']?([^"'\s>]+)/gi,
    /<object\b[^>]*?\sdata\s*=\s*["']?([^"'\s>]+)/gi,
    /@import\s+(?:url\()?\s*["']?([^"')\s;]+)/gi,
    /\burl\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi,
    /\b(?:from|import|fetch\(|import\()\s*["'`]((?:https?:)?\/\/[^"'`]+)/g,
  ];
  for (const pattern of patterns) {
    for (const [, target] of html.matchAll(pattern)) {
      if (target && !/^(data:|blob:|#|about:|\$\{)/i.test(target)) found.add(target.slice(0, 200));
    }
  }
  return [...found].slice(0, 10);
}

/** Refused to any page but the app's own, and to every reach beyond itself. */
export const ARTIFACT_FRAME_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `sandbox allow-scripts; ${ARTIFACT_PAGE_POLICY}; require-trusted-types-for 'script'; trusted-types default; frame-ancestors 'self'`,
  // A name looked up is a message sent, and no policy above stops the lookup.
  "x-dns-prefetch-control": "off",
  "permissions-policy":
    "camera=(), microphone=(), geolocation=(), display-capture=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), midi=(), fullscreen=()",
  "cache-control": "public, max-age=31536000, immutable",
};

/**
 * The empty document an agent's page is written into.
 *
 * It takes one page, from the app around it and nothing else, then becomes
 * that page. All it ever says back is which link was tapped: opening one is
 * the user's to decide, with its address in front of them.
 */
export const ARTIFACT_FRAME_HTML = `<!doctype html>
<meta charset="utf-8">
<title>Artifact</title>
<script>
// Calls can reach any address without asking the policy's rules on loading, and
// not every browser knows its word for them. So they go, and with them every
// frame a page could make to get its own again: none can load anyway. Where the
// browser can hand markup over before it is read, that is where frames go, as
// one in a shadow root is out of the observer's sight.
var written = false;
function withoutFrames(html, _type, sink) {
  if (/srcdoc$/i.test(sink)) return "";
  // A tag begun in one write could be finished in the next. The first is the page itself, whole.
  if (written && /^document write/i.test(sink)) html = html.replace(/<[^>]*$/, "");
  written = true;
  return html.replace(/<(\\/?(?:[^\\s<>\\/:]*:)?)(i?frame|object|embed)/gi, "<$1no-$2");
}
function same(text) { return text; }
if (window.trustedTypes) {
  trustedTypes.createPolicy("default", { createHTML: withoutFrames, createScript: same, createScriptURL: same });
  // Gone, or a library in the page asks for a policy of its own and is refused.
  delete window.trustedTypes;
}
addEventListener("message", function take(event) {
  if (event.source !== parent || typeof event.data !== "string") return;
  removeEventListener("message", take);
  var app = parent;
  document.open();
  ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"].forEach(function (name) { delete window[name]; });
  new MutationObserver(function () {
    document.querySelectorAll("iframe, frame, object, embed").forEach(function (made) { made.remove(); });
  }).observe(document, { childList: true, subtree: true });
  addEventListener("click", function (tap) {
    var link = tap.target && tap.target.closest && tap.target.closest("a[href]");
    if (!link) return;
    var href = String(link.href.baseVal === undefined ? link.href : link.href.baseVal);
    if ((link.getAttribute("href") || "").charAt(0) === "#") return;
    tap.preventDefault();
    if (/^https?:/i.test(href)) app.postMessage({ artifactLink: href }, "*");
  }, true);
  document.write(event.data);
  document.close();
});
</script>
`;
