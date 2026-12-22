import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PanelItem, PanelLayout, ServerFrame } from "@pios/protocol";
import { makeRepo, startPicode, type PicodeHarness, type SocketClient } from "./picode-helpers.ts";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let h: PicodeHarness;
let project: string;
let client: SocketClient;
let sessionId: string;
before(async () => {
  h = await startPicode();
  project = makeRepo(h.dir);
  client = await h.connect();
  await client.hello();
  sessionId = await startSession();
});
after(async () => {
  client.close();
  await h.close();
});

async function startSession(): Promise<string> {
  const id = crypto.randomUUID();
  await client.reply(client.send({ type: "session_create", sessionId: id, cwd: project, mode: "full", prompt: "hello", worktree: false }));
  await client.reply(client.send({ type: "session_open", sessionId: id }));
  return id;
}

const ask = (fields: Record<string, unknown>) => client.reply(client.send({ type: "panel", sessionId, action: "show", ...fields }));

async function show(fields: Record<string, unknown>): Promise<string> {
  const reply = await ask(fields);
  assert.equal(reply.type, "panel_tab", JSON.stringify(reply));
  return (reply as Extract<ServerFrame, { type: "panel_tab" }>).tabId;
}

async function refusal(fields: Record<string, unknown>): Promise<string> {
  const reply = await ask(fields);
  assert.equal(reply.type, "error", JSON.stringify(reply));
  return (reply as Extract<ServerFrame, { type: "error" }>).message;
}

async function read(tab: string, etag = ""): Promise<PanelItem> {
  const path = `/panel/item?session=${sessionId}&tab=${tab}&etag=${encodeURIComponent(etag)}`;
  const reply = await client.reply(client.send({ type: "http_request", request: { method: "GET", path } }));
  assert.ok(reply.type === "http_response" && reply.status === 200, JSON.stringify(reply));
  return JSON.parse(reply.body) as PanelItem;
}

function lastLayout(): PanelLayout {
  const frame = client.frames.findLast((f) => f.type === "panel_layout" && f.sessionId === sessionId);
  return (frame as Extract<ServerFrame, { type: "panel_layout" }>).layout;
}

test("content opens as an active tab, titled by its heading, and can be replaced", async () => {
  const id = await show({ content: "# The plan\n\n1. go" });
  assert.equal(lastLayout().active, id);
  assert.deepEqual(lastLayout().tabs.at(-1), { id, kind: "markdown", state: { title: "The plan" } });
  const first = await read(id);
  assert.equal(first.text, "# The plan\n\n1. go");
  assert.equal((await read(id, first.etag)).unchanged, true);
  assert.equal(await show({ tabId: id, content: "done" }), id);
  assert.equal((await read(id, first.etag)).text, "done");
});

test("the kind follows from the path, and a line can be pointed at", async () => {
  writeFileSync(join(project, "a.rs"), "one\ntwo\n");
  writeFileSync(join(project, "shot.png"), Buffer.from(PIXEL, "base64"));
  const file = await read(await show({ path: "a.rs:2" }));
  assert.deepEqual([file.kind, file.path, file.line, file.text], ["file", "a.rs", 2, "one\ntwo\n"]);
  assert.equal((await read(await show({ path: "README.md" }))).kind, "markdown");
  assert.deepEqual((await read(await show({ path: "shot.png" }))).image, { mediaType: "image/png", data: PIXEL });
});

test("showing a file again returns to its tab, which follows the file", async () => {
  writeFileSync(join(project, "live.txt"), "before");
  const id = await show({ path: "live.txt" });
  const { etag } = await read(id);
  assert.equal(await show({ path: "live.txt" }), id);
  writeFileSync(join(project, "live.txt"), "afterwards");
  assert.equal((await read(id, etag)).text, "afterwards");
  const count = lastLayout().tabs.filter((tab) => tab.id === id).length;
  assert.equal(count, 1);
});

test("a path diffs against HEAD, and only changes count as news", async () => {
  writeFileSync(join(project, "README.md"), "hello\nthere\n");
  const id = await show({ kind: "diff", path: "." });
  const diff = await read(id);
  assert.match(diff.text!, /^\+there$/m);
  assert.equal((await read(id, diff.etag)).unchanged, true);
  writeFileSync(join(project, "README.md"), "hello\nyou\n");
  assert.match((await read(id, diff.etag)).text!, /^\+you$/m);
});

