/**
 * The harness in a real `pi --mode rpc`, started by the real daemon over its
 * real socket. Only the model is fake: an OpenAI-compatible server on the
 * loopback that calls `ask_user` and then answers with what it got back.
 * pi runs with a throwaway agent dir, so nothing of the developer's pi setup
 * is read or written. Skipped where `pi` is not installed.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subprocessHost } from "@pios/pi-host";
import { PiosServer } from "../../server/src/server.ts";
import { HARNESS_PATH } from "../../server/src/modes.ts";
import { SocketClient } from "../../server/test/picode-helpers.ts";

const hasPi = (() => {
  try {
    execFileSync("pi", ["--version"], { stdio: "pipe", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
})();

interface ModelCall {
  tools: string[];
  messages: { role: string; content?: unknown; tool_call_id?: string }[];
}

let dir: string;
let model: Server;
let daemon: PiosServer;
const calls: ModelCall[] = [];

const toolCall = (name: string, args: object) => ({
  role: "assistant",
  tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

/** The model's part in the agent test: the parent delegates, the child answers. */
function delegation(messages: ModelCall["messages"]) {
  const said = JSON.stringify(messages);
  if (said.includes("show me:")) return toolCall("panel", { action: "show", content: "# The plan" });
  if (said.includes("delegate:")) return toolCall("agent", { action: "spawn", prompt: "count the files" });
  return said.includes("count the files") ? { role: "assistant", content: "There are 42." } : undefined;
}

