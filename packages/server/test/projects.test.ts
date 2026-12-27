import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { messageText, parsePilotMessage, parseSessionQuestion, parseSessionResult, type Project, type ServerFrame } from "@pios/protocol";
import type { Notification } from "../src/notifier.ts";
import { ProjectStore } from "../src/projects.ts";
import { Worktrees } from "../src/worktrees.ts";
import { hello, nextSessionId, startHarness, type Harness, type TestClient } from "./helpers.ts";

const HARNESS = "/opt/pios/packages/harness/index.ts";

async function until<T>(check: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got as NonNullable<T>;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 30));
  }
}

function repo(path: string): string {
  mkdirSync(join(path, "app"), { recursive: true });
  writeFileSync(join(path, "app", "main.txt"), "one\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: path, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "one");
  return path;
}

test("projects keep their folder, chat and todos across a restart, and a name means one of them", () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-projects-"));
  const options = { foldersDir: join(dir, "folders"), now: () => 5 };
  const store = new ProjectStore(join(dir, "data"), options);
  const made = store.create({ id: "project-one", name: "  My  Garden " });
  assert.ok("project" in made && made.made);
  assert.equal(made.project.name, "My Garden");
  assert.equal(made.project.cwd, join(dir, "folders", "my-garden"));
  assert.ok(existsSync(made.project.cwd));
  made.project.todos.apply({ add: ["water it"] });
  made.project.begin("where it was");

  assert.match((store.create({ id: "project-two", name: "my garden" }) as { error: string }).error, /already a project "my garden"/);
  assert.match((store.create({ id: "project-two", name: " " }) as { error: string }).error, /needs a name/);
  assert.match((store.create({ id: "../../etc/x", name: "Sly" }) as { error: string }).error, /can't be used/);
  assert.match((store.create({ id: "project-two", name: "Lost", cwd: join(dir, "nowhere") }) as { error: string }).error, /no folder/);

  const again = new ProjectStore(join(dir, "data"), options);
  const [garden] = again.list();
  assert.equal(garden!.id, "project-one");
  assert.equal(garden!.current.handover, "where it was");
  assert.equal(garden!.todos.list()[0]!.text, "water it");
  assert.equal(again.find("MY GARDEN"), garden);

  // Put away, its name is free, and it can't come back while another has it.
  again.update("project-one", { archived: true });
  assert.ok(existsSync(garden!.cwd));
  assert.match((again.find("my garden") as { error: string }).error, /is archived/);
  const second = again.create({ id: "project-two", name: "My Garden" });
  assert.ok("project" in second);
  assert.equal(second.project.cwd, join(dir, "folders", "my-garden-2"), "never a folder with something in it");
  assert.match((again.update("project-one", { archived: false }) as { error: string }).error, /already a project/);
  assert.ok("project" in again.update("project-one", { archived: false, name: "Old garden" }));
  rmSync(dir, { recursive: true });
});

test("a folder is its project's, or that of the project around it, but never from inside another repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-projects-"));
  const store = new ProjectStore(join(dir, "data"), { foldersDir: join(dir, "folders") });
  const code = join(dir, "code");
  const shopDir = repo(join(code, "shop"));
  const add = (id: string, name: string, cwd: string) => {
    const made = store.create({ id, name, cwd });
    assert.ok("project" in made);
    return made.project;
  };
  const everything = add("project-code", "Everything", code);
  assert.equal(store.at(code), everything);
  assert.equal(store.at(join(code, "notes")), everything);
  assert.equal(store.at(join(shopDir, "app")), undefined);
  assert.equal(store.at(dir), undefined);

  const shop = add("project-shop", "Shop", shopDir);
  assert.equal(store.at(shopDir), shop);
  assert.equal(store.at(join(shopDir, "app")), shop);
  add("project-till", "Till", shopDir);
  assert.match((store.at(shopDir) as { error: string }).error, /"Shop" and "Till" are both projects in .*Say which/);
  store.update("project-shop", { archived: true });
  assert.equal((store.at(shopDir) as { name: string }).name, "Till");
  rmSync(dir, { recursive: true });
});