async function save(tab: string, text: string, etag: string) {
  const request = { method: "POST", path: `/panel/item?session=${sessionId}&tab=${tab}`, body: JSON.stringify({ text, etag }) };
  const reply = await client.reply(client.send({ type: "http_request", request }));
  assert.ok(reply.type === "http_response");
  return { status: reply.status, ...(JSON.parse(reply.body) as { etag?: string; error?: string }) };
}

test("a file tab saves, keeping the file's line endings and last newline", async () => {
  const path = join(project, "crlf.txt");
  writeFileSync(path, "a\r\nb\r\n");
  const id = await show({ path: "crlf.txt" });
  const { etag } = await read(id);
  const saved = await save(id, "a\nc", etag);
  assert.equal(saved.status, 200);
  assert.equal(readFileSync(path, "utf8"), "a\r\nc\r\n");
  assert.equal((await read(id, saved.etag)).unchanged, true);
  writeFileSync(path, "no newline");
  assert.equal((await save(id, "still none", "*")).status, 200);
  assert.equal(readFileSync(path, "utf8"), "still none");
});

test("a save over someone else's change is refused unless forced", async () => {
  const path = join(project, "shared.txt");
  writeFileSync(path, "mine\n");
  const id = await show({ path: "shared.txt" });
  const { etag } = await read(id);
  writeFileSync(path, "the agent was here\n");
  assert.deepEqual(await save(id, "mine too", etag), { status: 409, error: "conflict" });
  assert.equal(readFileSync(path, "utf8"), "the agent was here\n");
  assert.equal((await save(id, "mine too", "*")).status, 200);
  assert.equal(readFileSync(path, "utf8"), "mine too\n");
});

test("only a file tab can be saved", async () => {
  assert.equal((await save(await show({ content: "x" }), "y", "*")).status, 404);
  assert.equal((await save("p999", "y", "*")).status, 404);
});

test("a url goes to the browser tab", async () => {
  assert.equal(await show({ kind: "url", path: "http://localhost:3000" }), "browser");
  const layout = lastLayout();
  assert.equal(layout.active, "browser");
  assert.equal(layout.tabs.find((tab) => tab.id === "browser")!.state!.url, "http://localhost:3000");
});

test("a client saving an older layout does not drop or revive tabs", async () => {
  const stale = lastLayout();
  const kept = await show({ content: "kept" });
  const closed = await show({ content: "closed" });
  const withBoth = lastLayout();
  await client.reply(client.send({ type: "panel_set_layout", sessionId, layout: { ...stale, active: "git" } }));
  assert.ok((await reopened()).tabs.some((tab) => tab.id === kept));
  await client.reply(client.send({ type: "panel", sessionId, action: "close", tabId: closed }));
  await client.reply(client.send({ type: "panel_set_layout", sessionId, layout: withBoth }));
  const layout = await reopened();
  assert.ok(!layout.tabs.some((tab) => tab.id === closed));
  assert.notEqual(layout.active, closed);
});

async function reopened(): Promise<PanelLayout> {
  await client.reply(client.send({ type: "session_open", sessionId }));
  return lastLayout();
}

test("mistakes are explained", async () => {
  assert.match(await refusal({ path: "nope.rs" }), /no file nope\.rs/);
  assert.match(await refusal({}), /content or a path/);
  assert.match(await refusal({ path: "." }), /directory/);
  assert.match(await refusal({ tabId: "p999", content: "x" }), /no tab p999/);
  assert.match(await refusal({ action: "close", tabId: "git" }), /no tab git/);
});

test("another session's tab is out of reach", async () => {
  const id = await show({ content: "mine" });
  const mine = sessionId;
  sessionId = await startSession();
  assert.match(await refusal({ action: "close", tabId: id }), /no tab/);
  sessionId = mine;
  assert.equal((await read(id)).text, "mine");
});

test("only this machine may show files from outside the session's folder", async () => {
  writeFileSync(join(h.dir, "outside.txt"), "secret");
  const path = join(h.dir, "outside.txt");
  assert.equal((await read(await show({ path }))).text, "secret");
  const { Panels } = await import("../src/panels.ts");
  const panels = new Panels({ metadata: h.server.metadata!, cwdOf: async () => project, announce: () => {} });
  await assert.rejects(panels.handle({ sessionId, action: "show", path }, false), /no file/);
});
