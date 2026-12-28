import { constants, readFileSync, statSync, type Dirent } from "node:fs";
import { open, readdir, rmdir, stat, type FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve as resolvePath, sep } from "node:path";
import { readTranscript, sessionDirName, type SessionIndex, type SessionRegistry } from "@pios/pi-host";
import { ARTIFACT_FRAME_PATH, FILE_SIZE_HEADER, TodoChangeSchema, WIRE_VERSION } from "@pios/protocol";
import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_HTML, type ArtifactStore } from "./artifacts.ts";
import { AuthStore, bearerToken } from "./auth.ts";
import { gitBranches, gitDiff, gitLog, gitStashes, gitStatus, GitError } from "./git.ts";
import { gitAction, parseGitAction } from "./git-actions.ts";
import { invalidateFileIndex, searchFiles } from "./file-index.ts";
import { MAX_EDIT_BYTES, readTextFile, writeTextFile } from "./file-edit.ts";
import { containedPath } from "./paths.ts";
import { attachmentDir, receiveUpload } from "./uploads.ts";
import { IMAGE_CONTENT_TYPES, type ImageStore } from "./image-store.ts";
import type { PushStore } from "./push.ts";
import { SERVER_VERSION, type ServerConfig } from "./config.ts";
import type { ClaudeUsage } from "./usage.ts";
import { JobLimitError, type JobHost } from "./jobs.ts";
import { SubSessionLimitError, transcriptText, type SubSessionHost, type SubSessionRecord } from "./sub-sessions.ts";
import type { DaemonSettingsStore } from "./daemon-settings.ts";
import type { AgentChats, SubSessionRequest } from "./server.ts";

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** Pairing and push bodies: a token or a subscription, never more. */
const SMALL_BODY_BYTES = 8 * 1024;
/** Path lists and commit messages: generous, but bounded. */
const GIT_ACTION_BYTES = 64 * 1024;

/** Everything the daemon answers itself; the rest may be the PWA. */
const API_PATHS = new Set([
  // A GET that never upgraded must not be answered with the app shell: a
  // client would parse HTML as a socket failure it cannot explain.
  "/ws",
  "/pair",
  "/health",
  "/sessions",
  "/dirs",
  "/file",
  "/files",
  "/image",
  "/artifact",
  "/artifacts",
  "/upload",
  "/push/key",
  "/push/subscribe",
  "/push/unsubscribe",
  "/usage",
  "/settings",
  "/git/status",
  "/git/diff",
  "/git/log",
  "/git/branches",
  "/git/stashes",
  "/git/action",
  "/jobs/start",
  "/agent/sessions/start",
  "/agent/sessions/result",
  "/agent/sessions/read",
  "/agent/sessions/list",
  "/agent/sessions/answer",
  "/agent/sessions/history",
  "/agent/sessions/todos",
  "/agent/sessions/notes",
  "/agent/sessions/artifact",
  "/jobs/status",
  "/jobs/stop",
]);

export interface RouteContext {
  config: ServerConfig;
  auth: AuthStore;
  registry: SessionRegistry;
  /** Sessions on disk, so a session with no process still has a directory. */
  index: SessionIndex;
  push: PushStore;
  images: ImageStore;
  artifacts: ArtifactStore;
  usage: ClaudeUsage;
  jobs?: JobHost;
  /** Starts a session for another session's agent. */
  startSubSession?: (askerId: string, request: SubSessionRequest) => Promise<SubSessionRecord>;
  subSessions?: SubSessionHost;
  /** The chats that may list and answer other sessions: pilot, and the projects'. */
  chats?: AgentChats;
  answerSession?: (sessionId: string, answers: string[]) => { ok: true } | { error: string };
  settings: DaemonSettingsStore;
}

/**
 * The project directory a request is about.
 *
 * A session's own, whether or not pi is running for it: the transcript can
 * show a cold session's images and its git state without waking anything.
 * A draft has no session yet, only the directory it was started in, so it
 * sends that instead, contained to home like the directory picker.
 */
async function projectRoot(ctx: RouteContext, url: URL): Promise<string | null> {
  const sessionId = url.searchParams.get("session");
  const cwd = url.searchParams.get("cwd");
  if (sessionId) {
    const known = ctx.registry.get(sessionId)?.info.cwd || ctx.index.recordFor(sessionId)?.cwd;
    if (known) return known;
    // A full scan is only worth it when there is nothing else to go on.
    if (!cwd) return (await ctx.index.find(sessionId))?.cwd || null;
  }
  return cwd ? containedPath(homedir(), cwd) : null;
}

/** Whether the request names a project at all, as opposed to the home picker. */
function namesProject(url: URL): boolean {
  return url.searchParams.has("session") || url.searchParams.has("cwd");
}

