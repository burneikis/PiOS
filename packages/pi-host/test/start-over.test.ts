import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { messageText } from "@pios/protocol";
import { SessionRegistry, subprocessHost } from "../src/registry.ts";
import type { PiSession } from "../src/types.ts";

const FAKE_PI = fileURLToPath(new URL("./fake-pi.ts", import.meta.url));

async function turn(session: PiSession, text: string): Promise<void> {
  const settled = new Promise<void>((done) => {
    const stop = session.subscribe(({ event }) => {
      if (event.type !== "agent_event" || event.event.type !== "agent_settled") return;
      stop();
      done();
    });
  });
  assert.equal((await session.prompt(text)).accepted, true);
  await settled;
}

async function withRegistry(run: (registry: SessionRegistry, dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pios-over-"));
  const registry = new SessionRegistry(
    subprocessHost({ command: process.execPath, argsPrefix: [FAKE_PI], sessionDir: dir, requestTimeoutMs: 10_000 }),
    { idleMs: 0, restartDelayMs: 0 },
  );
  try {
    await run(registry, dir);
  } finally {
    await registry.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a session that starts over keeps its id and transcript, and goes on after a sleep", () =>
  withRegistry(async (registry, dir) => {
    const session = await registry.create({ id: "s", cwd: dir });
    await turn(session, "first");
    const file = session.info.sessionFile;
    assert.equal(await registry.startOver("s", { fileId: "t" }), true);
    await turn(session, "second");
    assert.equal(session.id, "s");
    assert.notEqual(session.info.sessionFile, file);
    assert.deepEqual(session.info.earlierFiles, [file]);

    await (session as unknown as { sleep(): Promise<void> }).sleep();
    await turn(session, "third");
    const { entries } = await session.getEntries();
    const asked = entries.flatMap((e) => (e.message?.role === "user" ? [messageText(e.message)] : []));
    assert.deepEqual(asked, ["first", "second", "third"]);
  }));

test("it does not start over mid-turn", () =>
  withRegistry(async (registry, dir) => {
    const session = await registry.create({ id: "s", cwd: dir });
    await session.prompt("ASK_DIALOG");
    const file = session.info.sessionFile;
    assert.equal(await registry.startOver("s", { fileId: "t" }), false);
    assert.equal(session.info.sessionFile, file);
    assert.ok(!session.info.earlierFiles);
  }));

test("a model that is gone by then is left behind, not the chat", () =>
  withRegistry(async (registry, dir) => {
    const session = await registry.create({ id: "s", fileId: "t", cwd: dir, model: "acme/retired" });
    assert.equal(session.info.model?.modelId, "fast-1");
    await turn(session, "still here");
  }));
