import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Browser } from "../src/browser.ts";
import { startSandbox, type Sandbox } from "../src/sandbox.ts";
import { appUrl, startWeb, waitForWeb } from "../src/web.ts";

/** The file editor with vim keys, driven by a keyboard at a computer's width. */

const WEB_PORT = Number(process.env.PIOS_VIM_SMOKE_WEB_PORT ?? 5192);
const API_PORT = Number(process.env.PIOS_VIM_SMOKE_API_PORT ?? 4332);

describe("vim keys in the file editor", () => {
  let sandbox: Sandbox;
  let web: ChildProcess;
  let browser: Browser;

  before(async () => {
    sandbox = await startSandbox({ scenario: "files", port: API_PORT });
    web = startWeb(sandbox.baseUrl, WEB_PORT, "ignore");
    await waitForWeb(WEB_PORT);
    browser = await Browser.launch({ viewport: { width: 1200, height: 800, scale: 1 } });
    await browser.goto(appUrl(sandbox, WEB_PORT));
    await browser.waitFor("#root *");
    await until(() => browser.tapText("editor"), "the scenario's session to be listed");
    await browser.waitFor("textarea");
  });

  after(async () => {
    await browser?.close();
    web?.kill();
    await sandbox?.close();
  });

  async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await browser.sleep(50);
    }
    assert.fail(`timed out waiting for ${what}`);
  }

  const has = (selector: string) => browser.eval<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);
  const content = () =>
    browser.eval<string>(`[...document.querySelectorAll(".cm-line")].map((line) => line.textContent).join("\\n")`);
  const status = () => browser.text(".cm-vim-panel");
  const onDisk = (name: string) =>
    join(sandbox.sessions.find((s) => s.id === "sbx-files")!.cwd, name);
  const shows = (text: string) => until(async () => (await content()) === text, `the editor to hold ${JSON.stringify(text)}`);

  async function openFile(name: string): Promise<void> {
    await browser.waitFor(".chat");
    assert.ok(await browser.tap('button[aria-label="session menu"]'));
    assert.ok(await browser.tap(".menu-popover .list-row"));
    await browser.waitFor(".file-view");
    // Files reopens on whatever was open last.
    if (await has(".file-title")) await browser.tap(".file-title");
    await until(() => browser.tapText(name), `${name} in the tree`);
    await browser.waitFor(".cm-editor");
  }

  async function command(line: string): Promise<void> {
    await browser.pressAll(`:${line}`);
    await browser.press("Enter");
  }

  it("is off until it is turned on in settings", async () => {
    await openFile("config.yaml");
    assert.equal(await has(".cm-vim-panel"), false);
    assert.ok(await browser.tapText("Edit"), "the file opens for reading");
    assert.ok(await browser.tap('.file-view button[aria-label="back to chat"]'));

    assert.ok(await browser.tap(".sidebar header button"), "the machine's button, which opens settings");
    await browser.waitFor(".settings");
    await browser.eval(`[...document.querySelectorAll(".settings-row")]
      .find((row) => row.textContent.includes("Vim keys")).querySelector("input").click()`);
    assert.ok(await browser.tap('.settings button[aria-label="cancel"]'));
  });

  it("opens in normal mode with the keyboard on the file, and edits and undoes", async () => {
    await openFile("config.yaml");
    await until(async () => (await status()).includes("NORMAL"), "normal mode");
    const original = await content();

    await browser.pressAll("jdd");
    await shows(original.split("\n").filter((_, at) => at !== 1).join("\n"));
    await browser.press("u");
    await shows(original);

    await browser.pressAll("ggcwtitle");
    assert.match(await status(), /INSERT/);
    await browser.press("Escape");
    assert.match(await status(), /NORMAL/, "Escape leaves insert mode, not the file");
    await shows(original.replace("name", "title"));
  });

  it("refuses to quit over unsaved edits, and saves with :w", async () => {
    assert.ok(await has(".dirty-dot"));
    await command("q");
    await until(async () => (await status()).includes("Unsaved changes"), "the refusal");
    assert.ok(await has(".file-view"));

    await command("w");
    await until(async () => !(await has(".dirty-dot")), "the save");
    assert.match(readFileSync(onDisk("config.yaml"), "utf8"), /^title: sandbox\n/);

    await command("w elsewhere.txt");
    await until(async () => (await status()).includes("no file name"), "the refusal of a name");
    await command("q");
    await browser.waitFor(".chat");
  });

  it("drops the edits with :q!, and saves and leaves with :wq", async () => {
    await openFile("README.md");
    const original = await content();
    await browser.pressAll("ddx");
    await until(() => has(".dirty-dot"), "an unsaved edit");
    await command("q!");
    await browser.waitFor(".chat");

    await openFile("README.md");
    await shows(original);
    assert.equal(await has(".dirty-dot"), false, "no draft came back");

    await browser.pressAll("Onew first line");
    await browser.press("Escape");
    await command("wq");
    await browser.waitFor(".chat");
    assert.match(readFileSync(onDisk("README.md"), "utf8"), /^new first line\n/);
  });

  it("stays in the file when a save meets a newer version, and :e! takes that one", async () => {
    await openFile("notes.txt");
    await browser.pressAll("dd");
    writeFileSync(onDisk("notes.txt"), "from the agent\r\n");
    await command("wq");
    await browser.waitFor(".file-conflict");
    assert.equal(readFileSync(onDisk("notes.txt"), "utf8"), "from the agent\r\n");

    await command("e!");
    await until(async () => (await content()).startsWith("from the agent"), "the newer version");
    assert.equal(await has(".dirty-dot"), false, "a reload is not an edit");
    assert.equal(await has(".file-conflict"), false);
    await command("q");
    await browser.waitFor(".chat");
  });

  it("selects, searches and moves in a file that cannot be edited", async () => {
    await openFile("bundle.min.js");
    await until(async () => (await status()).includes("NORMAL"), "normal mode");
    const before = await content();
    await browser.pressAll("wx");
    assert.equal(await content(), before);
    await browser.press("v");
    await until(async () => (await status()).includes("VISUAL"), "visual mode");
    await browser.press("Escape");
    await command("q");
    await browser.waitFor(".chat");
  });

  it("leaves the editor as it was on a phone, even with the setting on", async () => {
    await browser.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await browser.goto(appUrl(sandbox, WEB_PORT));
    await until(() => browser.tapText("editor"), "the session");
    await openFile("config.yaml");
    assert.equal(await browser.eval(`matchMedia("(hover: hover) and (pointer: fine)").matches`), false);
    assert.ok(await browser.tapText("Edit"), "the file opens for reading");
    assert.equal(await has(".cm-vim-panel"), false);
  });
});
