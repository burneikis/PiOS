import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { Browser } from "../src/browser.ts";
import { startSandbox, type Sandbox } from "../src/sandbox.ts";
import { appUrl, startWeb, waitForWeb } from "../src/web.ts";

/** What the composer offers for a `/` and an `@`. */

const WEB_PORT = Number(process.env.PIOS_COMPLETION_SMOKE_WEB_PORT ?? 5195);
const API_PORT = Number(process.env.PIOS_COMPLETION_SMOKE_API_PORT ?? 4335);
const FIELD = ".composer textarea";
const MENU = ".command-menu";

describe("completion in the composer", () => {
  let sandbox: Sandbox;
  let web: ChildProcess;
  let browser: Browser;
  // Its own home, since a new session starts there.
  const realHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), "pios-home-"));

  before(async () => {
    sandbox = await startSandbox({ scenario: "many-sessions", port: API_PORT });
    web = startWeb(sandbox.baseUrl, WEB_PORT, "ignore");
    await waitForWeb(WEB_PORT);
    browser = await Browser.launch();
    process.env.HOME = home;
    await browser.goto(appUrl(sandbox, WEB_PORT));
  });

  after(async () => {
    process.env.HOME = realHome;
    await browser?.close();
    web?.kill();
    await sandbox?.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await browser.sleep(50);
    }
    assert.fail(`timed out waiting for ${what}`);
  }

  const typed = () => browser.eval<string>(`document.querySelector("${FIELD}").value`);
  const offered = () =>
    browser.eval<string[]>(`[...document.querySelectorAll("${MENU} .list-row")].map((row) => row.querySelector(".line").textContent)`);

  it("offers saved prompts in a new chat, and sends one as its first message", async () => {
    await browser.waitFor('button[aria-label="new session"]', 20_000);
    assert.ok(await browser.tap('button[aria-label="new session"]'));
    await until(async () => (await browser.text(".picker .path")) === home, "the folders");
    assert.ok(await browser.tapText("Start here"));
    await browser.waitFor(FIELD);
    assert.ok(await browser.type(FIELD, "/fix"));
    await until(async () => (await offered()).includes("/fix-tests"), "the saved prompt");
    assert.ok(await browser.tapText("/fix-tests"));
    await until(async () => (await typed()) === "/fix-tests ", "the prompt in the composer");
    assert.ok(await browser.type(FIELD, "/fix-tests quickly"));
    assert.ok(await browser.tap('button[aria-label="send"]'));
    await until(async () => (await browser.text(".chat")).includes("echo: /fix-tests quickly"), "the answer");
  });
});
