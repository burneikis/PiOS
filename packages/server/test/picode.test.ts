import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_PATH } from "../src/modes.ts";
import { makeRepo, sleep, startPicode, writeTuiSession, type PicodeHarness } from "./picode-helpers.ts";

const BARE_FLAGS = ["--no-tools", "--no-skills", "--no-extensions", "--no-context-files", "--no-session"];
const newId = () => crypto.randomUUID();

let h: PicodeHarness;
let project: string;
before(async () => {
  h = await startPicode();
  project = makeRepo(h.dir);
});
after(async () => {
  await h.close();
});

test("the local socket is private and needs no token", async () => {
  assert.equal(statSync(join(h.dir, "home", "run")).mode & 0o777, 0o700);
  assert.equal(statSync(h.socketPath).mode & 0o777, 0o600);
  const client = await h.connect();
  const welcome = await client.hello();
  assert.equal(welcome.host?.local, true);
  assert.ok(welcome.host?.name);
  client.close();
});

test("a second daemon refuses a live socket, and a stale one is replaced", async () => {
  const other = await startPicode({ dir: mkdtempSync(join(tmpdir(), "picode-two-")) });
  try {
    const { PiosServer } = await import("../src/server.ts");
    const second = new PiosServer({
      port: 0,
      dataDir: join(other.dir, "second"),
      sessionDir: join(other.dir, "sessions"),
      agentDir: join(other.dir, "agent"),
      webDir: null,
      relayUrl: null,
      picode: {
        socketPath: other.socketPath,
        dbPath: ":memory:",
        modesPath: join(other.dir, "second", "modes.toml"),
        configPath: join(other.dir, "second", "config.toml"),
        worktreesRoot: join(other.dir, "wt"),
      },
    });
    await assert.rejects(second.listen(), /another daemon/);
    await second.close();
  } finally {
    await other.close();
  }
});

test("each mode starts pi with exactly its flags, and keeps them across sleep", async () => {
  const client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  const ids = { full: newId(), plain: newId(), bare: newId() };
  for (const [mode, sessionId] of Object.entries(ids)) {
    const cmd = client.send({ type: "session_create", sessionId, cwd: project, mode, prompt: "hello", worktree: false });
    const reply = await client.reply(cmd);
    assert.equal(reply.type, "session_created", JSON.stringify(reply));
  }
  const byId = (id: string) => h.launches().filter((l) => l.argv.includes(id) || l.argv.join(" ").includes(id));
  const full = byId(ids.full)[0]!.argv;
  const plain = byId(ids.plain)[0]!.argv;
  const at = full.indexOf("-e");
  assert.equal(full[at + 1], HARNESS_PATH);
  for (const flag of BARE_FLAGS) assert.ok(!full.includes(flag) && !plain.includes(flag), flag);
  assert.ok(!plain.includes("-e"));
  // Bare has no file, so no session id on its argv: find its launch by flags.
  const bare = h.launches().find((l) => BARE_FLAGS.every((f) => l.argv.includes(f)))!.argv;
  assert.ok(!bare.includes("--session-id") && !bare.includes("--session-dir"));
  assert.ok(!bare.includes("-e"));

  // Asleep and woken by the next prompt, Full keeps its harness.
  await client.row(ids.full, (r) => r.state === "done_unread");
  await (h.server.registry.get(ids.full) as unknown as { sleep(): Promise<void> }).sleep();
  const before = byId(ids.full).length;
  const cmd = client.send({ type: "prompt", sessionId: ids.full, messageId: "m", text: "again", images: [] });
  assert.equal((await client.reply(cmd)).type, "ack");
  const relaunch = byId(ids.full).slice(before)[0]!.argv;
  assert.equal(relaunch[relaunch.indexOf("-e") + 1], HARNESS_PATH);
  client.close();
});

test("a create replayed from an outbox does not start a second pi", async () => {
  const client = await h.connect();
  await client.hello();
  const sessionId = newId();
  const frame = { type: "session_create", commandId: `create-${sessionId}`, sessionId, cwd: project, mode: "plain", prompt: "once", worktree: false };
  client.send(frame);
  await client.reply(frame.commandId);
  const count = h.launches().filter((l) => l.argv.includes(sessionId)).length;
  const again = await h.connect();
  await again.hello();
  again.send(frame);
  const reply = await again.reply(frame.commandId);
  assert.equal(reply.type, "session_created");
  await sleep(300);
  assert.equal(h.launches().filter((l) => l.argv.includes(sessionId)).length, count);
  client.close();
  again.close();
});