export async function handleRequest(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  cors(req, res);
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");

  // Anyone can send a target that does not parse, and a rejection from this
  // function would take the daemon down.
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    return json(res, 400, { error: "bad_request" });
  }

  try {
    // The preflight carries no credentials, so it cannot be authenticated and
    // must be answered before the auth check.
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    // Unauthenticated by necessity: this is how a device gets its first token.
    if (req.method === "POST" && url.pathname === "/pair") return await pair(ctx, req, res);
    // Deliberately says nothing about sessions, paths, or devices.
    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, { ok: true, serverVersion: SERVER_VERSION, wireVersion: WIRE_VERSION });
    }

    // Empty until the app writes a page into it, and the same for everyone.
    if (req.method === "GET" && url.pathname === ARTIFACT_FRAME_PATH) {
      res.writeHead(200, ARTIFACT_FRAME_HEADERS).end(ARTIFACT_FRAME_HTML);
      return;
    }

    // The app shell itself is public: a browser cannot put a bearer token on
    // the document request that bootstraps it, and the bundle holds no
    // secrets. Everything it then asks for is authenticated.
    if (req.method === "GET" && !API_PATHS.has(url.pathname) && ctx.config.webDir) {
      return await serveApp(ctx.config.webDir, url, res);
    }

    // Asked by the harness inside a session's pi, which holds the daemon's
    // job token rather than a device's.
    if (url.pathname.startsWith("/jobs/")) return await jobRoute(ctx, url, req, res);
    if (url.pathname.startsWith("/agent/sessions/")) return await subSessionRoute(ctx, url, req, res);

    const device = ctx.auth.verify(bearerToken(req.headers.authorization));
    if (!device) return json(res, 401, { error: "unauthorized" });

    if (req.method === "GET" && url.pathname === "/sessions") {
      return json(res, 200, { sessions: ctx.registry.list() });
    }
    // The VAPID public key is a public value by design: it identifies the
    // sender to the push service and authorises nothing on its own.
    if (req.method === "GET" && url.pathname === "/push/key") {
      return json(res, 200, { publicKey: ctx.push.publicKey });
    }
    if (req.method === "POST" && url.pathname === "/push/subscribe") {
      return await pushSubscribe(ctx, device.id, req, res);
    }
    if (req.method === "POST" && url.pathname === "/push/unsubscribe") {
      const body = await readJson(req, SMALL_BODY_BYTES);
      const endpoint = typeof body?.endpoint === "string" ? body.endpoint : undefined;
      if (!endpoint) return json(res, 400, { error: "bad_request" });
      return json(res, 200, { removed: ctx.push.unsubscribe(endpoint) });
    }
    if (req.method === "GET" && url.pathname === "/usage") {
      const usage = await ctx.usage.get();
      return json(res, 200, { usage });
    }
    if (req.method === "GET" && url.pathname === "/settings") {
      return json(res, 200, { settings: ctx.settings.get() });
    }
    if (req.method === "PUT" && url.pathname === "/settings") {
      const settings = ctx.settings.update(await readJson(req, SMALL_BODY_BYTES));
      if (!settings) return json(res, 400, { error: "bad_request" });
      return json(res, 200, { settings });
    }
    if (req.method === "GET" && url.pathname === "/dirs") return await listDirs(ctx, url, res);
    if (req.method === "GET" && url.pathname === "/file") {
      if (url.searchParams.get("text") === "1") return await serveFileText(ctx, url, res);
      return await serveFile(ctx, url, res);
    }
    if (req.method === "PUT" && url.pathname === "/file") return await saveFile(ctx, url, req, res);
    if (req.method === "GET" && url.pathname === "/files") return await findFiles(ctx, url, res);
    if (req.method === "GET" && url.pathname === "/image") return serveImage(ctx, url, res);
    if (req.method === "GET" && url.pathname === "/artifact") return await serveArtifact(ctx, url, res);
    if (req.method === "GET" && url.pathname === "/artifacts") {
      const info = ctx.artifacts.info(url.searchParams.get("id") ?? "");
      return info ? json(res, 200, info) : json(res, 404, { error: "not_found" });
    }
    if (req.method === "POST" && url.pathname === "/upload") {
      return await upload(ctx, url, req, res);
    }
    if (url.pathname.startsWith("/git/")) return await gitRoute(ctx, url, req, res);
    return json(res, 404, { error: "not_found" });
  } catch (error) {
    console.error("[pios] request failed", error);
    if (res.headersSent) return void res.destroy();
    json(res, 500, { error: "internal" });
  }
}

/**
 * Static file serving for the built PWA.
 *
 * Unknown paths fall back to `index.html` so a deep link like
 * `/?session=...` from a notification survives a cold launch. Content-hashed
 * assets are immutable; the document and the service worker never are, or a
 * new build would never reach an installed app.
 */
async function serveApp(webDir: string, url: URL, res: ServerResponse): Promise<void> {
  const requested = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const candidate = containedPath(webDir, requested);
  const found = candidate && statSync(candidate, { throwIfNoEntry: false })?.isFile();
  // A bundle an older build asked for is gone, not a deep link. Answered with
  // the document, the browser runs HTML as a script and the app is blank.
  if (!found && requested.startsWith("assets/")) return json(res, 404, { error: "not_found" });
  const path = found ? candidate : join(webDir, "index.html");

  // The app holds the device token in storage, so it runs only its own scripts
  // (blob documents inherit this) and cannot be framed. What it frames comes
  // from here too: an agent's page can't send its frame anywhere else, which
  // would carry off whatever it put in the address.
  res.setHeader(
    "content-security-policy",
    "script-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'self'; frame-ancestors 'none'",
  );
  const immutable = path.includes(`${sep}assets${sep}`);
  await sendFile(res, path, immutable ? "public, max-age=31536000, immutable" : "no-cache");
}

/**
 * Streams a regular file, or answers 404.
 *
 * The length comes from the descriptor the bytes are read through, and the
 * read stops there, so a file the agent rewrites mid-download cannot be sent
 * with a length that no longer matches its body.
 */
