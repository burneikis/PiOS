import "./clean-env.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { jobsClient, type JobView } from "../daemon.ts";
import { describeJob } from "../describe.ts";
import { registerJobTools } from "../index.ts";

test("no job tools for a pi the daemon did not start", () => {
  assert.equal(jobsClient({}), null);
  assert.equal(jobsClient({ PIOS_JOBS_URL: "http://127.0.0.1:1" }), null);
});

const view: JobView = {
  id: "j1",
  command: "pnpm test",
  cwd: "/p",
  status: "running",
  startedAt: Date.now() - 5_000,
  logPath: "/data/jobs/j1.log",
  tail: ["ok 1"],
};

test("the tools call the daemon as their own session, with its token", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ job: view }), { status: 200 });
  }) as unknown as typeof fetch;
  const client = jobsClient({ PIOS_JOBS_URL: "http://127.0.0.1:4310", PIOS_JOBS_TOKEN: "tok" }, fetcher)!;

  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: unknown }> }>();
  registerJobTools({ registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never) } as never, client);
  const ctx = { sessionManager: { getSessionId: () => "s9" } };

  const started = await tools.get("bash_background")!.execute("t1", { command: "pnpm test" }, undefined, undefined, ctx);
  assert.match(started.content[0]!.text, /Started background job j1/);
  assert.deepEqual(started.details, { jobId: "j1", command: "pnpm test" });
  assert.equal(calls[0]!.url, "http://127.0.0.1:4310/jobs/start");
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer tok");
  assert.equal(JSON.parse(String(calls[0]!.init.body)).sessionId, "s9");

  await tools.get("background_job")!.execute("t2", { job_id: "j1", action: "stop" }, undefined, undefined, ctx);
  assert.equal(calls[1]!.url, "http://127.0.0.1:4310/jobs/stop");
});

test("a refusal from the daemon reaches the model in its own words", async () => {
  const fetcher = (async () =>
    new Response(JSON.stringify({ error: "too_many_jobs", message: "4 background jobs are already running" }), { status: 429 })) as unknown as typeof fetch;
  const client = jobsClient({ PIOS_JOBS_URL: "http://x", PIOS_JOBS_TOKEN: "t" }, fetcher)!;
  await assert.rejects(client.call("start", { command: "x" }), /4 background jobs/);
});

test("a job reads as its state, log and latest output", () => {
  assert.match(describeJob(view), /^Job j1 is still running \(\d+s so far\): pnpm test\nFull log: \/data\/jobs\/j1\.log\nLast 1 lines:\nok 1$/);
  assert.match(describeJob({ ...view, status: "failed", exitCode: 1, tail: [] }), /ended: failed, exit code 1/);
});