before(async () => {
  if (!hasPi) return;
  dir = mkdtempSync(join(tmpdir(), "picode-harness-"));
  model = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const request = JSON.parse(body) as { tools?: { function: { name: string } }[]; messages: ModelCall["messages"]; stream?: boolean };
      calls.push({ tools: (request.tools ?? []).map((t) => t.function.name), messages: request.messages });
      const toolResult = request.messages.find((m) => m.role === "tool");
      const hasAsk = (request.tools ?? []).some((t) => t.function.name === "ask_user");
      const delta = toolResult
        ? { role: "assistant", content: `You chose ${JSON.stringify(toolResult.content)}` }
        : delegation(request.messages) ?? (hasAsk
          ? toolCall("ask_user", { question: "Which colour?", options: ["red", "blue"] })
          : { role: "assistant", content: "I have no way to ask you." });
      const finish = "tool_calls" in delta ? "tool_calls" : "stop";
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (choice: unknown) =>
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "fake", choices: [choice] })}\n\n`);
      chunk({ index: 0, delta, finish_reason: null });
      chunk({ index: 0, delta: {}, finish_reason: finish });
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "fake", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  const port = (model.address() as { port: number }).port;

  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const provider = join(dir, "fake-provider.ts");
  writeFileSync(
    provider,
    `export default function (pi) {
  pi.registerProvider("fakeprov", {
    name: "Fake", baseUrl: "http://127.0.0.1:${port}/v1", apiKey: "test", api: "openai-completions",
    models: [{ id: "fake", name: "Fake", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
  });
}\n`,
  );
  const sessionDir = join(dir, "sessions");
  daemon = new PiosServer({
    port: 0,
    dataDir: join(dir, "home"),
    sessionDir,
    agentDir,
    usageCachePath: join(dir, "usage.json"),
    webDir: null,
    relayUrl: null,
    piVersion: "real",
    sessionHost: subprocessHost({
      sessionDir,
      agentDir,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PICODE_HOME: join(dir, "home") },
      // The provider loads in every mode; the harness only where the mode adds it.
      extraArgs: ["-e", provider, "--model", "fakeprov/fake"],
      requestTimeoutMs: 60_000,
    }),
    picode: {
      socketPath: join(dir, "home", "run", "picode.sock"),
      dbPath: join(dir, "home", "picode.db"),
      modesPath: join(dir, "home", "modes.toml"),
      configPath: join(dir, "home", "config.toml"),
      worktreesRoot: join(dir, "home", "worktrees"),
      harnessPath: HARNESS_PATH,
    },
  });
  await daemon.listen();
  mkdirSync(join(dir, "project"), { recursive: true });
});

after(async () => {
  if (!hasPi) return;
  await daemon.close();
  model.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Full: ask_user blocks until another client answers, then returns the answer", { skip: !hasPi }, async () => {
  const desktop = await SocketClient.connect(join(dir, "home", "run", "picode.sock"));
  await desktop.hello();
  desktop.send({ type: "inbox_subscribe" });
  const sessionId = crypto.randomUUID();
  const created = await desktop.reply(
    desktop.send({ type: "session_create", sessionId, cwd: join(dir, "project"), mode: "full", prompt: "ask me something", worktree: false }),
    60_000,
  );
  assert.equal(created.type, "session_created", JSON.stringify(created));
  await desktop.reply(desktop.send({ type: "session_open", sessionId }), 30_000);

  const request = await desktop.waitFor(
    (f) => f.type === "extension_ui_request" && f.sessionId === sessionId && f.request.method === "select",
    60_000,
  );
  assert.ok(request.type === "extension_ui_request");
  assert.equal(request.request.title, "Which colour?");
  assert.deepEqual(request.request.options, ["red", "blue"]);
  // A day, from picode's default; pi enforces it.
  assert.equal(request.request.timeout, 24 * 3_600_000);
  assert.ok(calls.at(-1)!.tools.includes("ask_user"));
  const row = await desktop.row(sessionId, (r) => r.state === "needs_you");
  assert.equal(row.needsReason, "ask");

  // Blocked: nothing goes back to the model until someone answers.
  const before = calls.length;
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(calls.length, before);

  const phone = await SocketClient.connect(join(dir, "home", "run", "picode.sock"));
  await phone.hello();
  await phone.reply(phone.send({ type: "session_open", sessionId }), 30_000);
  phone.send({ type: "extension_ui_response", sessionId, requestId: request.request.id, value: "blue" });
  await desktop.waitFor((f) => f.type === "extension_ui_closed" && f.requestId === request.request.id, 10_000);
  const reply = await desktop.waitFor(
    (f) => f.type === "agent_event" && f.sessionId === sessionId && f.event.type === "message_end" && JSON.stringify(f.event).includes("You chose"),
    60_000,
  );
  assert.match(JSON.stringify(reply), /blue/);
  desktop.close();
  phone.close();
});

test("Plain: the model is never offered ask_user", { skip: !hasPi }, async () => {
  const client = await SocketClient.connect(join(dir, "home", "run", "picode.sock"));
  await client.hello();
  const sessionId = crypto.randomUUID();
  const created = await client.reply(
    client.send({ type: "session_create", sessionId, cwd: join(dir, "project"), mode: "plain", prompt: "ask me something", worktree: false }),
    60_000,
  );
  assert.equal(created.type, "session_created");
  await client.reply(client.send({ type: "session_open", sessionId }), 30_000);
  await client.waitFor(
    (f) => f.type === "agent_event" && f.sessionId === sessionId && f.event.type === "agent_settled",
    60_000,
  );
  const last = calls.at(-1)!;
  assert.ok(!last.tools.includes("ask_user"), `tools: ${last.tools.join(", ")}`);
  assert.ok(last.tools.length > 0, "built-in tools still offered");
  client.close();
});

test("Full: agent starts a child on its parent's model and returns its answer", { skip: !hasPi }, async () => {
  const client = await SocketClient.connect(join(dir, "home", "run", "picode.sock"));
  await client.hello();
  client.send({ type: "inbox_subscribe" });
  const sessionId = crypto.randomUUID();
  await client.reply(
    client.send({ type: "session_create", sessionId, cwd: join(dir, "project"), mode: "full", prompt: "delegate: the file count", worktree: false }),
    60_000,
  );
  await client.reply(client.send({ type: "session_open", sessionId }), 30_000);
  const reply = await client.waitFor(
    (f) => f.type === "agent_event" && f.sessionId === sessionId && f.event.type === "message_end" && JSON.stringify(f.event).includes("You chose"),
    60_000,
  );
  assert.match(JSON.stringify(reply), /done.*There are 42\./);
  const [child] = daemon.metadata!.childrenOf(sessionId);
  assert.equal(child!.mode, "plain");
  assert.equal(daemon.registry.get(child!.id)!.info.model?.modelId, "fake");
  client.close();
});

test("Full: panel puts what the model wrote in a tab, and tells it only the tab's id", { skip: !hasPi }, async () => {
  const client = await SocketClient.connect(join(dir, "home", "run", "picode.sock"));
  await client.hello();
  const sessionId = crypto.randomUUID();
  await client.reply(
    client.send({ type: "session_create", sessionId, cwd: join(dir, "project"), mode: "full", prompt: "show me: the plan", worktree: false }),
    60_000,
  );
  await client.reply(client.send({ type: "session_open", sessionId }), 30_000);
  const reply = await client.waitFor(
    (f) => f.type === "agent_event" && f.sessionId === sessionId && f.event.type === "message_end" && JSON.stringify(f.event).includes("You chose"),
    60_000,
  );
  assert.match(JSON.stringify(reply), /ok p\d+/);
  const [item] = daemon.metadata!.panelItems(sessionId);
  assert.deepEqual([item!.kind, item!.title, item!.content], ["markdown", "The plan", "# The plan"]);
  client.close();
});
