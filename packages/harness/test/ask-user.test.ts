import { test } from "node:test";
import assert from "node:assert/strict";
import piosHarness, { askTimeoutMs, MULTI_MARKER } from "../index.ts";

interface Tool {
  name: string;
  execute: (...args: unknown[]) => Promise<{ content: { type: string; text: string }[] }>;
}

/** The harness as pi would load it, with dialogs that answer at once. */
function load(answer: string | undefined) {
  const tools: Tool[] = [];
  piosHarness({ registerTool: (tool: Tool) => tools.push(tool) } as never);
  const asked: { method: string; title: string; options?: string[]; timeout?: number }[] = [];
  const ctx = {
    ui: {
      select: async (title: string, options: string[], opts: { timeout?: number }) => {
        asked.push({ method: "select", title, options, timeout: opts.timeout });
        return answer;
      },
      input: async (title: string, _placeholder: unknown, opts: { timeout?: number }) => {
        asked.push({ method: "input", title, timeout: opts.timeout });
        return answer;
      },
    },
  };
  const run = (params: object) => tools[0]!.execute("call-1", params, undefined, undefined, ctx);
  return { tools, asked, run };
}

test("the harness adds one tool, ask_user", () => {
  assert.deepEqual(load("x").tools.map((t) => t.name), ["ask_user"]);
});

test("a question with options is a choice, and the answer goes back to the model", async () => {
  const { asked, run } = load("SQLite");
  const result = await run({ question: "Which database?", options: ["Redis", "SQLite", " "] });
  assert.deepEqual(asked, [
    { method: "select", title: "Which database?", options: ["Redis", "SQLite"], timeout: 24 * 3_600_000 },
  ]);
  assert.equal(result.content[0]!.text, "SQLite");
});

test("a question without options takes typed text", async () => {
  const { asked, run } = load("call it cache-v2");
  const result = await run({ question: "What should the branch be called?" });
  assert.equal(asked[0]!.method, "input");
  assert.equal(result.content[0]!.text, "call it cache-v2");
});

test("several picks are marked in the title, for clients that allow them", async () => {
  const { asked, run } = load("a, b");
  await run({ question: "Which files?", options: ["a", "b"], multi: true });
  assert.equal(asked[0]!.title, `Which files?${MULTI_MARKER}`);
});

test("no answer, a cancel or a timeout, says so rather than returning nothing", async () => {
  const { run } = load(undefined);
  assert.equal((await run({ question: "Ready?" })).content[0]!.text, "no answer");
});

test("a question waits a day unless told otherwise", () => {
  assert.equal(askTimeoutMs({}), 24 * 3_600_000);
  assert.equal(askTimeoutMs({ PIOS_ASK_TIMEOUT_HOURS: "2" }), 2 * 3_600_000);
  assert.equal(askTimeoutMs({ PIOS_ASK_TIMEOUT_HOURS: "nonsense" }), 24 * 3_600_000);
  assert.equal(askTimeoutMs({ PIOS_ASK_TIMEOUT_HOURS: "0" }), 24 * 3_600_000);
});