async function sendFile(res: ServerResponse, path: string, cacheControl: string): Promise<void> {
  const file = await openRegularFile(path);
  if (!file) return json(res, 404, { error: "not_found" });

  res.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
    "content-length": file.size,
    [FILE_SIZE_HEADER]: file.size,
    "cache-control": cacheControl,
  });
  if (file.size === 0) {
    await file.handle.close();
    res.end();
    return;
  }
  // `pipeline`, not `pipe`: only it closes the file when the client leaves
  // mid-download, and leaving is routine rather than a failure to report.
  await pipeline(file.handle.createReadStream({ end: file.size - 1 }), res).catch(() => {});
}

/** Non-blocking, so naming a FIFO answers 404 instead of hanging the request. */
async function openRegularFile(path: string): Promise<{ handle: FileHandle; size: number } | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  const stats = await handle.stat().catch(() => null);
  if (stats?.isFile()) return { handle, size: stats.size };
  await handle.close();
  return null;
}

async function pair(ctx: RouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req, SMALL_BODY_BYTES);
  const token = typeof body?.pairingToken === "string" ? body.pairingToken : undefined;
  const label = typeof body?.label === "string" ? body.label.slice(0, 64) : "unnamed device";
  if (!token) return json(res, 400, { error: "bad_request" });

  const result = ctx.auth.redeemPairing(token, label);
  // One response for a bad token and an expired one: an attacker learns
  // nothing about which pairing codes ever existed.
  if (!result) return json(res, 401, { error: "invalid_pairing_token" });

  json(res, 200, {
    deviceToken: result.deviceToken,
    deviceId: result.device.id,
    serverVersion: SERVER_VERSION,
    wireVersion: WIRE_VERSION,
  });
}

/**
 * Registers a Web Push subscription against the calling device.
 *
 * Only the endpoint and the two client keys are stored: the daemon is the
 * sender, so it needs nothing else, and holding less means a leaked file wakes
 * fewer phones.
 */
async function pushSubscribe(
  ctx: RouteContext,
  deviceId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJson(req, SMALL_BODY_BYTES);
  const endpoint = typeof body?.endpoint === "string" ? body.endpoint : undefined;
  const keys = body?.keys as { p256dh?: unknown; auth?: unknown } | undefined;
  const p256dh = typeof keys?.p256dh === "string" ? keys.p256dh : undefined;
  const auth = typeof keys?.auth === "string" ? keys.auth : undefined;
  if (!endpoint || !p256dh || !auth || !/^https:\/\//.test(endpoint)) {
    return json(res, 400, { error: "bad_request" });
  }

  const record = ctx.push.subscribe(deviceId, { endpoint, keys: { p256dh, auth } });
  json(res, 200, { id: record.id });
}

/**
 * Directory listing for the session-creation picker.
 *
 * Rooted at the home directory: the daemon already runs arbitrary code as the
 * user, but browsing the whole filesystem from a phone is a bigger surface
 * than the feature needs, and `/` is never where a project lives.
 *
 * Ordered by the most recent pi session at or below each entry, then by name:
 * the directory someone wants next is nearly always one they worked in.
 */
async function listDirs(ctx: RouteContext, url: URL, res: ServerResponse): Promise<void> {
  // Project mode roots the browse at the project and includes files: it
  // answers "what is in this project", not "where do I start a session".
  const project = namesProject(url);
  const root = project ? await projectRoot(ctx, url) : homedir();
  if (!root) return json(res, 404, { error: "unknown_session" });
  const withFiles = project && url.searchParams.get("files") === "1";

  const requested = url.searchParams.get("path") ?? root;
  const path = containedPath(root, requested);
  if (!path) return json(res, 404, { error: "not_found" });

  let dirents;
  try {
    dirents = await readdir(path, { withFileTypes: true });
  } catch {
    return json(res, 404, { error: "not_found" });
  }

  if (withFiles) return json(res, 200, treeListing(root, path, dirents));

  const recency = await sessionRecency(ctx.config.sessionDir);
  const entries = dirents
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => {
      const child = join(path, d.name);
      return { name: d.name, path: child, lastSessionAt: lastSessionAt(recency, child) };
    })
    .sort((a, b) => (b.lastSessionAt ?? 0) - (a.lastSessionAt ?? 0) || a.name.localeCompare(b.name));

  json(res, 200, directoryListing(root, path, entries));
}

/** Session directory name -> last write, for every project pi knows about. */
async function sessionRecency(sessionDir: string): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  let dirents;
  try {
    dirents = await readdir(sessionDir, { withFileTypes: true });
  } catch {
    return found;
  }
  await Promise.all(
    dirents
      .filter((d) => d.isDirectory())
      .map(async (d) => {
        try {
          found.set(d.name, (await stat(join(sessionDir, d.name))).mtimeMs);
        } catch {
          // A directory that vanished mid-listing simply has no recency.
        }
      }),
  );
  return found;
}

/**
 * Newest session in the subtree, so a parent like `~/Code` sorts by the work
 * inside it. pi's name encoding is lossy, so a sibling whose name starts with
 * this one plus `-` can bleed in; that only ever perturbs the ordering.
 */
function lastSessionAt(recency: Map<string, number>, cwd: string): number | null {
  const key = sessionDirName(cwd);
  const subtree = key.slice(0, -2) + "-";
  let newest = 0;
  for (const [name, mtime] of recency) {
    if (name === key || name.startsWith(subtree)) newest = Math.max(newest, mtime);
  }
  return newest || null;
}

