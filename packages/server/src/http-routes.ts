import { constants, readFileSync, statSync, type Dirent } from "node:fs";
import { open, readdir, rmdir, stat, type FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { sessionDirName, type SessionIndex, type SessionRegistry } from "@pios/pi-host";
import { ARTIFACT_FRAME_PATH, FILE_SIZE_HEADER, WIRE_VERSION } from "@pios/protocol";
import { agentRoute, isAgentRoute } from "./agent-routes.ts";
import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_HTML, type ArtifactStore } from "./artifacts.ts";
import { AuthStore, bearerToken, type DeviceRecord } from "./auth.ts";
import { gitBranches, gitDiff, gitLog, gitStashes, gitStatus, GitError } from "./git.ts";
import { gitAction, parseGitAction } from "./git-actions.ts";
import { cors, json, readBody, readJson, refuseBody } from "./http-io.ts";
import { invalidateFileIndex, searchFiles, searchPaths } from "./file-index.ts";
import { MAX_EDIT_BYTES, readTextFile, writeTextFile } from "./file-edit.ts";
import { containedPath } from "./paths.ts";
import { attachmentDir, receiveUpload } from "./uploads.ts";
import { IMAGE_CONTENT_TYPES, type ImageStore } from "./image-store.ts";
import type { PushStore } from "./push.ts";
import { SERVER_VERSION, type ServerConfig } from "./config.ts";
import type { ClaudeUsage } from "./usage.ts";
import type { JobHost } from "./jobs.ts";
import type { Stopped } from "./session-stopper.ts";
import type { SubSessionHost, SubSessionRecord } from "./sub-sessions.ts";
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
  /** Stops a session and all it has running, for the chat that asks. */
  stopSession?: (sessionId: string, askedBy: string) => Promise<Stopped | { error: string }>;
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
    await route(ctx, url, req, res);
  } catch (error) {
    console.error("[pios] request failed", error);
    if (res.headersSent) return void res.destroy();
    json(res, 500, { error: "internal" });
  }
}

async function route(ctx: RouteContext, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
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

  if (isAgentRoute(url)) return await agentRoute(ctx, url, req, res);

  const device = ctx.auth.verify(bearerToken(req.headers.authorization));
  if (!device) return json(res, 401, { error: "unauthorized" });
  await deviceRoute(ctx, device, url, req, res);
}

/** Everything a paired device may ask for. */
async function deviceRoute(
  ctx: RouteContext,
  device: DeviceRecord,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (url.pathname.startsWith("/git/")) return await gitRoute(ctx, url, req, res);

  switch (`${req.method} ${url.pathname}`) {
    case "GET /sessions":
      return json(res, 200, { sessions: ctx.registry.list() });
    // The VAPID public key is a public value by design: it identifies the
    // sender to the push service and authorises nothing on its own.
    case "GET /push/key":
      return json(res, 200, { publicKey: ctx.push.publicKey });
    case "POST /push/subscribe":
      return await pushSubscribe(ctx, device.id, req, res);
    case "POST /push/unsubscribe":
      return await pushUnsubscribe(ctx, req, res);
    case "GET /usage":
      return json(res, 200, { usage: await ctx.usage.get() });
    case "GET /settings":
      return json(res, 200, { settings: ctx.settings.get() });
    case "PUT /settings":
      return await saveSettings(ctx, req, res);
    case "GET /dirs":
      return await listDirs(ctx, url, res);
    case "GET /file":
      return url.searchParams.get("text") === "1" ? await serveFileText(ctx, url, res) : await serveFile(ctx, url, res);
    case "PUT /file":
      return await saveFile(ctx, url, req, res);
    case "GET /files":
      return await findFiles(ctx, url, res);
    case "GET /artifact":
      return await serveArtifact(ctx, url, res);
    case "GET /artifacts": {
      const info = ctx.artifacts.info(url.searchParams.get("id") ?? "");
      return info ? json(res, 200, info) : json(res, 404, { error: "not_found" });
    }
    case "GET /image":
      return serveImage(ctx, url, res);
    case "POST /upload":
      return await upload(ctx, url, req, res);
    default:
      return json(res, 404, { error: "not_found" });
  }
}

/** A numeric query parameter, or the fallback when it is missing or no number. */
function numberParam(url: URL, name: string, fallback: number): number {
  const value = Number(url.searchParams.get(name) ?? fallback);
  return Number.isFinite(value) ? value : fallback;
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

async function pushUnsubscribe(ctx: RouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req, SMALL_BODY_BYTES);
  const endpoint = typeof body?.endpoint === "string" ? body.endpoint : undefined;
  if (!endpoint) return json(res, 400, { error: "bad_request" });
  json(res, 200, { removed: ctx.push.unsubscribe(endpoint) });
}

async function saveSettings(ctx: RouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const settings = ctx.settings.update(await readJson(req, SMALL_BODY_BYTES));
  if (!settings) return json(res, 400, { error: "bad_request" });
  json(res, 200, { settings });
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
      const commits = await gitLog(cwd, {
        limit: numberParam(url, "limit", 30),
        skip: numberParam(url, "skip", 0),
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
 * Fuzzy file search inside a session's cwd.
 *
 * `mention=1` is the composer's `@` picker, which also takes directories and
 * paths outside the project, as pi's own does. That gives a paired device the
 * names of files anywhere the user can read, never what is in them.
 */
async function findFiles(ctx: RouteContext, url: URL, res: ServerResponse): Promise<void> {
  const root = await projectRoot(ctx, url);
  if (!root) return json(res, 404, { error: "unknown_session" });

  const limit = Math.min(Math.max(numberParam(url, "limit", 30), 1), 100);
  const query = url.searchParams.get("q") ?? "";
  const files =
    url.searchParams.get("mention") === "1"
      ? await searchPaths(root, query, limit)
      : (await searchFiles(root, query, limit)).map((match) => match.path);
  json(res, 200, { cwd: root, files });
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
