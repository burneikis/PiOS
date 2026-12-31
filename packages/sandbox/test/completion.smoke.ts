import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  mkdirSync(join(home, "My Docs"));
  writeFileSync(join(home, "My Docs", "plan.md"), "");
  mkdirSync(join(home, "Code", "app"), { recursive: true });
  writeFileSync(join(home, "Code", "app", "main.ts"), "");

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

  it("goes through directories to a file for an @, in the project and outside it", async () => {
    const pick = async (from: string, entry: string, to: string) => {
      await until(async () => (await typed()) === from && (await offered()).includes(entry), `${entry} to be offered`);
      await browser.eval(`[...document.querySelectorAll("${MENU} .list-row")][${(await offered()).indexOf(entry)}].click()`);
      await until(async () => (await typed()) === to, `${entry} in the composer`);
    };
    assert.ok(await browser.type(FIELD, "see @app"));
    await pick("see @app", "Code/app/", "see @Code/app/");
    await pick("see @Code/app/", "Code/app/main.ts", "see @Code/app/main.ts ");
    assert.deepEqual(await offered(), [], "a file ends it");

    assert.ok(await browser.type(FIELD, "see @~/"));
    await pick("see @~/", "~/My Docs/", 'see @"~/My Docs/"');
    await pick('see @"~/My Docs/"', "~/My Docs/plan.md", 'see @"~/My Docs/plan.md" ');
  });

  it("goes on with the keyboard, one directory per Enter", async () => {
    assert.ok(await browser.type(FIELD, "@~/Cod"));
    await until(async () => (await offered())[0] === "~/Code/", "the directory");
    await browser.press("Enter");
    await until(async () => (await offered())[0] === "~/Code/app/", "what is in it");
    await browser.press("Enter");
    await until(async () => (await offered())[0] === "~/Code/app/main.ts", "what is in that");
    await browser.press("Enter");
    await until(async () => (await typed()) === "@~/Code/app/main.ts ", "the file");
  });
});
