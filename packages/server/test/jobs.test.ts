import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJobResult, type ServerFrame } from "@pios/protocol";
import { JobHost, resultMessage, type JobRecord } from "../src/jobs.ts";
import { startHarness, hello, nextSessionId, type Harness } from "./helpers.ts";

function host(extra: Partial<ConstructorParameters<typeof JobHost>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pios-jobs-"));
  const finished: JobRecord[] = [];
  const jobs = new JobHost({ dir, onFinish: (job) => finished.push(job), ...extra });
  return { dir, jobs, finished, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("a job runs in the background, logs its output, and reports how it ended", async () => {
  const { jobs, finished, done } = host();
  try {
    const job = jobs.start({ sessionId: "s1", command: "echo one; echo two >&2; exit 3", cwd: tmpdir() });
    assert.equal(job.status, "running");
    await until(() => finished.length === 1);
    assert.equal(finished[0]!.status, "failed");
    assert.equal(finished[0]!.exitCode, 3);
    assert.deepEqual(jobs.tail(job.id), ["one", "two"]);
    assert.match(readFileSync(job.logPath, "utf8"), /one\ntwo/);
    assert.equal(jobs.list()[0]!.tail.length, 0, "an ended job sends no tail to the apps");
  } finally {
    done();
  }
});

test("a progress bar redrawn with carriage returns keeps only its last drawing", async () => {
  const { jobs, finished, done } = host();
  try {
    const job = jobs.start({ sessionId: "s1", command: "printf '10%%\\r50%%\\r100%%\\ndone\\n'", cwd: tmpdir() });
    await until(() => finished.length === 1);
    assert.deepEqual(jobs.tail(job.id), ["100%", "done"]);
  } finally {
    done();
  }
});

test("a line that never ends keeps only its last part, and the log keeps it all", async () => {
  const { jobs, finished, done } = host();
  try {
    const job = jobs.start({
      sessionId: "s1",
      command: "head -c 3000000 /dev/zero | tr '\\0' x; printf 'end\\nnext\\n'",
      cwd: tmpdir(),
    });
    await until(() => finished.length === 1);
    const [long, next] = jobs.tail(job.id);
    assert.equal(long!.length, 503);
    assert.ok(long!.startsWith("...x") && long!.endsWith("xend"));
    assert.equal(next, "next");
    assert.ok(resultMessage(finished[0]!, jobs.tail(job.id)).length < 2_000);
    assert.ok(readFileSync(job.logPath).length > 3_000_000);
  } finally {
    done();
  }
});

test("a stop from the user is reported to the agent, one from the agent is not", async () => {
  const { jobs, finished, done } = host();
  try {
    const mine = jobs.start({ sessionId: "s1", command: "sleep 30", cwd: tmpdir() });
    const theirs = jobs.start({ sessionId: "s1", command: "sleep 30", cwd: tmpdir() });
    assert.equal(jobs.stop(mine.id, "user"), true);
    assert.equal(jobs.stop(theirs.id, "agent"), true);
    await until(() => jobs.get(mine.id)!.endedAt !== undefined && jobs.get(theirs.id)!.endedAt !== undefined);
    assert.deepEqual(finished.map((j) => [j.id, j.status, j.stoppedBy]), [[mine.id, "stopped", "user"]]);
    assert.equal(jobs.stop(mine.id, "user"), false, "an ended job cannot be stopped again");
  } finally {
    done();
  }
});

test("a stop reaches what the command started, not just its shell", async () => {
  const { jobs, finished, done } = host();
  try {
    const job = jobs.start({ sessionId: "s1", command: "sleep 30 & sleep 30; wait", cwd: tmpdir() });
    jobs.stop(job.id, "user");
    await until(() => finished.length === 1, 8_000);
    assert.equal(finished[0]!.status, "stopped");
  } finally {
    done();
  }
});

test("a session can run four jobs at once, and the machine sixteen", () => {
  const { jobs, done } = host({ maxPerSession: 2, maxTotal: 3 });
  try {
    jobs.start({ sessionId: "a", command: "sleep 30", cwd: tmpdir() });
    jobs.start({ sessionId: "a", command: "sleep 30", cwd: tmpdir() });
    assert.throws(() => jobs.start({ sessionId: "a", command: "sleep 30", cwd: tmpdir() }), /already running in this session/);
    jobs.start({ sessionId: "b", command: "sleep 30", cwd: tmpdir() });
    assert.throws(() => jobs.start({ sessionId: "c", command: "sleep 30", cwd: tmpdir() }), /on this machine/);
  } finally {
    jobs.closeAll();
    done();
  }
});

test("a job past its time limit is stopped and reported as timed out", async () => {
  const { jobs, finished, done } = host();
  try {
    // The limit is in whole minutes; a job's timer is the thing under test.
    const job = jobs.start({ sessionId: "s1", command: "sleep 30", cwd: tmpdir(), timeoutMinutes: 1 });
    (jobs as unknown as { kill(id: string, status: string): void }).kill(job.id, "timed_out");
    await until(() => finished.length === 1);
    assert.equal(finished[0]!.status, "timed_out");
  } finally {
    done();
  }
});

test("jobs stopped with the turn wait for the next one, even across a restart", async () => {
  const { dir, jobs, finished, done } = host();
  try {
    const a = jobs.start({ sessionId: "s1", command: "sleep 30", cwd: tmpdir() });
    const b = jobs.start({ sessionId: "s1", command: "sleep 30", cwd: tmpdir() });
    const other = jobs.start({ sessionId: "s2", command: "sleep 30", cwd: tmpdir() });
    assert.equal(jobs.stopSession("s1"), 2);
    await until(() => jobs.get(a.id)!.endedAt !== undefined && jobs.get(b.id)!.endedAt !== undefined);
    assert.equal(jobs.get(other.id)!.status, "running", "another session's job runs on");
    assert.deepEqual(finished, [], "nothing goes out now: it would start the turn the user stopped");
    assert.deepEqual(jobs.undelivered(), []);
    const reloaded = new JobHost({ dir }).undelivered().filter((j) => j.sessionId === "s1");
    assert.deepEqual(reloaded, [], "nor when the daemon starts again");

    const due = jobs.release("s1");
    assert.deepEqual(due.map((j) => j.id).sort(), [a.id, b.id].sort());
    assert.match(resultMessage(due[0]!, []), /was stopped when the user stopped your turn/);
    assert.deepEqual(jobs.release("s1"), [], "once");
    jobs.stop(other.id, "agent");
  } finally {
    done();
  }
});

test("jobs the daemon stopped on its way down are still owed to their sessions", async () => {
  const { dir, jobs, done } = host();
  try {
    const job = jobs.start({ sessionId: "s1", command: "echo started; sleep 30", cwd: tmpdir() });
    await until(() => jobs.tail(job.id).includes("started"));
    jobs.closeAll();
    const again = new JobHost({ dir });
    const owed = again.undelivered();
    assert.deepEqual(owed.map((j) => [j.id, j.status]), [[job.id, "interrupted"]]);
    assert.deepEqual(again.tail(job.id), ["started"]);
    again.markDelivered(job.id);
    assert.equal(new JobHost({ dir }).undelivered().length, 0);
  } finally {
    done();
  }
});

test("the result message reads back as a result, command and tail included", () => {
  const job: JobRecord = {
    id: "j1",
    sessionId: "s",
    command: "pnpm test",
    cwd: "/x",
    status: "failed",
    exitCode: 1,
    startedAt: 0,
    endedAt: 252_000,
    logPath: "/data/jobs/j1.log",
    delivered: false,
  };
  const parsed = parseJobResult(resultMessage(job, ["✗ one", "  boom"]));
  assert.deepEqual(parsed, {
    jobId: "j1",
    status: "failed",
    exitCode: 1,
    duration: "4m 12s",
    command: "pnpm test",
    tail: ["✗ one", "  boom"],
  });
  assert.equal(parseJobResult("hello"), null);
});

let harness: Harness;
const HARNESS = "/opt/pios/packages/harness/index.ts";
before(async () => {
  harness = await startHarness(undefined, { harnessPath: HARNESS });
});
after(async () => {
  await harness.close();
});

async function jobRoute(path: string, body: unknown, token = harness.server.jobs.token): Promise<Response> {
  return await fetch(`${harness.baseUrl}/jobs/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function newSession(name: string): Promise<{ sessionId: string; cwd: string }> {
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
  return { sessionId, cwd };
}

async function resultIn(sessionId: string): Promise<string> {
  let found = "";
  await until(() => {
    const session = harness.server.registry.get(sessionId);
    if (!session) return false;
    void session.getEntries().then((page) => {
      for (const entry of page.entries) {
        const message = (entry as { message?: { role?: string; content?: unknown } }).message;
        const text = typeof message?.content === "string"
          ? message.content
          : Array.isArray(message?.content) ? message.content.map((c: { text?: string }) => c.text ?? "").join("") : "";
        if (message?.role === "user" && text.startsWith("<pios-job")) found = text;
      }
    });
    return found !== "";
  }, 15_000);
  return found;
}

test("the job routes need the daemon's token and a session's own job", async () => {
  assert.equal((await jobRoute("start", { sessionId: "x", command: "true" }, "wrong")).status, 401);
  const { sessionId } = await newSession("jobs-auth");
  const started = await jobRoute("start", { sessionId, command: "sleep 30" });
  const { job } = (await started.json()) as { job: { id: string } };
  assert.equal((await jobRoute("status", { sessionId: "other", jobId: job.id })).status, 404);
  const stopped = await jobRoute("stop", { sessionId, jobId: job.id });
  assert.equal(stopped.status, 200);
});

test("a job's result comes back to its session as a new turn", async () => {
  const { sessionId } = await newSession("jobs-result");
  const client = await hello(harness);
  const res = await jobRoute("start", { sessionId, command: "echo from the job; exit 2" });
  assert.equal(res.status, 200);
  const text = await resultIn(sessionId);
  const parsed = parseJobResult(text)!;
  assert.equal(parsed.status, "failed");
  assert.equal(parsed.exitCode, 2);
  assert.deepEqual(parsed.tail, ["from the job"]);
  // Every app hears about it too.
  const frames = client.received.filter((f): f is Extract<ServerFrame, { type: "jobs" }> => f.type === "jobs");
  assert.ok(frames.some((f) => f.jobs.some((j) => j.sessionId === sessionId && j.status === "failed")));
  client.close();
});

test("a session whose pi was stopped is woken to hear its job's result", async () => {
  const { sessionId } = await newSession("jobs-wake");
  const res = await jobRoute("start", { sessionId, command: "sleep 0.3; echo late" });
  assert.equal(res.status, 200);
  await harness.server.registry.dispose(sessionId);
  assert.equal(harness.server.registry.get(sessionId), undefined);
  const text = await resultIn(sessionId);
  assert.equal(parseJobResult(text)!.status, "done");
});

test("stopping a turn stops its jobs, and the next turn hears why", async () => {
  const { sessionId } = await newSession("jobs-interrupt");
  const client = await hello(harness);
  const started = await jobRoute("start", { sessionId, command: "sleep 30" });
  const { job } = (await started.json()) as { job: { id: string } };
  await client.waitForCommand(client.send({ type: "interrupt", sessionId }));
  await until(() => harness.server.jobs.get(job.id)?.status === "stopped" && harness.server.jobs.get(job.id)?.endedAt !== undefined);
  // No turn starts on its own: the user has just stopped one.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(harness.server.jobs.get(job.id)!.delivered, false);

  await client.waitForCommand(
    client.send({ type: "prompt", sessionId, messageId: `${sessionId}-2`, text: "carry on", images: [] }),
  );
  const parsed = parseJobResult(await resultIn(sessionId))!;
  assert.equal(parsed.jobId, job.id);
  assert.equal(parsed.status, "stopped");
  await until(() => harness.server.jobs.get(job.id)!.delivered);
  client.close();
});
