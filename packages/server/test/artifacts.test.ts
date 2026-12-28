import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ARTIFACT_MAX_BYTES, FILE_SIZE_HEADER, parseSessionResult, type ArtifactInfo, type ArtifactRef } from "@pios/protocol";
import { ArtifactStore, outsideLoads, type ShowResult } from "../src/artifacts.ts";
import { hello, nextSessionId, openSession, startHarness, type Harness, type TestClient } from "./helpers.ts";

const scratch = mkdtempSync(join(tmpdir(), "pios-artifacts-"));
let harness: Harness;
let client: TestClient;

before(async () => {
  harness = await startHarness(undefined, { harnessPath: "/opt/pios/packages/harness/index.ts" });
  client = await hello(harness);
});
after(async () => {
  client.close();
  await harness.close();
  rmSync(scratch, { recursive: true, force: true });
});

function made(result: ShowResult) {
  if ("error" in result) throw new Error(result.error);
  return result;
}

function file(name: string, text: string | Buffer): string {
  const path = join(scratch, name);
  writeFileSync(path, text);
  return path;
}

test("showing a file again adds a version only when it changed", async () => {
  const dir = join(scratch, "store");
  const store = new ArtifactStore(dir);
  const path = file("plan.md", "# Release plan\n\nShip it.");
  const show = (extra = {}) => store.show({ sessionId: "s", cwd: scratch, path, ...extra });

  const first = made(await show());
  assert.equal(first.artifact.title, "Release plan", "the document's own title stands in for one not given");
  assert.equal(first.artifact.kind, "markdown");
  assert.deepEqual([made(await show()).unchanged, made(await show()).artifact.version], [true, 1]);

  writeFileSync(path, "# Release plan\n\nShip it on Friday.");
  const second = made(await show({ title: "Plan" }));
  assert.deepEqual([second.artifact.id, second.artifact.version, second.artifact.title], [first.artifact.id, 2, "Plan"]);
  assert.equal(readFileSync(store.path(first.artifact.id, 1)!, "utf8"), "# Release plan\n\nShip it.", "the first is kept as it was");

  const elsewhere = made(await store.show({ sessionId: "other", cwd: scratch, path }));
  assert.notEqual(elsewhere.artifact.id, first.artifact.id, "another session's is its own");

  const again = new ArtifactStore(dir);
  assert.deepEqual(again.info(first.artifact.id), store.info(first.artifact.id), "it survives a restart");
  rmSync(path);
  assert.equal(readFileSync(again.path(first.artifact.id, 2)!, "utf8"), "# Release plan\n\nShip it on Friday.", "and the file going");
});

test("the newest ten versions are kept, and nothing of the rest", async () => {
  const dir = join(scratch, "capped");
  const store = new ArtifactStore(dir);
  let last: ArtifactRef | undefined;
  for (let n = 1; n <= 12; n++) {
    last = made(await store.show({ sessionId: "s", cwd: scratch, path: file("n.txt", `take ${n}`) })).artifact;
  }
  assert.equal(last!.version, 12);
  assert.deepEqual(store.info(last!.id)!.versions.map((v) => v.version), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(store.path(last!.id, 2), null);
  assert.equal(readdirSync(dir).filter((name) => name !== "index.json").length, 10);
});

test("another session carries one on only when it may see the first", async () => {
  const store = new ArtifactStore(join(scratch, "shared"));
  const { artifact } = made(await store.show({ sessionId: "one", cwd: "/a", path: file("m.html", "<title>Mock</title><p>1") }));
  const request = { sessionId: "two", cwd: "/b", path: file("m2.html", "<p>2"), update: artifact.id };
  const refused = await store.show({ ...request, mayChange: () => false });
  assert.deepEqual(refused, { error: `There is no artifact ${artifact.id}.` });

  let asked: unknown;
  const next = made(await store.show({ ...request, mayChange: (owner) => ((asked = owner), true) }));
  assert.deepEqual(asked, { id: "one", cwd: "/a" });
  assert.deepEqual([next.artifact.id, next.artifact.version, next.artifact.title], [artifact.id, 2, "Mock"]);
  file("m2.html", "<p>3");
  assert.equal(made(await store.show({ ...request, update: undefined })).artifact.version, 3, "the file it showed now belongs to it");
  assert.deepEqual(store.madeBy("two").map((a) => [a.id, a.version]), [[artifact.id, 3]]);
});

test("only a file with something in it, and not too much, can be shown", async () => {
  const store = new ArtifactStore(join(scratch, "refused"));
  const show = async (path: string) => {
    const result = await store.show({ sessionId: "s", cwd: scratch, path });
    return "error" in result ? result.error : "shown";
  };
  assert.match(await show(join(scratch, "missing.md")), /no file/);
  assert.match(await show(scratch), /is not a file/);
  assert.match(await show(file("empty.md", "")), /empty/);
  assert.match(await show(file("big.txt", Buffer.alloc(ARTIFACT_MAX_BYTES + 1, 97))), /over 10 MB/);
  const pipe = join(scratch, "pipe");
  execFileSync("mkfifo", [pipe]);
  assert.match(await show(pipe), /is not a file/);
});

test("the agent hears what its page can't load", () => {
  const page = `
    <script src="https://cdn.example/chart.js"></script><script src='app.js'></script>
    <link rel="stylesheet" href="//fonts.example/inter.css">
    <img src="data:image/png;base64,AAAA"><a href="https://example.com">fine: a link</a>
    <svg xmlns="http://www.w3.org/2000/svg"><use href="#dot"/></svg>
    <style>body { background: url(https://img.example/bg.png) }</style>
    <script>const data = await fetch("https://api.example/x"); import x from "https://esm.example/x";</script>`;
  assert.deepEqual(outsideLoads(page).sort(), [
    "//fonts.example/inter.css",
    "app.js",
    "https://api.example/x",
    "https://cdn.example/chart.js",
    "https://esm.example/x",
    "https://img.example/bg.png",
  ]);
});

async function show(sessionId: string, body: Record<string, unknown>, token = harness.server.jobs.token): Promise<Response> {
  return await fetch(`${harness.baseUrl}/agent/sessions/artifact`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ sessionId, ...body }),
  });
}

