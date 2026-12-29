import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStorage, ThreadOutbox } from "@pios/client-core";
import { ComposerDrafts } from "../src/composer-drafts.ts";
import type { SentMessage } from "../src/sent-log.ts";

/** One launch of the app on what the last one left behind. */
async function launch(storage = new MemoryStorage(), logged: SentMessage[] = []) {
  const drafts = new ComposerDrafts(storage, {
    add: (message) => logged.push(message),
    load: async () => [...logged],
  });
  const outbox = new ThreadOutbox({ storage, send: () => true });
  drafts.follow(outbox);
  await new Promise(setImmediate);
  const send = (sessionId: string) => {
    const messageId = drafts.id(sessionId)!;
    const text = drafts.read(sessionId);
    outbox.enqueue({ messageId, commandId: `c-${messageId}`, sessionId, text, images: [] });
    return { messageId, ack: () => outbox.acknowledge(`c-${messageId}`) };
  };
  return { storage, logged, drafts, outbox, send };
}

test("unsent text is there on the next launch, each chat's its own", async () => {
  const { drafts, storage, logged } = await launch();
  drafts.write("a", "for a");
  drafts.write("b", "for b");
  const next = await launch(storage, logged);
  assert.deepEqual([next.drafts.read("a"), next.drafts.read("b")], ["for a", "for b"]);
});

test("a draft stored before drafts had ids is still a draft", async () => {
  const storage = new MemoryStorage();
  storage.set("pios.draft.a", "from before");
  const { drafts } = await launch(storage);
  assert.equal(drafts.read("a"), "from before");
  drafts.write("a", "from before, and on");
  assert.ok(drafts.id("a"));
});

test("a message keeps its id while it is edited, and the next one gets its own", async () => {
  const { drafts, send } = await launch();
  drafts.write("a", "h");
  const id = drafts.id("a");
  drafts.write("a", "hi");
  assert.equal(drafts.id("a"), id);
  send("a");
  assert.equal(drafts.read("a"), "");
  drafts.write("a", "hi");
  assert.notEqual(drafts.id("a"), id);
});

test("storage from before a send doesn't bring the message back", async () => {
  const { drafts, storage, logged, send } = await launch();
  drafts.write("a", "fix the te");
  const before = storage.clone();
  drafts.write("a", "fix the tests");
  send("a").ack();

  const next = await launch(before, logged);
  assert.equal(next.drafts.read("a"), "");
  // The same words, typed since, are a draft like any other.
  next.drafts.write("a", "fix the te");
  assert.equal((await launch(next.storage, logged)).drafts.read("a"), "fix the te");
});

test("a message the daemon never had comes back, since the draft may be all there is of it", async () => {
  const { drafts, storage, logged, send } = await launch();
  drafts.write("a", "written on a train");
  const before = storage.clone();
  send("a");
  assert.equal((await launch(before, logged)).drafts.read("a"), "written on a train");
});

test("storage from before a command ran doesn't bring the command back", async () => {
  const { drafts, storage, logged } = await launch();
  drafts.write("a", "!ls");
  const before = storage.clone();
  drafts.write("a", "");
  assert.equal((await launch(before, logged)).drafts.read("a"), "");
});

test("a message still in the outbox is not a draft as well", async () => {
  const { drafts, storage, logged, send } = await launch();
  drafts.write("a", "queued");
  const id = drafts.id("a")!;
  send("a");
  storage.set("pios.draft.a", "queued");
  storage.set("pios.draft-id.a", id);
  const next = await launch(storage, logged);
  assert.equal(next.drafts.read("a"), "");
  assert.equal(next.outbox.list("a").length, 1);
});

test("an extension's text goes in once for each request", async () => {
  const { drafts, storage, logged, send } = await launch();
  const fill = { id: "r1", text: "/review" };
  assert.equal(drafts.fill("a", fill), "/review");
  drafts.write("a", "/review src");
  assert.equal(drafts.fill("a", fill), null);
  assert.equal(drafts.read("a"), "/review src");

  const before = storage.clone();
  send("a").ack();
  assert.equal(drafts.fill("a", fill), null);
  assert.equal((await launch(storage, logged)).drafts.fill("a", fill), null);
  assert.equal(drafts.fill("a", { ...fill, id: "r2" }), "/review");

  // Killed before even the fill was saved.
  before.remove("pios.draft-filled.a");
  const killed = await launch(before, logged);
  assert.equal(killed.drafts.fill("a", fill), null);
  assert.equal(killed.drafts.read("a"), "");
});

test("text another tab put in and edited is not put in again", async () => {
  const storage = new MemoryStorage();
  const one = await launch(storage);
  const two = await launch(storage);
  one.drafts.fill("a", { id: "r1", text: "first" });
  two.drafts.fill("a", { id: "r2", text: "second" });
  two.drafts.write("a", "second, edited");
  assert.equal(one.drafts.fill("a", { id: "r2", text: "second" }), null);
  assert.equal(one.drafts.read("a"), "second, edited");
});

test("a rewound message is not lost to an extension that fills every new session", async () => {
  const { drafts, send } = await launch();
  drafts.rewind("branch", "try again");
  assert.equal(drafts.fill("branch", { id: "r1", text: "/start" }), null);
  assert.equal(drafts.read("branch"), "try again");
  send("branch");
  assert.equal(drafts.fill("branch", { id: "r1", text: "/start" }), null);
  assert.equal(drafts.fill("branch", { id: "r2", text: "/next" }), "/next");
});

test("a change in another tab is heard for its chat, and nothing else is", async () => {
  const { drafts } = await launch();
  const heard: string[] = [];
  drafts.onChanged((id) => heard.push(id));
  drafts.storageChanged("pios.draft.a");
  drafts.storageChanged("pios.draft-id.a");
  drafts.storageChanged("pios.drafts.machine");
  drafts.storageChanged(null);
  assert.deepEqual(heard, ["a"]);
});
