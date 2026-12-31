import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ORIGIN = "https://pios.example";

interface Shown {
  title: string;
  tag: string;
  data: { url: string };
}

/** The service worker, with a notification tray that keeps one per tag as a browser does. */
function worker() {
  const handlers = new Map<string, (event: unknown) => void>();
  const tray = new Map<string, Shown>();
  const opened: string[] = [];
  const self = {
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
    location: { origin: ORIGIN },
    registration: {
      showNotification: async (title: string, options: Omit<Shown, "title">) => void tray.set(options.tag, { title, ...options }),
    },
    clients: { matchAll: async () => [], openWindow: async (url: string) => void opened.push(url) },
  };
  vm.runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), {
    self,
    URL,
    Response,
    fetch: () => Promise.reject(new Error("offline")),
    caches: { match: async () => undefined, open: async () => ({ match: async () => undefined }) },
  });
  const fire = async (type: string, event: Record<string, unknown>) => {
    let work: unknown;
    handlers.get(type)!({ ...event, waitUntil: (promise: unknown) => (work = promise) });
    await work;
  };
  /** Whether the worker answers a request itself, rather than leaving it to the network. */
  const answers = (path: string, request: { mode: string; destination: string }) => {
    let answered = false;
    handlers.get("fetch")!({ request: { method: "GET", url: `${ORIGIN}${path}`, ...request }, waitUntil: () => {}, respondWith: () => (answered = true) });
    return answered;
  };
  return {
    answers,
    tray,
    opened,
    push: (data: Record<string, string>) => fire("push", { data: { json: () => data } }),
    click: (shown: Shown) => fire("notificationclick", { notification: { ...shown, close: () => {} } }),
  };
}

test("a question stays up beside later news of its chat, and a tap on it opens that chat", async () => {
  const { tray, opened, push, click } = worker();
  const url = "/?session=pilot";
  await push({ title: "pilot", body: "on it", url, tag: "session:pilot" });
  await push({ title: "pilot", body: "store is asking you: Which?", url, tag: "question:c1:q1" });
  await push({ title: "pilot", body: "docs finished", url, tag: "session:pilot" });
  assert.deepEqual([...tray.keys()], ["session:pilot", "question:c1:q1"]);
  await click(tray.get("question:c1:q1")!);
  assert.deepEqual(opened, [`${ORIGIN}/?session=pilot`]);
});

test("the shell answers for the app's document, and never for the frame an artifact runs in", () => {
  const { answers } = worker();
  assert.equal(answers("/?session=a", { mode: "navigate", destination: "document" }), true);
  assert.equal(answers("/artifact-frame?v=1", { mode: "navigate", destination: "iframe" }), false);
  assert.equal(answers("/artifact-frame?v=1", { mode: "navigate", destination: "document" }), false);
  assert.equal(answers("/artifact?id=a&v=1", { mode: "cors", destination: "" }), false);
});
