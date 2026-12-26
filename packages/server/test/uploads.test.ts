import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { attachmentDir, receiveUpload } from "../src/uploads.ts";
import { openSession, startHarness } from "./helpers.ts";

const body = (...chunks: string[]) => Readable.from(chunks.map((c) => Buffer.from(c))) as IncomingMessage;

test("each attachment gets a folder of its own in the temp folder", async () => {
  const a = await attachmentDir();
  const b = await attachmentDir();
  assert.equal(dirname(a), tmpdir());
  assert.match(basename(a), /^pios-upload-/);
  assert.notEqual(a, b);
  assert.deepEqual(readdirSync(a), []);
});

test("an upload is streamed to its name and leaves no temp file behind", async () => {
  // macOS reaches its temp folder through a symlink; the outcome has the real path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pios-receive-")));
  writeFileSync(join(dir, "a.txt"), "original");
  const outcome = await receiveUpload(body("new ", "bytes"), dir, "a.txt", 1024);
  assert.deepEqual(outcome, { ok: true, path: join(dir, "a (2).txt"), bytes: 9 });
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "original");
  assert.equal(readFileSync(join(dir, "a (2).txt"), "utf8"), "new bytes");
  assert.deepEqual(readdirSync(dir).sort(), ["a (2).txt", "a.txt"]);
});

test("a body past the limit is refused whatever it declared, and cleaned up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-receive-"));
  const outcome = await receiveUpload(body("12345", "67890"), dir, "big.bin", 8);
  assert.deepEqual(outcome, { ok: false, error: "too_large" });
  assert.deepEqual(readdirSync(dir), []);
});

test("a dropped connection leaves nothing that looks complete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-receive-"));
  const stream = new PassThrough();
  const pending = receiveUpload(stream as unknown as IncomingMessage, dir, "half.bin", 1024);
  stream.write("half");
  stream.destroy(new Error("ECONNRESET"));
  assert.deepEqual(await pending, { ok: false, error: "aborted" });
  assert.deepEqual(readdirSync(dir), []);
});

test("a disk failure is raised, not mistaken for a client that left", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores directory permissions");
  const dir = mkdtempSync(join(tmpdir(), "pios-receive-"));
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(receiveUpload(body("x"), dir, "a.txt", 1024), { code: "EACCES" });
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("an oversized upload is answered with 413 before it is read", async () => {
  const harness = await startHarness(undefined, { maxUploadBytes: 1024 });
  try {
    const cwd = join(harness.dir, "project");
    mkdirSync(cwd, { recursive: true });
    const session = await openSession(harness, cwd);
    const res = await fetch(`${harness.baseUrl}/upload?session=${session}&name=big.bin`, {
      method: "POST",
      headers: { authorization: `Bearer ${harness.deviceToken}` },
      body: Buffer.alloc(64 * 1024),
    });
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: "too_large" });
    assert.deepEqual(readdirSync(cwd), []);
  } finally {
    await harness.close();
  }
});