test("inbox states: running, done until resolved, unread on request", async () => {
  const client = await h.connect();
  await client.hello();
  const sub = client.send({ type: "inbox_subscribe" });
  assert.equal((await client.reply(sub)).type, "inbox_snapshot");
  const sessionId = newId();
  client.send({ type: "session_create", sessionId, cwd: project, mode: "plain", prompt: "SLOW_TOOL please", worktree: false });
  const running = await client.row(sessionId, (r) => r.state === "running");
  assert.equal(running.origin, "alex");
  assert.equal(running.mode, "plain");
  assert.equal(running.branch, "main");
  // The stub's slow tool asks for approval: an extension dialog.
  const asking = await client.row(sessionId, (r) => r.state === "needs_you");
  assert.equal(asking.needsReason, "dialog");
  const request = (await client.waitFor((f) => f.type === "extension_ui_request" || f.type === "inbox_upsert", 100).catch(() => null), h.server.registry.get(sessionId)!.pendingDialogs[0]!);
  const answer = client.send({ type: "extension_ui_response", sessionId, requestId: request.id, confirmed: true });
  await client.reply(answer);
  const unread = await client.row(sessionId, (r) => r.state === "done_unread", 10_000);
  assert.equal(unread.unread, true);
  assert.ok(unread.lastLine.length > 0);

  const open = client.send({ type: "session_open", sessionId });
  const layout = await client.waitFor((f) => f.type === "panel_layout" && f.sessionId === sessionId);
  assert.deepEqual(layout.type === "panel_layout" && layout.layout.tabs, []);
  await client.reply(open);
  await client.row(sessionId, (r) => r.state === "done_unread" && !r.unread);
  await client.reply(client.send({ type: "session_resolve", sessionId }));
  await client.row(sessionId, (r) => r.state === "idle" && !r.archived);

  const mark = client.send({ type: "session_mark_unread", sessionId });
  await client.reply(mark);
  await client.row(sessionId, (r) => r.state === "done_unread" && r.unread);
  client.close();
});

test("a run that settles while a client watches is read, but still to resolve", async () => {
  const client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  const sessionId = newId();
  client.send({ type: "activity", visible: true, focused: true, appState: "active", sessionIds: [sessionId] });
  const cmd = client.send({ type: "session_create", sessionId, cwd: project, mode: "plain", prompt: "hi", worktree: false });
  await client.reply(cmd);
  await client.row(sessionId, (r) => r.state === "done_unread" && !r.unread, 10_000);
  client.close();
});

test("ask_user in Full: needs you (ask), answered from another client, closes everywhere, pushes", async () => {
  const desktop = await h.connect();
  await desktop.hello();
  desktop.send({ type: "inbox_subscribe" });
  const phone = await h.connect();
  await phone.hello();
  const sessionId = newId();
  await desktop.reply(desktop.send({ type: "session_create", sessionId, cwd: project, mode: "full", prompt: "ASK_USER now", worktree: false }));
  const open = desktop.send({ type: "session_open", sessionId });
  await desktop.reply(open);
  const row = await desktop.row(sessionId, (r) => r.state === "needs_you");
  assert.equal(row.needsReason, "ask");
  const request = await desktop.waitFor((f) => f.type === "extension_ui_request" && f.sessionId === sessionId && f.request.method === "select");
  assert.ok(request.type === "extension_ui_request");
  const push = h.pushes.find((p) => p.url.includes(sessionId));
  assert.ok(push, "needs-you push");
  assert.match(push!.body, /sort by last activity/);

  const phoneOpen = phone.send({ type: "session_open", sessionId });
  await phone.reply(phoneOpen);
  const answer = phone.send({ type: "extension_ui_response", sessionId, requestId: request.request.id, value: "Last activity" });
  assert.equal((await phone.reply(answer)).type, "ack");
  await desktop.waitFor((f) => f.type === "extension_ui_closed" && f.requestId === request.request.id);
  const result = await desktop.waitFor(
    (f) => f.type === "agent_event" && f.event.type === "tool_execution_end" && f.sessionId === sessionId,
  );
  assert.ok(result.type === "agent_event" && JSON.stringify(result.event).includes("Last activity"));
  await desktop.row(sessionId, (r) => r.state !== "needs_you" && r.state !== "running", 10_000);
  desktop.close();
  phone.close();
});

test("ask_user is not a tool in Plain", async () => {
  const client = await h.connect();
  await client.hello();
  const sessionId = newId();
  await client.reply(client.send({ type: "session_create", sessionId, cwd: project, mode: "plain", prompt: "ASK_USER now", worktree: false }));
  await client.reply(client.send({ type: "session_open", sessionId }));
  const end = await client.waitFor(
    (f) => f.type === "agent_event" && f.event.type === "tool_execution_end" && f.sessionId === sessionId,
  );
  assert.ok(end.type === "agent_event" && end.event.type === "tool_execution_end" && end.event.isError);
  client.close();
});

