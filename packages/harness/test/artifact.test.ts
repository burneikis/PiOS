import { test } from "node:test";
import assert from "node:assert/strict";
import { shownArtifact } from "@pios/protocol";
import type { ShownArtifact } from "../describe.ts";
import piosHarness, { registerArtifactTool } from "../index.ts";

type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: unknown }> };

const artifact = { id: "a1b2c3d4", version: 2, title: "Checkout", name: "checkout.html", kind: "page" as const, bytes: 1200 };

function toolNames(env: Record<string, string>): string[] {
  const names: string[] = [];
  Object.assign(process.env, env);
  try {
    piosHarness({ registerTool: (tool: Tool) => names.push(tool.name), on: () => {} } as never);
  } finally {
    for (const key of Object.keys(env)) delete process.env[key];
  }
  return names;
}

async function call(answer: ShownArtifact, params: Record<string, unknown>) {
  const asked: unknown[] = [];
  let tool: Tool | undefined;
  const client = { call: async (...args: unknown[]) => (asked.push(args.slice(0, 2)), answer) };
  registerArtifactTool({ registerTool: (t: Tool) => (tool = t) } as never, client as never);
  const result = await tool!.execute("t1", params, undefined, undefined, { sessionManager: { getSessionId: () => "s-1" } });
  return { asked, result, text: result.content[0]!.text };
}

test("sessions that do work can show things, sub-sessions too, and chats that steer cannot", () => {
  const daemon = { PIOS_JOBS_URL: "http://127.0.0.1:1", PIOS_JOBS_TOKEN: "t" };
  assert.ok(toolNames(daemon).includes("artifact"));
  assert.ok(toolNames({ ...daemon, PIOS_SUB_SESSION: "1" }).includes("artifact"));
  assert.ok(!toolNames({ ...daemon, PIOS_PILOT: "1" }).includes("artifact"));
  assert.ok(!toolNames({ ...daemon, PIOS_PROJECT: "1" }).includes("artifact"));
  assert.ok(!toolNames({}).includes("artifact"), "nor pi run from the TUI, with no daemon to keep it");
});

test("the call passes the file on, and leaves the card in its details", async () => {
  const { asked, result, text } = await call({ artifact, unchanged: false, blocked: [] }, { path: "out/checkout.html", title: "Checkout" });
  assert.deepEqual(asked, [["artifact", { sessionId: "s-1", path: "out/checkout.html", title: "Checkout", update: undefined }]]);
  assert.deepEqual(shownArtifact(result), artifact);
  assert.match(text, /version 2 \(artifact a1b2c3d4\)/);
});

test("the agent is told when nothing changed, and what its page can't load", async () => {
  assert.match((await call({ artifact, unchanged: true, blocked: [] }, { path: "a" })).text, /hasn't changed/);
  assert.match((await call({ artifact, unchanged: false, blocked: ["https://cdn.example/x.js"] }, { path: "a" })).text, /https:\/\/cdn\.example\/x\.js/);
});
