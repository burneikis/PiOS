import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSessionResult, type ServerFrame } from "@pios/protocol";
import { activityOf, SubSessionHost, transcriptText } from "../src/sub-sessions.ts";
import { startHarness, hello, nextSessionId, type Harness } from "./helpers.ts";

async function until(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("a sub-session's activity reads as the tool and what it is on", () => {
  assert.equal(activityOf("edit", { path: "apps/ios/PiOS/Views/Git/GitTabs.swift" }), "edit GitTabs.swift");
  assert.equal(activityOf("bash", { command: "pnpm -C apps/desktop test\necho done" }), "bash pnpm -C apps/desktop test");
  assert.equal(activityOf("todo", {}), "todo");
});

test("a transcript reads as who said what, tools named but not their output", () => {
  const text = transcriptText(
    [
      { type: "message", message: { role: "user", content: "Port it" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "On it." }, { type: "toolCall", name: "read", arguments: { path: "a/b.ts" } }] } },
      { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "SECRET OUTPUT" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
    ],
    20,
  );
  assert.equal(text, "User: Port it\n\nAssistant: On it.\n[read b.ts]\n\nAssistant: Done.");
  assert.ok(!text.includes("SECRET"));
});

test("one level only, a few at a time, and a restart leaves them owed to their parents", () => {
  const dir = mkdtempSync(join(tmpdir(), "pios-subs-"));
  const path = join(dir, "sub-sessions.json");
  const host = new SubSessionHost({ path, maxRunningPerParent: 2 });
  host.register({ id: "c1", parentId: "p", name: "one", cwd: dir });
  host.register({ id: "c2", parentId: "p", name: "two", cwd: dir });
  assert.throws(() => host.register({ id: "c3", parentId: "p", name: "three", cwd: dir }), /2 sub-sessions running/);
  assert.throws(() => host.register({ id: "g1", parentId: "c1", name: "grandchild", cwd: dir }), /can't start sessions of its own/);

  const again = new SubSessionHost({ path });
  const owed = again.undelivered();
  assert.deepEqual(owed.map((r) => [r.id, r.status]).sort(), [["c1", "interrupted"], ["c2", "interrupted"]]);
  assert.deepEqual(owed.map((r) => r.handle).sort(), ["s1", "s2"]);
  const message = again.message(owed[0]!, "");
  assert.match(message, /was stopped because pios restarted/);
  assert.equal(parseSessionResult(message)!.status, "interrupted");
});

let harness: Harness;
before(async () => {
  harness = await startHarness(undefined, { harnessPath: "/opt/pios/packages/harness/index.ts" });
});
after(async () => {
  await harness.close();
});

async function route(path: string, body: unknown, token = harness.server.jobs.token): Promise<Response> {
  return await fetch(`${harness.baseUrl}/agent/sessions/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function parentSession(name: string): Promise<string> {
  const cwd = join(harness.dir, name);
  mkdirSync(cwd, { recursive: true });
  const client = await hello(harness);
  const sessionId = nextSessionId();
  await client.waitForCommand(client.send({ type: "subscribe", sessionId }));
  await client.waitForCommand(
    client.send({ type: "prompt", sessionId, create: { cwd, trustProject: false, mode: "full" }, messageId: `${sessionId}-1`, text: "hello", images: [] }),
  );
  await client.waitFor((f) => f.type === "agent_event" && f.sessionId === sessionId && f.event.type === "message_end" && JSON.stringify(f.event).includes("echo: hello"));
  client.close();
  return sessionId;
}

async function userTexts(sessionId: string): Promise<string[]> {
  const session = harness.server.registry.get(sessionId);
  if (!session) return [];
  const page = await session.getEntries();
  return page.entries.flatMap((entry) => {
    const message = (entry as { message?: { role?: string; content?: unknown } }).message;
    if (message?.role !== "user") return [];
    const c = message.content;
    return [typeof c === "string" ? c : Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? "").join("") : ""];
  });
}

test("the routes need the daemon's token", async () => {
  assert.equal((await route("start", { sessionId: "x", prompt: "hi" }, "wrong")).status, 401);
});

test("a sub-session starts beside its parent, and its answer comes back to the parent", async () => {
  const parentId = await parentSession("subs-parent");
  const client = await hello(harness);
  const res = await route("start", { sessionId: parentId, prompt: "look at the git view", name: "git look" });
  assert.equal(res.status, 200);
  const { session } = (await res.json()) as { session: { handle: string; sessionId: string; name: string; cwd: string } };
  assert.equal(session.handle, "s1", "the agent gets a short handle, not the id");
  assert.equal(session.name, "git look");
  assert.equal(session.cwd, join(harness.dir, "subs-parent"));
  assert.equal(harness.server.launchExtras(session.sessionId).extraEnv.PIOS_SUB_SESSION, "1", "it gets no tools to start its own");
  assert.equal(harness.server.launchExtras(parentId).extraEnv.PIOS_SUB_SESSION, undefined);

  let answer = "";
  await until(async () => {
    answer = (await userTexts(parentId)).find((t) => t.startsWith("<pios-session")) ?? "";
    return answer !== "";
  });
  assert.ok(!answer.includes(session.sessionId), "the full id stays out of the agent's context");
  const parsed = parseSessionResult(answer)!;
  assert.equal(parsed.handle, "s1");
  assert.equal(parsed.name, "git look");
  assert.equal(parsed.status, "done");
  assert.equal(parsed.answer, "echo: look at the git view");

  // The apps see which session started it.
  const frames = client.received.filter((f): f is Extract<ServerFrame, { type: "sub_sessions" }> => f.type === "sub_sessions");
  assert.ok(frames.some((f) => f.sessions.some((s) => s.sessionId === session.sessionId && s.parentId === parentId && s.status === "done")));

  const result = (await (await route("result", { sessionId: parentId, id: "s1" })).json()) as { session: { status: string; answer: string } };
  assert.equal(result.session.status, "done");
  assert.equal(result.session.answer, "echo: look at the git view");
  assert.equal((await route("result", { sessionId: "someone-else", id: "s1" })).status, 404, "s1 is only its parent's");

  // session_read takes the handle, the start of the id, or the name.
  for (const target of ["s1", session.sessionId.slice(0, 8), "git look"]) {
    const read = (await (await route("read", { sessionId: parentId, target })).json()) as { session: { id: string; handle?: string }; text: string };
    assert.equal(read.session.id, session.sessionId.slice(0, 8), target);
    assert.equal(read.session.handle, "s1");
    assert.match(read.text, /User: look at the git view/);
    assert.match(read.text, /Assistant: echo: look at the git view/);
  }
  // Test sessions' ids all start with zeros, so with a second one that
  // prefix fits two.
  await parentSession("subs-other");
  const ambiguous = await route("read", { sessionId: parentId, target: "00000000" });
  assert.equal(ambiguous.status, 404);
  assert.match(((await ambiguous.json()) as { message: string }).message, /sessions start with 00000000/);

  const second = (await (await route("start", { sessionId: parentId, prompt: "and the other one" })).json()) as { session: { handle: string } };
  assert.equal(second.session.handle, "s2");

  assert.equal((await route("start", { sessionId: session.sessionId, prompt: "and another" })).status, 429, "one level only");
  client.close();
});

/** Starts a sub-session and returns how its parent was told it ended. */
async function outcome(parent: string, prompt: string, during?: (childId: string) => Promise<unknown>) {
  const parentId = await parentSession(parent);
  const res = await route("start", { sessionId: parentId, prompt });
  assert.equal(res.status, 200);
  const { session } = (await res.json()) as { session: { sessionId: string } };
  await during?.(session.sessionId);
  let told: string | undefined;
  await until(async () => {
    told = (await userTexts(parentId)).find((t) => t.startsWith("<pios-session"));
    return told !== undefined;
  });
  return parseSessionResult(told!)!;
}

test("a sub-session whose turn recovers by retrying is done, not failed", async () => {
  const result = await outcome("subs-retry", "RATE_LIMIT_ONCE please");
  assert.equal(result.status, "done");
});

test("a sub-session whose pi crashes mid-turn still reports back", async () => {
  const result = await outcome("subs-crash", "CRASH_MIDSTREAM");
  assert.equal(result.status, "failed");
});

test("a sub-session the user stops reports back as stopped", async () => {
  const result = await outcome("subs-stop", "SLOW_TOOL", async (childId) => {
    const child = harness.server.registry.get(childId)!;
    await until(() => child.info.status === "running");
    await child.interrupt();
  });
  assert.equal(result.status, "stopped");
});