test("a run that fails after retries needs you, and the next run clears it", async () => {
  const client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  const sessionId = newId();
  client.send({ type: "session_create", sessionId, cwd: project, mode: "plain", prompt: "RATE_LIMIT", worktree: false });
  const retrying = await client.row(sessionId, (r) => r.state === "running" && r.lastLine.includes("429"), 15_000);
  assert.equal(retrying.needsReason, undefined);
  const failed = await client.row(sessionId, (r) => r.state === "needs_you", 15_000);
  assert.equal(failed.needsReason, "error");
  client.send({ type: "prompt", sessionId, messageId: "m2", text: "try again", images: [] });
  await client.row(sessionId, (r) => r.state === "done_unread", 10_000);
  client.close();
});

test("resolving a failed run clears it", async () => {
  const client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  const sessionId = newId();
  client.send({ type: "session_create", sessionId, cwd: project, mode: "plain", prompt: "RATE_LIMIT", worktree: false });
  await client.row(sessionId, (r) => r.state === "needs_you", 15_000);
  await client.reply(client.send({ type: "session_resolve", sessionId }));
  await client.row(sessionId, (r) => r.state === "idle");
  client.close();
});

test("archive hides, a prompt brings it back", async () => {
  const client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  const sessionId = newId();
  const create = client.send({ type: "session_create", sessionId, cwd: project, mode: "plain", prompt: "hi", worktree: false });
  await client.reply(create);
  await client.row(sessionId, (r) => r.state === "done_unread");
  await client.reply(client.send({ type: "session_archive", sessionId }));
  await client.waitFor((f) => f.type === "inbox_remove" && f.sessionId === sessionId);
  const all = await h.connect();
  await all.hello();
  const snap = await all.reply(all.send({ type: "inbox_subscribe", includeArchived: true }));
  assert.ok(snap.type === "inbox_snapshot" && snap.rows.find((r) => r.id === sessionId)?.archived);
  const since = client.frames.length;
  client.send({ type: "prompt", sessionId, messageId: "m", text: "back", images: [] });
  await client.waitFor((f) => f.type === "inbox_upsert" && f.row.id === sessionId && !f.row.archived, 5000, since);
  client.close();
  all.close();
});

test("a session started in the TUI appears within a second, as tui and idle", async () => {
  const client = await h.connect();
  await client.hello();
  await client.reply(client.send({ type: "inbox_subscribe" }));
  const id = "tui-session-1";
  const start = Date.now();
  writeTuiSession(h.dir, id, project, "fix the flaky test");
  const row = await client.row(id, () => true, 3000);
  assert.ok(Date.now() - start < 1500, `took ${Date.now() - start} ms`);
  assert.equal(row.origin, "tui");
  assert.equal(row.state, "idle");
  assert.equal(row.title, "fix the flaky test");
  assert.equal(row.lastLine, "done from the TUI");
  client.close();
});

test("another branch makes a worktree; the folder's own checkout never moves", async () => {
  const client = await h.connect();
  await client.hello();
  const named = newId();
  const reply = await client.reply(
    client.send({ type: "session_create", sessionId: named, cwd: project, branch: "feature-x", mode: "plain", prompt: "hi", worktree: false }),
  );
  assert.equal(reply.type, "session_created");
  const cwd = reply.type === "session_created" ? reply.cwd : "";
  assert.ok(cwd.startsWith(join(h.dir, "home", "worktrees", "proj")), cwd);
  assert.equal(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd }).toString().trim(), "feature-x");
  assert.equal(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: project }).toString().trim(), "main");
  assert.equal(h.launches().find((l) => l.argv.includes(named))!.cwd, cwd);

  const fresh = newId();
  const auto = await client.reply(
    client.send({ type: "session_create", sessionId: fresh, cwd: project, mode: "plain", prompt: "hi", worktree: true }),
  );
  const autoCwd = auto.type === "session_created" ? auto.cwd : "";
  const short = fresh.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
  assert.equal(autoCwd, join(h.dir, "home", "worktrees", "proj", short));
  assert.equal(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: autoCwd }).toString().trim(), `picode/${short}`);

  const same = await client.reply(
    client.send({ type: "session_create", sessionId: newId(), cwd: project, branch: "main", mode: "plain", prompt: "hi", worktree: false }),
  );
  assert.equal(same.type === "session_created" && same.cwd, project);
  client.close();
});

