import "./clean-env.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAnswers, questionsOf } from "@pios/protocol";
import { askTimeoutMs, askTitle } from "../ask-user.ts";
import piosHarness from "../index.ts";
import { ASK_USER_DESCRIPTION } from "../tool-specs.ts";

interface Tool {
  name: string;
  description: string;
  execute: (...args: unknown[]) => Promise<{ content: { type: string; text: string }[] }>;
}

/** The harness as pi would load it, with a dialog that answers at once. */
function load(answer: string | undefined) {
  const tools: Tool[] = [];
  piosHarness({ registerTool: (tool: Tool) => tools.push(tool) } as never);
  const asked: { title: string; placeholder: string; timeout?: number }[] = [];
  const ctx = {
    ui: {
      input: async (title: string, placeholder: string, opts: { timeout?: number }) => {
        asked.push({ title, placeholder, timeout: opts.timeout });
        return answer;
      },
    },
  };
  const run = (params: object) => tools[0]!.execute("call-1", params, undefined, undefined, ctx);
  return { tools, asked, run };
}

const three = [
  { question: "Which store?", options: ["Redis", "SQLite", " "] },
  { question: "Which platforms?", options: ["macOS", "Linux", "iOS"], multi: true },
  { question: "Anything about the keys?" },
];

test("the harness adds one tool, ask_user, with a short description", () => {
  const { tools } = load("x");
  assert.deepEqual(tools.map((t) => t.name), ["ask_user"]);
  assert.ok(ASK_USER_DESCRIPTION.length < 120);
});

test("several questions go out as one dialog that clients read as a card", async () => {
  const { asked, run } = load(undefined);
  await run({ questions: three });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.timeout, 24 * 3_600_000);
  assert.deepEqual(questionsOf({ method: "input", placeholder: asked[0]!.placeholder }), [
    { question: "Which store?", options: ["Redis", "SQLite"] },
    { question: "Which platforms?", options: ["macOS", "Linux", "iOS"], multi: true },
    { question: "Anything about the keys?" },
  ]);
});

test("a client without the card still sees every question in the title", () => {
  assert.equal(
    askTitle([{ question: "Which store?", options: ["Redis", "SQLite"] }, { question: "Anything else?" }]),
    "1. Which store? (Redis / SQLite)\n2. Anything else?",
  );
  assert.equal(askTitle([{ question: "Ready?" }]), "Ready?");
});

test("the card's answers reach the model one line per question", async () => {
  const value = encodeAnswers([{ picks: ["Redis"] }, { picks: ["macOS", "iOS"], text: "FreeBSD" }, null]);
  const result = await load(value).run({ questions: three });
  assert.equal(
    result.content[0]!.text,
    'Which store? -> Redis\nWhich platforms? -> macOS, iOS, Other: "FreeBSD"\nAnything about the keys? -> (skipped)',
  );
});

test("one question gets just its answer, typed or picked", async () => {
  const picked = await load(encodeAnswers([{ picks: ["SQLite"] }])).run({ questions: [three[0]] });
  assert.equal(picked.content[0]!.text, "SQLite");
  const typed = await load(encodeAnswers([{ picks: [], text: "Postgres" }])).run({ questions: [three[0]] });
  assert.equal(typed.content[0]!.text, "Postgres");
});

test("text typed into a plain text box reaches the model as written", async () => {
  assert.equal((await load("redis please").run({ questions: [three[0]] })).content[0]!.text, "redis please");
  assert.equal(
    (await load("redis, mac").run({ questions: three })).content[0]!.text,
    "The user answered in their own words:\nredis, mac",
  );
});

test("no answer, a cancel, a timeout or all skipped, says so rather than returning nothing", async () => {
  assert.equal((await load(undefined).run({ questions: three })).content[0]!.text, "no answer");
  assert.equal((await load(encodeAnswers([null, null, null])).run({ questions: three })).content[0]!.text, "no answer");
});

test("a question waits a day unless told otherwise", () => {
  assert.equal(askTimeoutMs({}), 24 * 3_600_000);
  assert.equal(askTimeoutMs({ PIOS_ASK_TIMEOUT_HOURS: "2" }), 2 * 3_600_000);
  assert.equal(askTimeoutMs({ PIOS_ASK_TIMEOUT_HOURS: "nonsense" }), 24 * 3_600_000);
  assert.equal(askTimeoutMs({ PIOS_ASK_TIMEOUT_HOURS: "0" }), 24 * 3_600_000);
});
