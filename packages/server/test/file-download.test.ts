import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILE_SIZE_HEADER } from "@pios/protocol";
import { startHarness, openSession, type Harness } from "./helpers.ts";

let harness: Harness;
let cwd: string;
let sessionId: string;

before(async () => {
  harness = await startHarness();
  cwd = join(harness.dir, "download");
  mkdirSync(join(cwd, "folder"), { recursive: true });
  sessionId = await openSession(harness, cwd);
});
after(async () => {
  await harness.close();
});

function download(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${harness.baseUrl}/file?session=${sessionId}&path=${encodeURIComponent(path)}`, {
    ...init,
    headers: { authorization: `Bearer ${harness.deviceToken}` },
  });
}

/** Descriptors this process holds on `path`, read from procfs. */
function openHandlesOn(path: string): number {
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === path;
    } catch {
      return false;
    }
  }).length;
}

async function eventually(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("a file larger than one read arrives whole, with its length declared", async () => {
  const bytes = Buffer.alloc(3 * 1024 * 1024, "pios");
  writeFileSync(join(cwd, "large.bin"), bytes);

  const res = await download("large.bin");

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), String(bytes.length));
  assert.equal(res.headers.get(FILE_SIZE_HEADER), String(bytes.length));
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes));
});

test("a page on another origin may read the size", async () => {
  writeFileSync(join(cwd, "cors.txt"), "x");

  const res = await fetch(`${harness.baseUrl}/file?session=${sessionId}&path=cors.txt`, {
    headers: { authorization: `Bearer ${harness.deviceToken}`, origin: "http://phone.local:5173" },
  });

  const exposed = res.headers.get("access-control-expose-headers")?.split(/,\s*/) ?? [];
  assert.ok(exposed.includes(FILE_SIZE_HEADER));
  await res.arrayBuffer();
});

test("an empty file is an empty answer, not an error", async () => {
  writeFileSync(join(cwd, "empty.txt"), "");

  const res = await download("empty.txt");

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), "0");
  assert.equal(await res.text(), "");
});

test("a directory is not a file", async () => {
  const res = await download("folder");

  assert.equal(res.status, 404);
});

test("a FIFO answers 404 instead of hanging the request", { skip: process.platform === "win32" }, async () => {
  execFileSync("mkfifo", [join(cwd, "pipe")]);

  const res = await download("pipe", { signal: AbortSignal.timeout(2_000) });

  assert.equal(res.status, 404);
});

test("a download abandoned halfway releases the file", { skip: !existsSync("/proc/self/fd") }, async () => {
  const path = join(cwd, "abandoned.bin");
  writeFileSync(path, Buffer.alloc(32 * 1024 * 1024));
  const leaving = new AbortController();

  const res = await download("abandoned.bin", { signal: leaving.signal });
  await res.body!.getReader().read();
  assert.equal(openHandlesOn(path), 1, "the daemon is reading it");
  leaving.abort();

  await eventually(() => openHandlesOn(path) === 0, "the daemon to close the file");
});

test("a download nobody reads on does not hold up the daemon's shutdown", async () => {
  const own = await startHarness();
  const folder = join(own.dir, "stalled");
  mkdirSync(folder, { recursive: true });
  const session = await openSession(own, folder);
  writeFileSync(join(folder, "stalled.bin"), Buffer.alloc(32 * 1024 * 1024));
  const res = await fetch(`${own.baseUrl}/file?session=${session}&path=stalled.bin`, { headers: { authorization: `Bearer ${own.deviceToken}` } });
  assert.equal(res.status, 200);

  const late = new Promise((resolve) => setTimeout(resolve, 5_000, "late").unref());
  assert.notEqual(await Promise.race([own.close(), late]), "late");
  await assert.rejects(res.arrayBuffer());
});