test("git and files ride http_request frames on the socket", async () => {
  const client = await h.connect();
  await client.hello();
  writeFileSync(join(project, "new.txt"), "x\n");
  const sessionId = newId();
  await client.reply(client.send({ type: "session_create", sessionId, cwd: project, mode: "plain", prompt: "", worktree: false }));
  const cmd = client.send({ type: "http_request", request: { method: "GET", path: `/git/status?session=${sessionId}` } });
  const reply = await client.reply(cmd);
  assert.equal(reply.type, "http_response");
  if (reply.type !== "http_response") return;
  assert.equal(reply.status, 200);
  assert.match(reply.body, /new\.txt/);
  client.close();
});

test("panel layout survives a daemon restart", async () => {
  const other = await startPicode({ dir: mkdtempSync(join(tmpdir(), "picode-layout-")) });
  try {
    const repo = makeRepo(other.dir);
    let client = await other.connect();
    await client.hello();
    const sessionId = newId();
    await client.reply(client.send({ type: "session_create", sessionId, cwd: repo, mode: "plain", prompt: "hi", worktree: false }));
    const layout = { tabs: [{ id: "browser", kind: "browser", state: { url: "http://localhost:5173/" } }, { id: "terminal", kind: "terminal" }], active: "browser", maximized: true };
    await client.reply(client.send({ type: "panel_set_layout", sessionId, layout }));
    client.close();
    await other.restart();
    client = await other.connect();
    await client.hello();
    client.send({ type: "session_open", sessionId });
    const got = await client.waitFor((f) => f.type === "panel_layout");
    assert.deepEqual(got.type === "panel_layout" && got.layout, layout);
    client.close();
  } finally {
    await other.close();
  }
});

test("a Bare session is a row while its process lives, and gone after", async () => {
  const client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  const sessionId = newId();
  await client.reply(client.send({ type: "session_create", sessionId, cwd: project, mode: "bare", prompt: "what is a rope?", worktree: false }));
  const row = await client.row(sessionId, (r) => r.mode === "bare");
  assert.equal(row.origin, "alex");
  assert.equal(existsSync(join(h.dir, "sessions")) && readFileSync(h.argvLog, "utf8").includes("--no-session"), true);
  await h.server.registry.dispose(sessionId);
  await client.waitFor((f) => f.type === "inbox_remove" && f.sessionId === sessionId);
  client.close();
});

test("a scripted client creates, opens, prompts and resolves over the socket", async () => {
  const client = await h.connect();
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  const sessionId = newId();
  const created = await client.reply(client.send({ type: "session_create", sessionId, cwd: project, mode: "full", prompt: "first", worktree: false }));
  assert.equal(created.type, "session_created");
  await client.reply(client.send({ type: "session_open", sessionId }));
  await client.waitFor((f) => f.type === "agent_event" && f.sessionId === sessionId && f.event.type === "agent_settled", 10_000);
  const since = client.frames.length;
  assert.equal((await client.reply(client.send({ type: "prompt", sessionId, messageId: "p2", text: "second", images: [] }))).type, "ack");
  await client.waitFor((f) => f.type === "agent_event" && f.event.type === "agent_settled", 5000, since);
  const entries = await client.reply(client.send({ type: "get_entries", sessionId }));
  assert.ok(entries.type === "entries" && JSON.stringify(entries.entries).includes("echo: second"));
  await client.reply(client.send({ type: "session_archive", sessionId }));
  await client.waitFor((f) => f.type === "inbox_remove" && f.sessionId === sessionId);
  client.close();
});

test("gm: the diff against the merge base shows the whole branch, not just the worktree", async () => {
  const repo = makeRepo(h.dir, "mb");
  const run = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  run("checkout", "-qb", "feature");
  writeFileSync(join(repo, "a.txt"), "committed on feature\n");
  run("add", "-A");
  run("commit", "-qm", "feature work");
  writeFileSync(join(repo, "b.txt"), "uncommitted\n");
  run("add", "b.txt");
  const client = await h.connect();
  await client.hello();
  const sessionId = newId();
  await client.reply(client.send({ type: "session_create", sessionId, cwd: repo, mode: "plain", prompt: "", worktree: false }));
  const reply = await client.reply(client.send({ type: "http_request", request: { method: "GET", path: `/git/diff?session=${sessionId}&mergeBase=1` } }));
  assert.ok(reply.type === "http_response" && reply.status === 200);
  const body = JSON.parse(reply.type === "http_response" ? reply.body : "{}");
  assert.equal(body.base, "main");
  assert.match(body.diff, /committed on feature/);
  assert.match(body.diff, /uncommitted/);
  client.close();
});
