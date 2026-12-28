import { test } from "node:test";
import assert from "node:assert/strict";
import { ServerFrameSchema, WIRE_VERSION, type ServerFrame } from "@pios/protocol";
import { ProjectStore, type ProjectCommand } from "../src/projects.ts";
import { MemoryStorage } from "../src/storage.ts";

const frame = (body: Record<string, unknown>): ServerFrame => ServerFrameSchema.parse({ v: WIRE_VERSION, ...body });
const summary = { sessionId: "g", name: "Garden", cwd: "/g", status: "running", trusted: false, updatedAt: 7 };
const garden = { projectId: "g", name: "Garden", cwd: "/g", createdAt: 1, todos: [{ number: 1, text: "water it" }], summary };
const shop = { projectId: "s", name: "Shop", cwd: "/s", createdAt: 2 };

function setup(storage = new MemoryStorage()) {
  const sent: ProjectCommand[] = [];
  const link = { up: true };
  const store = new ProjectStore(storage, (command) => link.up && Boolean(sent.push(command)), () => "new-id");
  return { store, sent, link, storage };
}

test("projects are known from their frame, and before the socket is up on the next launch", () => {
  const { store, storage } = setup();
  assert.equal(store.all(), null, "a daemon that keeps none never says so");
  store.onFrame(frame({ type: "projects", projects: [garden, { ...shop, archived: true }] }));
  assert.deepEqual(store.all()!.map((p) => [p.name, p.archived, p.session.status]), [["Garden", false, "running"], ["Shop", true, "cold"]]);
  assert.equal(store.get("s")!.session.name, "Shop", "its chat has a name before its first message");
  assert.equal(store.get("g")!.session.trusted, true);

  const relaunched = setup(storage).store;
  assert.equal(relaunched.get("g")!.todos[0]!.text, "water it");
  assert.equal(relaunched.get("g")!.session.status, "cold");
  assert.equal(relaunched.get("g")!.live, false);
});

test("a change shows at once, stays with its project, and the daemon's list has the last word", () => {
  const { store, sent, link } = setup();
  store.onFrame(frame({ type: "projects", projects: [garden, shop] }));
  assert.ok(store.changeTodos("s", { add: ["new sign"] }));
  assert.ok(store.update("g", { name: " Allotment " }));
  assert.deepEqual(store.all()!.map((p) => [p.name, p.todos.length]), [["Allotment", 1], ["Shop", 1]]);
  assert.equal(store.create({ name: "Book", cwd: "/b" }), "new-id");
  assert.equal(store.all()!.length, 2, "one being made is not there until it is");
  assert.deepEqual(sent.map((c) => [c.type, c.projectId]), [["todos_change", "s"], ["project_update", "g"], ["project_create", "new-id"]]);

  store.onFrame(frame({ type: "projects", projects: [garden, shop] }));
  assert.equal(store.get("g")!.name, "Garden", "refused");
  link.up = false;
  assert.ok(!store.update("g", { archived: true }) && store.create({ name: "x" }) === null);
  assert.equal(store.get("g")!.archived, false, "what couldn't be sent didn't happen");
});

test("a project's state follows its open chat's, under its own name", () => {
  const { store } = setup();
  store.onFrame(frame({ type: "projects", projects: [shop] }));
  store.onFrame(frame({ type: "session_state", sessionId: "s", summary: { ...summary, sessionId: "s", name: "Old name" } }));
  assert.equal(store.get("s")!.session.status, "running");
  assert.equal(store.get("s")!.session.name, "Shop");
});