test("a worktree is made for a new branch, used again, and made again when its folder is gone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-worktrees-"));
  const main = repo(join(dir, "Shop App"));
  const worktrees = new Worktrees(join(dir, "trees"));
  const [one, two] = await Promise.all([worktrees.open(main, "fix/cart"), worktrees.open(join(main, "app"), "fix/cart")]);
  assert.ok("cwd" in one && "cwd" in two);
  assert.equal(basename(one.cwd), "shop-app-fix-cart");
  assert.equal(two.cwd, join(one.cwd, "app"), "a folder in the repository stays that folder, in the one worktree");
  assert.ok(existsSync(join(two.cwd, "main.txt")));

  const other = await worktrees.open(one.cwd, "other");
  assert.ok("cwd" in other && basename(other.cwd) === "shop-app-other", "from a worktree as from the repository itself");
  const checkedOut = await worktrees.open(main, "main");
  assert.ok("cwd" in checkedOut && basename(checkedOut.cwd) === "Shop App", "a branch is only ever checked out once");

  rmSync(one.cwd, { recursive: true });
  const remade = await worktrees.open(main, "fix/cart");
  assert.ok("cwd" in remade && existsSync(join(remade.cwd, "app", "main.txt")));

  for (const bad of ["--force", "a b", ""]) assert.ok("error" in (await worktrees.open(main, bad)), bad);
  const plain = join(dir, "plain");
  mkdirSync(plain);
  assert.match(((await worktrees.open(plain, "x")) as { error: string }).error, /not a git repository/i);
  rmSync(dir, { recursive: true });
});

let harness: Harness;
let client: TestClient;
let pilotId: string;
let garden: string;
let shop: string;
const pushes: Notification["message"][] = [];

before(async () => {
  harness = await startHarness(undefined, { harnessPath: HARNESS });
  pilotId = harness.server.pilot!.id;
  harness.server.push.send = (async (message: Notification["message"]) => {
    pushes.push(message);
    return 1;
  }) as typeof harness.server.push.send;
  client = await hello(harness);
});
after(async () => {
  client.close();
  await harness.close();
});

let prompts = 0;
function prompt(sessionId: string, text: string, cwd?: string): string {
  return client.send({
    type: "prompt",
    sessionId,
    create: cwd ? { cwd, trustProject: false, mode: "full" as const } : undefined,
    messageId: `m-${++prompts}`,
    text,
    images: [],
    streamingBehavior: "followUp",
  });
}

async function texts(sessionId: string, role: string): Promise<string[]> {
  const entries = (await harness.server.registry.get(sessionId)?.getEntries())?.entries ?? [];
  return entries.flatMap(({ message }) => (message?.role === role ? [messageText(message)] : []));
}