/**
 * Git state for a session's working directory.
 *
 * Ambient state of the cwd, not conversation state, so it is served here
 * rather than injected into the entry stream, where non-entry data would break
 * the cursor. Remote operations run non-interactively, so a missing credential
 * fails with a message instead of blocking on a prompt no one can answer.
 */
async function gitRoute(
  ctx: RouteContext,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const cwd = await projectRoot(ctx, url);
  if (!cwd) return json(res, 404, { error: "not_found" });

  try {
    if (req.method === "GET" && url.pathname === "/git/status") {
      const status = await gitStatus(cwd, { fresh: url.searchParams.get("fresh") === "1" });
      // A cwd that is not a repository is a normal answer, not an error: the
      // client says so rather than hiding, because `init` is the fix.
      return json(res, 200, { status });
    }
    if (req.method === "GET" && url.pathname === "/git/diff") {
      const result = await gitDiff(cwd, {
        path: url.searchParams.get("path") ?? undefined,
        staged: url.searchParams.get("staged") === "1",
        commit: url.searchParams.get("commit") ?? undefined,
        stash: url.searchParams.get("stash") ?? undefined,
      });
      return json(res, 200, result ?? { diff: null });
    }
    if (req.method === "GET" && url.pathname === "/git/log") {
      const limit = Number(url.searchParams.get("limit") ?? 30);
      const skip = Number(url.searchParams.get("skip") ?? 0);
      const commits = await gitLog(cwd, {
        limit: Number.isFinite(limit) ? limit : 30,
        skip: Number.isFinite(skip) ? skip : 0,
        ref: url.searchParams.get("ref") ?? undefined,
      });
      return json(res, 200, { commits });
    }
    if (req.method === "GET" && url.pathname === "/git/branches") {
      return json(res, 200, { branches: await gitBranches(cwd) });
    }
    if (req.method === "GET" && url.pathname === "/git/stashes") {
      return json(res, 200, { stashes: await gitStashes(cwd) });
    }
    if (req.method === "POST" && url.pathname === "/git/action") {
      const action = parseGitAction(await readJson(req, GIT_ACTION_BYTES));
      if (!action) return json(res, 400, { error: "bad_request" });
      // The recomputed status rides back on the response so the client never
      // needs a follow-up round trip to redraw.
      const result = await gitAction(cwd, action);
      return json(res, 200, { status: result?.status ?? null, output: result?.output ?? "" });
    }
  } catch (error) {
    if (error instanceof GitError) return json(res, 422, { error: "git_failed", message: error.message });
    throw error;
  }
  return json(res, 404, { error: "not_found" });
}

/**
 * Fuzzy file search inside a session's cwd, for the composer's `@` picker.
 *
 * Scoped to the session rather than to home: what is being completed is an
 * argument the agent will read, and the agent works in one directory.
 */
async function findFiles(ctx: RouteContext, url: URL, res: ServerResponse): Promise<void> {
  const root = await projectRoot(ctx, url);
  if (!root) return json(res, 404, { error: "unknown_session" });

  const limit = Number(url.searchParams.get("limit") ?? 30);
  const files = await searchFiles(
    root,
    url.searchParams.get("q") ?? "",
    Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 100) : 30,
  );
  json(res, 200, { cwd: root, files: files.map((match) => match.path) });
}

async function serveFile(ctx: RouteContext, url: URL, res: ServerResponse): Promise<void> {
  if (!namesProject(url) || !url.searchParams.get("path")) {
    return json(res, 400, { error: "bad_request" });
  }
  // A path outside the project is reported as missing, not as forbidden:
  // the difference would confirm what exists on the machine.
  const path = await projectPath(ctx, url);
  if (!path) return json(res, 404, { error: "not_found" });
  // Never cached: the agent rewrites files under the same path constantly.
  await sendFile(res, path, "no-store");
}

/**
 * An image the transcript referred to by name.
 *
 * Named by content hash, so the bytes behind a name never change and the
 * device may keep them for good. Only names the store itself mints resolve,
 * which is the whole of the path containment here.
 */
function serveImage(ctx: RouteContext, url: URL, res: ServerResponse): void {
  const name = url.searchParams.get("name") ?? "";
  const path = ctx.images.path(name);
  if (!path) return json(res, 404, { error: "not_found" });
  const bytes = readFileSync(path);
  res.writeHead(200, {
    "content-type": IMAGE_CONTENT_TYPES[name.split(".").at(-1)!] ?? "application/octet-stream",
    "content-length": bytes.length,
    "cache-control": "private, max-age=31536000, immutable",
  });
  res.end(bytes);
}

/**
 * One version of an artifact, as bytes to save and never as a page: opened
 * at this address by itself, an agent's page would run as the app does. The
 * bytes behind a version never change, so a device may keep them for good.
 */
async function serveArtifact(ctx: RouteContext, url: URL, res: ServerResponse): Promise<void> {
  const path = ctx.artifacts.path(url.searchParams.get("id") ?? "", Number(url.searchParams.get("v")));
  if (!path) return json(res, 404, { error: "not_found" });
  res.setHeader("content-disposition", "attachment");
  res.setHeader("content-security-policy", "sandbox; default-src 'none'");
  // Stored under a hash alone, so it goes out as plain bytes.
  await sendFile(res, path, "private, max-age=31536000, immutable");
}

