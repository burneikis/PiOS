/**
 * The harness in a real `pi --mode rpc`. Only the model is fake: an
 * OpenAI-compatible server on the loopback that calls `ask_user` and then
 * repeats what it got back. pi runs with a throwaway agent dir, so nothing of
 * the developer's own pi setup is read or written. Skipped without `pi`.
 */
import "./clean-env.ts";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAnswers, questionsOf } from "@pios/protocol";
import { SubprocessSession, type BufferedEvent } from "@pios/pi-host";
import { BARE_FLAGS, modeArgs } from "../../server/src/session-modes.ts";
import { pilotArgs, PILOT_TOOLS, PROJECT_TOOLS } from "../../server/src/pilot.ts";

const PI = fileURLToPath(new URL("../../../node_modules/.bin/pi", import.meta.url));
const HARNESS = fileURLToPath(new URL("../index.ts", import.meta.url));
const hasPi = existsSync(PI);

let dir: string;
let model: Server;
let port = 0;
const offered: string[][] = [];
/** The system prompt of each request, where pi puts AGENTS.md. */
const systems: string[] = [];
/** Each request whole. */
const bodies: string[] = [];

function waitFor(session: SubprocessSession, match: (e: BufferedEvent) => boolean, ms = 60_000) {
  return new Promise<BufferedEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    const off = session.subscribe((event) => {
      if (!match(event)) return;
      clearTimeout(timer);
      off();
      resolve(event);
    });
  });
}

before(async () => {
  if (!hasPi) return;
  dir = mkdtempSync(join(tmpdir(), "pios-harness-"));
  model = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const request = JSON.parse(body) as {
        tools?: { function: { name: string } }[];
        messages: { role: string; content?: unknown }[];
      };
      bodies.push(body);
      const tools = (request.tools ?? []).map((t) => t.function.name);
      offered.push(tools);
      systems.push(JSON.stringify(request.messages.filter((m) => m.role === "system" || m.role === "developer")));
      const answer = request.messages.find((m) => m.role === "tool");
      const delta = answer
        ? { role: "assistant", content: `You chose ${JSON.stringify(answer.content)}` }
        : tools.includes("ask_user")
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "ask_user", arguments: JSON.stringify({ questions: [{ question: "Which colour?", options: ["red", "blue"] }, { question: "Which size?" }] }) },
                },
              ],
            }
          : { role: "assistant", content: "I have no way to ask you." };
      const chunk = (choice: unknown) =>
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "fake", choices: [choice] })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk({ index: 0, delta, finish_reason: null });
      chunk({ index: 0, delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  port = (model.address() as { port: number }).port;
});

after(() => {
  if (!hasPi) return;
  model.close();
  rmSync(dir, { recursive: true, force: true });
});

function start(extraArgs: string[], extraEnv: Record<string, string> = {}) {
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(dir, "project"), { recursive: true });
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
  return SubprocessSession.start(
    { cwd: join(dir, "project"), trustProject: true },
    {
      command: PI,
      sessionDir: join(dir, "sessions"),
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", ...extraEnv },
      extraArgs: ["-e", provider, "--model", "fakeprov/fake", ...extraArgs],
      requestTimeoutMs: 60_000,
    },
  );
}

test("with the harness, ask_user asks several questions at once and hands the answers to the model", { skip: !hasPi }, async () => {
  const session = await start(["-e", HARNESS]);
  try {
    const asked = waitFor(session, (e) => e.event.type === "extension_ui_request" && e.event.request.method === "input");
    await session.prompt("ask me something");
    const event = await asked;
    assert.ok(event.event.type === "extension_ui_request");
    const request = event.event.request;
    assert.equal(request.title, "1. Which colour? (red / blue)\n2. Which size?");
    assert.deepEqual(questionsOf(request), [{ question: "Which colour?", options: ["red", "blue"] }, { question: "Which size?" }]);
    assert.equal(request.timeout, 24 * 3_600_000);
    assert.equal(session.info.awaitingInput, true);

    const reply = waitFor(
      session,
      (e) => e.event.type === "agent_event" && e.event.event.type === "message_end" && JSON.stringify(e.event.event).includes("You chose"),
    );
    session.answerDialog({ type: "extension_ui_response", id: request.id, value: encodeAnswers([{ picks: [], text: "teal" }, { picks: [], text: "large" }]) });
    const said = JSON.stringify((await reply).event);
    for (const part of ["Which colour? -> ", "teal", "Which size? -> ", "large"]) assert.ok(said.includes(part), `missing ${part}`);
  } finally {
    await session.dispose();
  }
});

test("a session the daemon started is offered the artifact tool, and told when to use it", { skip: !hasPi }, async () => {
  const session = await start(["-e", HARNESS], { PIOS_JOBS_URL: "http://127.0.0.1:1", PIOS_JOBS_TOKEN: "t" });
  try {
    const asked = waitFor(session, (e) => e.event.type === "extension_ui_request");
    await session.prompt("ask me something");
    await asked;
    assert.ok(offered.at(-1)!.includes("artifact"), `tools: ${offered.at(-1)!.join(", ")}`);
    assert.match(bodies.at(-1)!, /Use it without being asked when what you made is for them to look at/);
  } finally {
    await session.dispose();
  }
});