async function route(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${harness.baseUrl}/agent/sessions/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${harness.server.jobs.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function latest<T extends ServerFrame["type"]>(type: T): Extract<ServerFrame, { type: T }> | undefined {
  return client.received.findLast((f): f is Extract<ServerFrame, { type: T }> => f.type === type);
}

const projects = (): Project[] => latest("projects")?.projects ?? [];
const task = (name: string) => latest("sub_sessions")?.sessions.find((s) => s.name === name);

async function finished(name: string) {
  return await until(() => {
    const found = task(name);
    return found?.status === "done" ? found : undefined;
  });
}

test("a project is made once under the id the app picked, in a new folder or an existing one", async () => {
  assert.deepEqual((await client.waitFor((f) => f.type === "projects") as { projects: unknown[] }).projects, []);
  garden = nextSessionId();
  const create = { type: "project_create" as const, projectId: garden, name: "Garden" };
  await client.waitForCommand(client.send(create));
  await client.waitForCommand(client.send(create));
  assert.deepEqual(projects().map((p) => [p.projectId, p.name, p.cwd]), [[garden, "Garden", join(harness.dir, "projects", "garden")]]);

  shop = nextSessionId();
  const cwd = repo(join(harness.dir, "code", "shop"));
  await client.waitForCommand(client.send({ type: "project_create", projectId: shop, name: "Shop", cwd, trustProject: true }));
  assert.equal(projects()[1]!.cwd, cwd);
  assert.deepEqual(projects().map((p) => harness.server["trust"].isTrusted(p.cwd)), [true, true], "a new folder has nothing to ask about");

  const refused = await client.waitForCommand(client.send({ type: "project_create", projectId: nextSessionId(), name: "garden" }));
  assert.ok(refused.type === "error" && /already a project/.test(refused.message));
});

test("a project's chat steers its own project, and is in no session list", async () => {
  await client.waitForCommand(prompt(garden, "SHOW_ARGS"));
  const said = await until(async () => (await texts(garden, "assistant")).at(-1));
  assert.match(said, /You are the chat of the project "Garden"/);
  assert.ok(!said.includes("project_message"), "it has no way to the others");
  const { extraEnv } = harness.server.launchExtras(garden);
  assert.equal(extraEnv.PIOS_PROJECT, "1");
  assert.equal(extraEnv.PIOS_PILOT, undefined);

  await until(() => projects()[0]!.summary?.name === "Garden");
  const reply = await client.waitForCommand(client.send({ type: "list_sessions" }));
  assert.ok(reply.type === "sessions" && !reply.sessions.some((s) => s.sessionId === garden));
  const rewound = await client.waitForCommand(client.send({ type: "rewind", sessionId: garden, entryId: "e1" }));
  assert.ok(rewound.type === "error" && /Garden chat can't be rewound/.test(rewound.message));
});

test("its tasks work in its folder, report to its chat, and notify in its name", async () => {
  pushes.length = 0;
  await client.waitForCommand(prompt(garden, "PILOT_START -: beds: dig the beds"));
  const beds = await finished("beds");
  assert.equal(beds.parentId, garden);
  assert.equal(beds.cwd, projects()[0]!.cwd);
  assert.ok(!beds.scratch);
  await until(async () => (await texts(garden, "user")).map(parseSessionResult).some((r) => r?.name === "beds"));
  await until(() => pushes.some((p) => p.title === "Garden" && /beds finished/.test(p.body)));
  assert.ok(pushes.every((p) => p.url.includes(garden)), "the task itself sent nothing");
  await until(() => /beds finished/.test(projects()[0]!.alert?.text ?? ""));
  assert.equal(harness.server.registry.get(pilotId), undefined, "pilot had no part in it");

  await client.waitForCommand(prompt(garden, "PILOT_START -: store: ASK_QUESTIONS 1"));
  const store = await until(() => (task("store")?.dialog ? task("store") : undefined));
  await until(async () => (await texts(garden, "user")).map(parseSessionQuestion).some((q) => q?.name === "store"));
  assert.ok(pushes.some((p) => p.title === "Garden" && /^store is asking you:/.test(p.body)));
  await client.waitForCommand(prompt(garden, `PILOT_ANSWER ${store.handle}: SQLite`));
  await finished("store");
});

test("a task can work in another folder, or on a branch in a worktree", async () => {
  mkdirSync(join(harness.dir, "code", "elsewhere"), { recursive: true });
  const other = await route("start", { sessionId: shop, prompt: "look", name: "other", cwd: "../elsewhere" });
  assert.equal(other.body.session.cwd, join(harness.dir, "code", "elsewhere"));
  assert.match((await route("start", { sessionId: shop, prompt: "look", cwd: "nowhere" })).body.message, /There is no folder/);

  await client.waitForCommand(prompt(shop, "PILOT_START +cart: cart: fix the cart"));
  const cart = await finished("cart");
  assert.equal(cart.branch, "cart");
  assert.equal(cart.cwd, join(harness.dir, "data", "worktrees", "shop-cart"));
  assert.ok(harness.server["trust"].isTrusted(cart.cwd!), "as the folder it was made from");
  assert.ok(existsSync(join(cart.cwd!, "app", "main.txt")));
  const { body } = await route("list", { sessionId: pilotId });
  assert.ok(!body.folders.includes(cart.cwd), "a worktree is no folder to name");
  assert.ok(body.folders.includes(projects()[0]!.cwd), "a project's is");

  const refused = await route("start", { sessionId: garden, prompt: "x", worktree: "y" });
  assert.equal(refused.status, 429);
  assert.match(refused.body.message, /not a git repository/i);
});

test("a project sees nothing of another, and pilot sees how its tasks stand but not what is in them", async () => {
  const ordinary = nextSessionId();
  await client.waitForCommand(prompt(ordinary, "hello shop", projects()[1]!.cwd));
  await until(async () => (await texts(ordinary, "assistant")).length);
  // From when its folder was no project's.
  await client.waitForCommand(client.send({ type: "project_update", projectId: shop, archived: true }));
  await route("start", { sessionId: pilotId, prompt: "for nobody", name: "pilots own", cwd: "shop" });
  assert.equal((await finished("pilots own")).parentId, pilotId);
  await client.waitForCommand(client.send({ type: "project_update", projectId: shop, archived: false }));

  const seen = async (id: string) => (await route("list", { sessionId: id })).body.sessions as Record<string, any>[];
  assert.deepEqual((await seen(garden)).map((s) => s.name).sort(), ["beds", "store"]);
  const inShop = (await seen(shop)).map((s) => s.sessionId);
  assert.ok(inShop.includes(ordinary), "the ordinary sessions in its folder are its own");
  assert.ok(!inShop.includes(task("pilots own")!.sessionId), "pilot's are not");

  const beds = task("beds")!;
  for (const target of [beds.sessionId, beds.sessionId.slice(0, 13), "beds", "Garden", garden]) {
    const res = await route("read", { sessionId: shop, target });
    assert.equal(res.status, 404, target);
    assert.ok(!/garden/i.test(res.body.message.replace(target, "")), "nor that there is anything there");
  }
  // What a task starts is as closed in as the task.
  const nosy = await route("start", { sessionId: task("cart")!.sessionId, prompt: "help", name: "helper" });
  assert.equal((await route("read", { sessionId: nosy.body.session.sessionId, target: beds.sessionId })).status, 404);
  assert.equal((await route("read", { sessionId: garden, target: "beds" })).status, 200);

  const row = (await seen(pilotId)).find((s) => s.name === "beds")!;
  assert.equal(row.project, "Garden");
  assert.equal(row.state, "unread");
  assert.equal(row.detail, undefined);
  assert.equal(row.handle, undefined);
  const closed = await route("read", { sessionId: pilotId, target: beds.sessionId });
  assert.match(closed.body.message, /a task of the project "Garden"/);
  assert.equal((await route("answer", { sessionId: pilotId, target: beds.sessionId, answers: ["x"] })).status, 404);
  for (const path of ["projects", "message"]) assert.equal((await route(path, { sessionId: garden, project: "Shop", text: "hi" })).status, 403);
});

test("pilot makes projects, starts tasks in them and passes on what the user wants there", async () => {
  await client.waitForCommand(prompt(pilotId, 'PILOT_PROJECTS {"action":"create","name":"Book","folder":"elsewhere"}'));
  const book = await until(() => projects().find((p) => p.name === "Book"));
  assert.equal(book.cwd, join(harness.dir, "code", "elsewhere"), "a folder it knows by name");

  await client.waitForCommand(prompt(pilotId, "PILOT_START @book: outline: draft it"));
  const outline = await finished("outline");
  assert.equal(outline.parentId, book.projectId);
  const report = await until(async () => (await texts(book.projectId, "user")).find((t) => parseSessionResult(t)?.name === "outline"));
  assert.match(report, /Pilot started it here for the user\./);
  assert.ok(!(await texts(pilotId, "user")).some((t) => parseSessionResult(t)?.name === "outline"), "pilot hears nothing of it");

  await client.waitForCommand(prompt(pilotId, "PILOT_TELL Book: make chapter two shorter"));
  await until(async () => (await texts(book.projectId, "user")).map(parsePilotMessage).includes("make chapter two shorter"));

  const unknown = await route("start", { sessionId: pilotId, prompt: "x", project: "Boook" });
  assert.match(unknown.body.message, /no project "Boook"\. Projects: Garden, Shop, Book\./);
  const { body } = await route("projects", { sessionId: pilotId, action: "archive", project: "book" });
  assert.deepEqual(body.projects.map((p: any) => [p.name, p.archived]), [["Garden", false], ["Shop", false], ["Book", true]]);
  assert.match((await route("message", { sessionId: pilotId, project: "Book", text: "hi" })).body.message, /is archived/);
  assert.equal((await route("projects", { sessionId: pilotId, action: "restore", project: "book" })).status, 200);
});

test("work pilot starts in a project's folder is the project's, though pilot names only the folder", async () => {
  const start = async (where: Record<string, unknown>) => (await route("start", { sessionId: pilotId, prompt: "look", ...where })).body;
  const parent = (body: any) => latest("sub_sessions")!.sessions.find((s) => s.sessionId === body.session.sessionId)!.parentId;

  const byFolder = await start({ cwd: "shop", worktree: "till", name: "till" });
  assert.equal(byFolder.session.project, "Shop");
  assert.equal((await finished("till")).parentId, shop);
  await until(async () => (await texts(shop, "user")).map(parseSessionResult).some((r) => r?.name === "till"));
  assert.ok(!(await texts(pilotId, "user")).some((t) => parseSessionResult(t)?.name === "till"));

  // Its folder is called something else, or is named beside it.
  await client.waitForCommand(client.send({ type: "project_update", projectId: shop, name: "Corner store" }));
  assert.equal(parent(await start({ cwd: "corner store" })), shop);
  assert.equal(parent(await start({ project: "Corner store", cwd: "shop" })), shop);
  assert.equal((await start({ project: "Corner store", cwd: "app" })).session.cwd, join(harness.dir, "code", "shop", "app"));
  await client.waitForCommand(client.send({ type: "project_update", projectId: shop, name: "Shop" }));

  // Pilot's own todo stays tied to the session that works on it.
  await client.waitForCommand(client.send({ type: "todos_change", change: { add: ["open the shop"] } }));
  const opened = await start({ cwd: "shop", todo: 1 });
  assert.equal(parent(opened), shop);
  assert.equal(latest("todos")!.todos[0]!.sessionId, opened.session.sessionId);
  await client.waitForCommand(client.send({ type: "todos_change", change: { remove: [1] } }));
});

test("each project has its own todos", async () => {
  await client.waitForCommand(client.send({ type: "todos_change", projectId: garden, change: { add: ["water it", "weed"] } }));
  await client.waitForCommand(client.send({ type: "todos_change", projectId: shop, change: { add: ["new sign"] } }));
  assert.deepEqual(projects().slice(0, 2).map((p) => p.todos.map((t) => `${t.number} ${t.text}`)), [["1 water it", "2 weed"], ["1 new sign"]]);
  assert.deepEqual(latest("todos")!.todos, [], "none of them pilot's");
  assert.deepEqual((await route("todos", { sessionId: shop })).body.todos.map((t: any) => t.text), ["new sign"]);

  await client.waitForCommand(prompt(garden, "PILOT_START #2: weeding: weed"));
  await finished("weeding");
  await until(() => projects()[0]!.todos[1]!.sessionId === task("weeding")!.sessionId);
  assert.equal(projects()[1]!.todos[0]!.sessionId, undefined);
  const missing = await client.waitForCommand(client.send({ type: "todos_change", projectId: "nope", change: { add: ["x"] } }));
  assert.ok(missing.type === "error" && /no such project/.test(missing.message));
});

test("a project's sessions share its notes, and none writes over what it has not read", async () => {
  const notes = (sessionId: string, write?: string) => route("notes", { sessionId, write });
  const beds = task("beds")!.sessionId;
  assert.match((await notes(garden, "roses by the wall")).body.message, /Read the notes before/);
  assert.equal((await notes(garden)).body.notes, "");
  assert.equal((await notes(beds)).body.notes, "");
  assert.equal((await notes(garden, "roses by the wall")).status, 200);
  assert.match((await notes(garden, "again")).body.message, /Read the notes before/, "its own last write counts for nothing");
  assert.match((await notes(beds, "herbs")).body.message, /changed since you read them/);
  assert.equal((await notes(beds)).body.notes, "roses by the wall");

  // At once, they take turns: the reads both get it whole, and one write wins.
  const [mine, theirs] = await Promise.all([notes(garden), notes(beds)]);
  assert.deepEqual([mine.body.notes, theirs.body.notes], ["roses by the wall", "roses by the wall"]);
  const written = await Promise.all([notes(garden, "a".repeat(9_000)), notes(beds, "b".repeat(9_000)), notes(shop)]);
  assert.deepEqual(written.map((r) => r.status), [200, 409, 200]);
  assert.equal(written[2].body.notes, "", "another project's are its own");
  assert.equal((await notes(beds)).body.notes, "a".repeat(9_000));
  assert.match((await notes(beds, "c".repeat(30_000))).body.message, /Shorten them/);

  for (const id of [pilotId, task("pilots own")!.sessionId]) assert.equal((await notes(id)).status, 403);
  assert.equal(harness.server.launchExtras(beds).extraEnv.PIOS_PROJECT_NOTES, "1");
  assert.equal(harness.server.launchExtras(task("helper")!.sessionId).extraEnv.PIOS_PROJECT_NOTES, "1", "what a task started has them too");
  assert.equal(harness.server.launchExtras(task("pilots own")!.sessionId).extraEnv.PIOS_PROJECT_NOTES, undefined);
});

test("a chat nothing was said in is no news, however often its pi starts and stops", async () => {
  const empty = nextSessionId();
  await client.waitForCommand(client.send({ type: "project_create", projectId: empty, name: "Empty" }));
  const at = () => projects().find((p) => p.projectId === empty)!.summary?.updatedAt ?? 0;
  const pi = () => harness.server.registry.get(empty) as unknown as { info: { status: string }; sleep(): Promise<void> };
  for (let round = 0; round < 2; round++) {
    // As an app does on showing the chat.
    await client.waitForCommand(client.send({ type: "get_stats", sessionId: empty }));
    await until(() => projects().find((p) => p.projectId === empty)!.summary?.status === "idle");
    assert.equal(at(), 0);
    await pi().sleep();
    await until(() => projects().find((p) => p.projectId === empty)!.summary?.status === "cold");
    assert.equal(at(), 0);
  }

  await client.waitForCommand(prompt(empty, "hello"));
  await until(async () => (await texts(empty, "assistant")).length);
  await until(() => projects().find((p) => p.projectId === empty)!.summary?.status === "idle");
  const answered = at();
  assert.ok(answered > 0, "an answer is");
  await pi().sleep();
  await until(() => projects().find((p) => p.projectId === empty)!.summary?.status === "cold");
  assert.equal(at(), answered, "and stays the same one");
});

test("a rename reaches the chat that is running, and archiving leaves the folder", async () => {
  await client.waitForCommand(client.send({ type: "project_update", projectId: garden, name: "Allotment" }));
  await until(() => projects()[0]!.summary?.name === "Allotment");
  await client.waitForCommand(client.send({ type: "set_session_name", sessionId: garden, name: "Garden" }));
  await until(() => projects()[0]!.name === "Garden");
  await client.waitForCommand(client.send({ type: "project_update", projectId: garden, archived: true }));
  assert.ok(projects()[0]!.archived && existsSync(projects()[0]!.cwd));
  assert.equal(dirname(projects()[0]!.cwd), join(harness.dir, "projects"));
});