/**
 * The editor's view of a file: text plus everything needed to save it back.
 *
 * The etag is the save precondition, and the eol/trailing-newline flags are
 * restored on write so opening a CRLF file and changing one line does not
 * rewrite every line of it.
 */
async function serveFileText(ctx: RouteContext, url: URL, res: ServerResponse): Promise<void> {
  const path = await projectPath(ctx, url);
  if (!path) return json(res, 404, { error: "not_found" });

  const file = await readTextFile(path);
  if (!file) return json(res, 404, { error: "not_found" });
  res.setHeader("cache-control", "no-store");
  json(res, 200, file);
}

async function saveFile(
  ctx: RouteContext,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = await projectPath(ctx, url);
  if (!path) return json(res, 404, { error: "not_found" });

  const body = await readBody(req, MAX_EDIT_BYTES);
  if (!body) return json(res, 413, { error: "too_large" });

  const ifMatch = req.headers["if-match"];
  const outcome = await writeTextFile(path, body.toString("utf8"), {
    ifMatch: typeof ifMatch === "string" ? ifMatch : undefined,
    eol: url.searchParams.get("eol") === "crlf" ? "crlf" : "lf",
    trailingNewline: url.searchParams.get("nl") !== "0",
  });

  if (outcome.ok) {
    // Only a new path changes what the fuzzy index should return.
    if (outcome.created) invalidateFileIndex();
    res.setHeader("etag", outcome.etag);
    return json(res, 200, { etag: outcome.etag, bytes: outcome.bytes });
  }
  if (outcome.error === "conflict") {
    return json(res, 409, { error: "conflict", etag: outcome.etag });
  }
  if (outcome.error === "exists") return json(res, 409, { error: "exists" });
  return json(res, 413, { error: "too_large" });
}

/** The contained absolute path a project + `path` pair names, if any. */
async function projectPath(ctx: RouteContext, url: URL): Promise<string | null> {
  const requested = url.searchParams.get("path");
  if (!requested || !namesProject(url)) return null;
  const root = await projectRoot(ctx, url);
  return root ? containedPath(root, requested) : null;
}

/**
 * Directories first, then files, both alphabetical: a file tree, not a picker.
 * Nothing is hidden: build output and dependencies are exactly what someone
 * opens the tree to inspect, and listing one level at a time keeps it cheap.
 */
function treeListing(root: string, path: string, dirents: Dirent[]) {
  const entries = dirents
    .filter((d) => d.isDirectory() || d.isFile())
    .map((d) => ({ name: d.name, path: join(path, d.name), dir: d.isDirectory() }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));

  return directoryListing(root, path, entries);
}

function directoryListing<T>(root: string, path: string, entries: T[]) {
  return {
    root,
    path,
    name: basename(path) || path,
    parent: path === root ? null : dirname(path),
    entries,
  };
}

async function upload(
  ctx: RouteContext,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!namesProject(url)) return json(res, 400, { error: "bad_request" });

  const root = await projectRoot(ctx, url);
  if (!root) return json(res, 404, { error: "unknown_session" });

  // Without a `dir` it is a chat attachment, which goes to the system temp
  // folder as pi's pasted images do, out of the project altogether. With one,
  // the folder must already exist: an upload is not a way to create
  // directory trees.
  const requestedDir = url.searchParams.get("dir");
  let dir = requestedDir ? containedPath(root, requestedDir) : null;
  if (requestedDir) {
    const info = dir ? await stat(dir).catch(() => null) : null;
    if (!info?.isDirectory()) return json(res, 404, { error: "not_found" });
  }

  // Refused before a byte is read: the phone learns now, not after sending
  // the whole thing over a mobile link.
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > ctx.config.maxUploadBytes) return refuseBody(res, 413, { error: "too_large" });

  const attachment = !dir;
  dir ??= await attachmentDir();
  const outcome = await receiveUpload(req, dir, url.searchParams.get("name"), ctx.config.maxUploadBytes);
  if (!outcome.ok) {
    if (attachment) await rmdir(dir).catch(() => {});
    if (outcome.error === "aborted") return;
    return refuseBody(res, outcome.error === "too_large" ? 413 : 409, { error: outcome.error });
  }
  if (attachment) {
    // The agent gets the whole path, since the file is outside the project.
    // `relativePath` is what apps put in the prompt, so it carries the same.
    return json(res, 200, { path: outcome.path, relativePath: outcome.path, bytes: outcome.bytes });
  }
  invalidateFileIndex(root);
  json(res, 200, {
    path: outcome.path,
    // The path is already resolved, so the root has to be too.
    relativePath: relative(containedPath(root, ".") ?? root, outcome.path),
    bytes: outcome.bytes,
  });
}

/**
 * Answers without reading the rest of the body.
 *
 * Closing the connection is what stops the client sending; destroying the
 * socket instead would lose the answer and leave the phone with a bare
 * network error.
 */
function refuseBody(res: ServerResponse, status: number, body: unknown): void {
  res.setHeader("connection", "close");
  json(res, status, body);
}

/**
 * Cross-origin access for the PWA.
 *
 * The app is served from a different port (a dev server now, a static host
 * later), so every call here is cross-origin. Authorisation is a bearer token
 * the browser never sends on its own, and credentials are never allowed, so a
 * hostile page gains nothing from being able to make the request.
 */