test("without it, the model is never offered ask_user", { skip: !hasPi }, async () => {
  const session = await start([]);
  try {
    const settled = waitFor(session, (e) => e.event.type === "agent_event" && e.event.event.type === "agent_settled");
    await session.prompt("ask me something");
    await settled;
    const last = offered.at(-1)!;
    assert.ok(!last.includes("ask_user"), `tools: ${last.join(", ")}`);
    assert.ok(last.length > 0, "the built-in tools are still offered");
  } finally {
    await session.dispose();
  }
});

test("Pilot: pi offers its tools alone, runs on a provider from an extension, and takes pilot's prompt", { skip: !hasPi }, async () => {
  writeFileSync(join(dir, "project", "AGENTS.md"), "Always answer in French.");
  const session = await start(modeArgs("pilot", HARNESS), {
    PIOS_PILOT: "1",
    PIOS_JOBS_URL: "http://127.0.0.1:1",
    PIOS_JOBS_TOKEN: "t",
  });
  try {
    const asked = waitFor(session, (e) => e.event.type === "extension_ui_request" && e.event.request.method === "input");
    await session.prompt("ask me something");
    await asked;
    assert.deepEqual([...offered.at(-1)!].sort(), [...PILOT_TOOLS].sort());
    assert.match(systems.at(-1)!, /You are pilot/);
    assert.doesNotMatch(systems.at(-1)!, /French/);
  } finally {
    await session.dispose();
  }
});

test("Project: its chat's pi offers its tools alone and takes the project's prompt", { skip: !hasPi }, async () => {
  const session = await start(pilotArgs(HARNESS, undefined, { name: "Garden", cwd: "/srv/garden" }), {
    PIOS_PROJECT: "1",
    PIOS_JOBS_URL: "http://127.0.0.1:1",
    PIOS_JOBS_TOKEN: "t",
  });
  try {
    const asked = waitFor(session, (e) => e.event.type === "extension_ui_request" && e.event.request.method === "input");
    await session.prompt("ask me something");
    await asked;
    assert.deepEqual([...offered.at(-1)!].sort(), [...PROJECT_TOOLS].sort());
    assert.match(systems.at(-1)!, /the chat of the project .{1,2}Garden.{1,2} in pios[^]*Its folder is \/srv\/garden\./);
  } finally {
    await session.dispose();
  }
});

test("Pilot starting over: a new file under its own id, on the same model, told what came before", { skip: !hasPi }, async () => {
  const session = await start(modeArgs("pilot", HARNESS), { PIOS_PILOT: "1", PIOS_JOBS_URL: "http://127.0.0.1:9", PIOS_JOBS_TOKEN: "t" });
  try {
    const answer = async (text: string) => {
      const asked = waitFor(session, (e) => e.event.type === "extension_ui_request");
      const settled = waitFor(session, (e) => e.event.type === "agent_event" && e.event.event.type === "agent_settled");
      await session.prompt(text);
      const { event } = await asked;
      if (event.type === "extension_ui_request") {
        session.answerDialog({ type: "extension_ui_response", id: event.request.id, value: encodeAnswers([{ picks: ["red"] }, null]) });
      }
      await settled;
    };
    await answer("the walrus is called Bertie");
    const before = await session.getEntries();
    const { model, sessionFile } = session.info;
    const fileId = randomUUID();
    assert.equal(await session.startOver({ fileId, extraArgs: pilotArgs(HARNESS, "It was about a walrus.") }), true);
    assert.equal(session.info.leafId, before.leafId);
    await answer("and now?");
    assert.match(systems.at(-1)!, /You are pilot[^]*It was about a walrus\./);
    assert.ok(!bodies.at(-1)!.includes("Bertie"), "the model starts with an empty context");
    assert.deepEqual(session.info.model, model);
    assert.notEqual(session.info.sessionFile, sessionFile);
    const header = JSON.parse(readFileSync(session.info.sessionFile!, "utf8").split("\n")[0]!) as { id: string };
    assert.equal(header.id, fileId);
    const after = await session.getEntries();
    assert.deepEqual(after.entries.slice(0, before.entries.length), before.entries);
  } finally {
    await session.dispose();
  }
});

test("Bare: pi takes the flags, offers no tools and leaves AGENTS.md out", { skip: !hasPi }, async () => {
  const project = join(dir, "project");
  // Context a Bare session must not see.
  writeFileSync(join(project, "AGENTS.md"), "Always answer in French.");
  const session = await start(BARE_FLAGS);
  try {
    const settled = waitFor(session, (e) => e.event.type === "agent_event" && e.event.event.type === "agent_settled");
    await session.prompt("what is 2 + 2?");
    await settled;
    assert.deepEqual(offered.at(-1), []);
    assert.doesNotMatch(systems.at(-1)!, /French/);
  } finally {
    await session.dispose();
  }

  // The same project without Bare does read it, so the check above means something.
  const plain = await start([]);
  try {
    const settled = waitFor(plain, (e) => e.event.type === "agent_event" && e.event.event.type === "agent_settled");
    await plain.prompt("what is 2 + 2?");
    await settled;
    assert.match(systems.at(-1)!, /French/);
  } finally {
    await plain.dispose();
  }
});