async function get(path: string, token: string | null = harness.deviceToken): Promise<Response> {
  return await fetch(`${harness.baseUrl}${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});
}

test("a device fetches a version as bytes to keep, and never as a page", async () => {
  const cwd = join(harness.dir, "shown");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "mock.html"), "<title>Mock</title><script>alert(1)</script>");
  const sessionId = await openSession(harness, cwd);
  assert.equal((await show(sessionId, { path: "mock.html" }, "wrong")).status, 401);
  assert.equal((await show(sessionId, { path: "gone.html" })).status, 409);
  assert.equal((await show("no-such-session", { path: "mock.html" })).status, 404);
  const { artifact } = (await (await show(sessionId, { path: "mock.html" })).json()) as { artifact: ArtifactRef };
  assert.equal(artifact.title, "Mock");

  const url = `/artifact?id=${artifact.id}&v=1`;
  for (const path of [url, `/artifacts?id=${artifact.id}`]) assert.equal((await get(path, null)).status, 401, path);
  const response = await get(url);
  assert.equal(await response.text(), "<title>Mock</title><script>alert(1)</script>");
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.equal(response.headers.get("content-disposition"), "attachment");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("content-security-policy")!, /^sandbox;/);
  assert.match(response.headers.get("cache-control")!, /^private.*immutable/);
  assert.equal(response.headers.get(FILE_SIZE_HEADER), String(artifact.bytes));

  const info = (await (await get(`/artifacts?id=${artifact.id}`)).json()) as ArtifactInfo;
  assert.deepEqual(info.versions.map(({ at, ...ref }) => ref), [artifact]);
  for (const bad of [`id=${artifact.id}&v=2`, `id=${artifact.id}`, "id=../auth&v=1", "id=__proto__&v=1"]) {
    assert.equal((await get(`/artifact?${bad}`)).status, 404, bad);
  }
});

test("the frame a page runs in is empty, public and shut off", async () => {
  const response = await get("/artifact-frame?v=1", null);
  assert.equal(response.status, 200);
  const policy = response.headers.get("content-security-policy")!;
  assert.match(policy, /^sandbox allow-scripts;/);
  assert.ok(!policy.includes("allow-same-origin"));
  for (const rule of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'self'"]) assert.ok(policy.includes(rule), rule);
});

test("a sub-session's answer brings what it made along", async () => {
  const cwd = join(harness.dir, "design");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "plan.md"), "# The plan");
  const parent = nextSessionId();
  await client.waitForCommand(
    client.send({ type: "prompt", sessionId: parent, create: { cwd, trustProject: false, mode: "full" }, messageId: "a-1", text: "SUBSESSIONS design: SHOW_ARTIFACT plan.md", images: [] }),
  );
  let answer = "";
  for (let i = 0; i < 200 && !answer; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const page = await harness.server.registry.get(parent)?.getEntries();
    for (const { message } of (page?.entries ?? []) as { message?: { role?: string; content?: unknown } }[]) {
      const text = typeof message?.content === "string" ? message.content : "";
      if (message?.role === "user" && text.startsWith("<pios-session")) answer = text;
    }
  }
  const [artifact] = parseSessionResult(answer)?.artifacts ?? [];
  assert.equal(artifact?.title, "The plan");
  assert.ok(answer.includes(`(artifact ${artifact!.id})`), "the agent can hand it on");
  assert.equal((await get(`/artifact?id=${artifact!.id}&v=1`)).status, 200);
});

test("a project's sessions can't change what was made outside it, nor find out that it exists", async () => {
  const [inside, outside] = ["garden", "elsewhere"].map((name) => join(harness.dir, name)) as [string, string];
  for (const cwd of [inside, outside]) {
    mkdirSync(cwd);
    writeFileSync(join(cwd, "a.md"), `# From ${cwd.split("/").at(-1)}`);
  }
  const project = nextSessionId();
  assert.ok(!("error" in harness.server.projects!.create({ id: project, name: "Garden", cwd: inside })));
  const started = await fetch(`${harness.baseUrl}/agent/sessions/start`, {
    method: "POST",
    headers: { authorization: `Bearer ${harness.server.jobs.token}`, "content-type": "application/json" },
    body: JSON.stringify({ sessionId: project, prompt: "hello" }),
  });
  const { session: task } = (await started.json()) as { session: { sessionId: string } };
  const other = await openSession(harness, outside);
  const third = await openSession(harness, outside);

  const { artifact } = (await (await show(other, { path: "a.md" })).json()) as { artifact: ArtifactRef };
  const refused = await show(task.sessionId, { path: "a.md", update: artifact.id });
  const unknown = await show(task.sessionId, { path: "a.md", update: "00000000" });
  assert.deepEqual([refused.status, unknown.status], [409, 409]);
  assert.equal(((await refused.json()) as { message: string }).message, `There is no artifact ${artifact.id}.`);

  writeFileSync(join(outside, "b.md"), "# Carried on");
  const next = (await (await show(third, { path: "b.md", update: artifact.id })).json()) as { artifact: ArtifactRef };
  assert.deepEqual([next.artifact.id, next.artifact.version], [artifact.id, 2]);
});