function cors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (!origin) return;
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("vary", "origin");
  res.setHeader("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
  res.setHeader("access-control-allow-headers", "authorization, content-type, if-match");
  res.setHeader("access-control-expose-headers", `etag, ${FILE_SIZE_HEADER}`);
  res.setHeader("access-control-max-age", "600");
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Stop reading rather than buffering the whole oversized body first.
    if (size > limit) {
      req.destroy();
      return null;
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(
  req: IncomingMessage,
  limit: number,
): Promise<Record<string, unknown> | null> {
  const body = await readBody(req, limit);
  if (!body) return null;
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Background jobs, for the harness in a session pios started. A job belongs
 * to the session that started it, and only that session can see or stop it.
 */
async function jobRoute(ctx: RouteContext, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const jobs = ctx.jobs;
  if (!jobs) return json(res, 404, { error: "not_found" });
  if (!jobs.checkToken(bearerToken(req.headers.authorization))) return json(res, 401, { error: "unauthorized" });
  if (req.method !== "POST") return json(res, 405, { error: "method_not_allowed" });
  const body = await readJson(req, GIT_ACTION_BYTES);
  const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
  if (!sessionId) return json(res, 400, { error: "bad_request", message: "sessionId is required" });

  if (url.pathname === "/jobs/start") {
    const command = typeof body?.command === "string" ? body.command.trim() : "";
    if (!command) return json(res, 400, { error: "bad_request", message: "command is required" });
    const home = ctx.registry.get(sessionId)?.info.cwd || (await ctx.index.find(sessionId))?.cwd;
    if (!home) return json(res, 404, { error: "unknown_session" });
    const cwd = typeof body?.cwd === "string" && body.cwd.trim() ? resolvePath(home, body.cwd.trim()) : home;
    const timeoutMinutes = typeof body?.timeoutMinutes === "number" ? body.timeoutMinutes : undefined;
    try {
      const job = jobs.start({ sessionId, command, cwd, timeoutMinutes });
      return json(res, 200, { job: jobView(jobs, job.id) });
    } catch (error) {
      if (error instanceof JobLimitError) return json(res, 429, { error: "too_many_jobs", message: error.message });
      throw error;
    }
  }

  const id = typeof body?.jobId === "string" ? body.jobId : "";
  const job = jobs.get(id);
  if (!job || job.sessionId !== sessionId) return json(res, 404, { error: "unknown_job", message: `no job ${id} in this session` });
  if (url.pathname === "/jobs/status") return json(res, 200, { job: jobView(jobs, id) });
  if (url.pathname === "/jobs/stop") {
    jobs.stop(id, "agent");
    return json(res, 200, { job: jobView(jobs, id) });
  }
  return json(res, 404, { error: "not_found" });
}

/**
 * Sub-sessions, for the harness in a session pios started: start one, check
 * on it or wait for it, and read any session's last messages. The same token
 * as the job routes; the session asking names itself.
 */
async function subSessionRoute(ctx: RouteContext, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const host = ctx.subSessions;
  if (!host || !ctx.jobs || !ctx.startSubSession) return json(res, 404, { error: "not_found" });
  if (!ctx.jobs.checkToken(bearerToken(req.headers.authorization))) return json(res, 401, { error: "unauthorized" });
  if (req.method !== "POST") return json(res, 405, { error: "method_not_allowed" });
  const body = await readJson(req, GIT_ACTION_BYTES);
  const asker = typeof body?.sessionId === "string" ? body.sessionId : "";
  if (!asker) return json(res, 400, { error: "bad_request", message: "sessionId is required" });
  const runner = ctx.chats?.find(asker);
  const sessionId = runner?.chat.id ?? asker;
  const text = (key: string) => (typeof body?.[key] === "string" ? (body[key] as string).trim() : "");

  if (url.pathname === "/agent/sessions/start") {
    const prompt = text("prompt");
    if (!prompt) return json(res, 400, { error: "bad_request", message: "prompt is required" });
    try {
      const record = await ctx.startSubSession(sessionId, {
        prompt,
        name: text("name") || undefined,
        cwd: text("cwd") || undefined,
        worktree: text("worktree") || undefined,
        todo: typeof body?.todo === "number" ? body.todo : undefined,
        project: text("project") || undefined,
      });
      const project = record.byPilot ? ctx.chats?.projectOf(record.id) : undefined;
      return json(res, 200, { session: { ...subSessionView(host, record.id), project } });
    } catch (error) {
      if (error instanceof SubSessionLimitError) return json(res, 429, { error: "refused", message: error.message });
      throw error;
    }
  }

  if (url.pathname === "/agent/sessions/result") {
    const asked = text("id");
    const record = host.find(sessionId, asked);
    if (!record) {
      return json(res, 404, { error: "unknown_session", message: `no sub-session ${asked} started by this session` });
    }
    const id = record.id;
    const waitSeconds = typeof body?.waitSeconds === "number" ? Math.min(Math.max(body.waitSeconds, 0), 600) : 0;
    const deadline = Date.now() + waitSeconds * 1000;
    while (host.get(id)?.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
    }
    return json(res, 200, { session: subSessionView(host, id) });
  }

  if (url.pathname === "/agent/sessions/read") {
    const target = text("target");
    const last = typeof body?.lastMessages === "number" ? Math.min(Math.max(Math.round(body.lastMessages), 1), 100) : 20;
    const found = await findSession(ctx, host, sessionId, target);
    if ("error" in found) return json(res, 404, { error: "unknown_session", message: found.error });
    const match = found;
    const transcript = match.file ? readTranscript(match.file) : null;
    const entries = transcript?.entries ?? (await ctx.registry.get(match.id)?.getEntries())?.entries ?? [];
    return json(res, 200, {
      session: { id: shortId(match.id), handle: host.find(sessionId, match.id)?.handle, name: match.name, cwd: match.cwd },
      text: transcriptText(entries, last),
    });
  }

  if (url.pathname === "/agent/sessions/notes") {
    const notes = ctx.chats?.notes(sessionId);
    if (!notes) return json(res, 403, { error: "forbidden", message: "this session is part of no project" });
    if (typeof body?.write !== "string") return json(res, 200, { notes: await notes.read(sessionId) });
    const result = await notes.write(sessionId, body.write);
    return json(res, "error" in result ? 409 : 200, "error" in result ? { error: "refused", message: result.error } : result);
  }

  if (url.pathname === "/agent/sessions/artifact") {
    const record = ctx.registry.get(asker)?.info ?? (await ctx.index.find(asker));
    if (!record?.cwd) return json(res, 404, { error: "unknown_session", message: "this session is not one pios knows" });
    const asked = text("path");
    if (!asked) return json(res, 400, { error: "bad_request", message: "path is required" });
    const result = await ctx.artifacts.show({
      sessionId: asker,
      cwd: record.cwd,
      path: resolvePath(record.cwd, asked.replace(/^~(?=\/|$)/, homedir())),
      title: text("title") || undefined,
      update: text("update") || undefined,
      mayChange: (owner) => (ctx.chats?.sight(asker, owner) ?? "all") === "all",
    });
    return json(res, "error" in result ? 409 : 200, "error" in result ? { error: "refused", message: result.error } : result);
  }

  if (["projects", "message"].some((path) => url.pathname === `/agent/sessions/${path}`)) {
    if (!ctx.chats || sessionId !== ctx.chats.pilotId) return json(res, 403, { error: "forbidden", message: "only pilot can do that" });
    const result = await (url.pathname.endsWith("/message")
      ? messageProject(ctx.chats, text("project"), text("text"))
      : changeProjects(ctx.chats, host, { action: text("action"), project: text("project"), name: text("name"), folder: text("folder") }));
    return json(res, "error" in result ? 409 : 200, "error" in result ? { error: "refused", message: result.error } : result);
  }

  if (["list", "answer", "history", "todos"].some((path) => url.pathname === `/agent/sessions/${path}`)) {
    if (!ctx.chats || !runner || !ctx.answerSession) {
      return json(res, 403, { error: "forbidden", message: "only pilot and a project's chat can do that" });
    }
    const { chat } = runner;
    if (url.pathname === "/agent/sessions/todos") {
      const change = TodoChangeSchema.safeParse(body);
      if (!change.success) return json(res, 400, { error: "bad_request", message: "that is not a change to the todos" });
      const { add, update, remove } = change.data;
      const todos = ctx.chats.todos(chat);
      const result = add?.length || update?.length || remove?.length ? todos.apply(change.data) : { changed: [] };
      if ("error" in result) return json(res, 404, { error: "unknown_todo", message: result.error });
      return json(res, 200, { todos: todos.list(), changed: result.changed });
    }
    if (url.pathname === "/agent/sessions/history") {
      const number = (key: string) => (typeof body?.[key] === "number" ? (body[key] as number) : undefined);
      return json(res, 200, { text: await runner.history({ query: text("query"), before: number("before"), around: number("around"), limit: number("limit") }) });
    }
    if (url.pathname === "/agent/sessions/list") {
      const listing = await ctx.chats.list(chat, { folder: text("folder") || undefined });
      if ("error" in listing) return json(res, 404, { error: "unknown_folder", message: listing.error });
      return json(res, 200, listing);
    }
    const answers = Array.isArray(body?.answers) ? body.answers.filter((a): a is string => typeof a === "string") : [];
    if (!answers.some((a) => a.trim())) return json(res, 400, { error: "bad_request", message: "answers is required" });
    const found = await findSession(ctx, host, sessionId, text("target"));
    if ("error" in found) return json(res, 404, { error: "unknown_session", message: found.error });
    const result = ctx.answerSession(found.id, answers);
    if ("error" in result) return json(res, 409, { error: "not_answered", message: result.error });
    return json(res, 200, { session: { id: shortId(found.id), handle: host.find(sessionId, found.id)?.handle, name: found.name } });
  }
  return json(res, 404, { error: "not_found" });
}

/** Pilot's hand on the projects: it makes and names them, and is told how each stands. */
async function changeProjects(
  chats: AgentChats,
  host: SubSessionHost,
  request: { action: string; project: string; name: string; folder: string },
): Promise<{ projects: unknown[] } | { error: string }> {
  const { action, name, folder } = request;
  if (action === "create") {
    const made = await chats.createProject({ name, folder: folder || undefined });
    if ("error" in made) return made;
  } else if (action && action !== "list") {
    const wanted = request.project.toLowerCase();
    const found =
      action === "restore"
        ? chats.projects.list().find((p) => p.archivedAt && p.name.toLowerCase() === wanted) ?? { error: "No archived project has that name." }
        : chats.projects.find(request.project);
    if ("error" in found) return found;
    const change = { rename: { name }, archive: { archived: true }, restore: { archived: false } }[action];
    if (!change) return { error: `There is no action "${action}".` };
    const result = chats.projects.update(found.id, change);
    if ("error" in result) return result;
  }
  const tasks = host.list();
  return {
    projects: chats.projects.list().map((project) => {
      const own = tasks.filter((task) => task.parentId === project.id);
      return {
        projectId: project.id,
        name: project.name,
        cwd: project.cwd,
        archived: project.archivedAt !== undefined,
        waiting: own.filter((task) => task.waiting).length,
        running: own.filter((task) => task.busy && !task.waiting).length,
      };
    }),
  };
}

async function messageProject(chats: AgentChats, name: string, text: string): Promise<{ project: { projectId: string; name: string } } | { error: string }> {
  if (!text) return { error: "There is no message to pass on." };
  const project = chats.projects.find(name);
  if ("error" in project) return project;
  const result = await chats.passOn(project, text);
  return "error" in result ? result : { project: { projectId: project.id, name: project.name } };
}

/**
 * The session an agent means: one of its own sub-sessions by handle ("s1"),
 * a session by id or by the start of one (8 characters is plenty, as with
 * git commits), or by its exact name. A prefix or name that fits two
 * sessions is refused rather than guessed.
 */
async function findSession(
  ctx: RouteContext,
  host: SubSessionHost,
  askerId: string,
  target: string,
): Promise<{ id: string; name?: string; cwd: string; file?: string } | { error: string }> {
  if (!target) return { error: "name a session: s1, the start of its id, or its name" };
  const found = await matchSession(ctx, host, askerId, target);
  if ("error" in found || ctx.chats?.sight(askerId, found) !== "state") return found;
  return { error: `that is a task of the project "${ctx.chats.projectOf(found.id)}", whose own chat knows what is in it` };
}

async function matchSession(
  ctx: RouteContext,
  host: SubSessionHost,
  askerId: string,
  target: string,
): Promise<{ id: string; name?: string; cwd: string; file?: string } | { error: string }> {
  const visible = (id: string, cwd: string) => ctx.chats?.sight(askerId, { id, cwd }) !== "none";
  const sub = host.find(askerId, target);
  const exact = sub?.id ?? target;
  const one = async (id: string) => {
    const live = ctx.registry.get(id);
    const record = await ctx.index.find(id);
    const cwd = live?.info.cwd || record?.cwd || "";
    // Not there, as far as the one asking may know.
    if ((!live && !record) || !visible(id, cwd)) return null;
    return { id, name: live?.info.name ?? record?.name, cwd, file: live?.info.sessionFile ?? record?.path };
  };
  const direct = await one(exact);
  if (direct) return direct;
  const all = (await allSessions(ctx)).filter((s) => visible(s.id, s.cwd));
  const wanted = target.toLowerCase();
  // Not only hex: the apps make ids of their own for the sessions they start.
  const prefixed = wanted.length >= 4 ? all.filter((s) => s.id.toLowerCase().startsWith(wanted)) : [];
  if (prefixed.length > 1) return { error: `${prefixed.length} sessions start with ${target}; give more of the id` };
  const named = all.filter((s) => s.name?.toLowerCase() === wanted);
  const fits = new Set([...prefixed, ...named].map((s) => s.id));
  if (fits.size === 1) return (await one([...fits][0]!)) ?? { error: `no session ${target}` };
  if (prefixed.length) return { error: `"${target}" is the start of one session's id and the name of another; give more of the id` };
  if (named.length > 1) return { error: `${named.length} sessions are named "${target}"; give the start of its id instead` };
  return { error: `no session matches "${target}"` };
}

/** Every session the daemon knows: those on disk and those not written yet. */
async function allSessions(ctx: RouteContext): Promise<{ id: string; name?: string; cwd: string }[]> {
  const page = await ctx.index.list({
    limit: Number.MAX_SAFE_INTEGER,
    // A chat goes by one id, whichever pi sessions are behind it.
    exclude: (id) => (ctx.chats?.find(id)?.chat.id ?? id) !== id,
  });
  const seen = new Set(page.sessions.map((s) => s.id));
  const live = ctx.registry.list().filter((info) => !seen.has(info.id)).map((info) => ({ id: info.id, name: info.name, cwd: info.cwd }));
  // A running session's name is its pi's, which a rename reaches first.
  const named = page.sessions.map((s) => ({ id: s.id, name: ctx.registry.get(s.id)?.info.name ?? s.name, cwd: s.cwd }));
  return [...named, ...live];
}

/** The start of a session id, which is all an agent needs to name it. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

function subSessionView(host: SubSessionHost, id: string) {
  const record = host.get(id)!;
  const live = host.list().find((s) => s.sessionId === id);
  return {
    handle: record.handle,
    // For the harness to keep with the call, where the apps find it; the
    // model only ever sees the handle.
    sessionId: record.id,
    name: record.name,
    cwd: record.cwd,
    status: record.status,
    waitingOnUser: live?.waiting ?? false,
    activity: live?.activity,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    answer: record.status === "running" ? undefined : record.answer ?? "",
  };
}

function jobView(jobs: JobHost, id: string) {
  const job = jobs.get(id)!;
  return {
    id: job.id,
    command: job.command,
    cwd: job.cwd,
    status: job.status,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    exitCode: job.exitCode,
    logPath: job.logPath,
    tail: jobs.tail(id, 30),
  };
}

