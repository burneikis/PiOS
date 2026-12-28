import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { Browser } from "../src/browser.ts";
import { startSandbox, type Sandbox } from "../src/sandbox.ts";
import { appUrl, startWeb, waitForWeb } from "../src/web.ts";

/** The composer with vim keys, driven by a keyboard at a computer's width. */

const WEB_PORT = Number(process.env.PIOS_VIM_SMOKE_WEB_PORT ?? 5192);
const API_PORT = Number(process.env.PIOS_VIM_SMOKE_API_PORT ?? 4332);
const FIELD = ".composer .cm-content";

describe("vim keys in the composer", () => {
  let sandbox: Sandbox;
  let web: ChildProcess;
  let browser: Browser;

  before(async () => {
    sandbox = await startSandbox({ scenario: "files", port: API_PORT });
    web = startWeb(sandbox.baseUrl, WEB_PORT, "ignore");
    await waitForWeb(WEB_PORT);
    browser = await Browser.launch({ viewport: { width: 1200, height: 800, scale: 1 }, mouse: true });
    await browser.goto(appUrl(sandbox, WEB_PORT));
    await browser.waitFor("#root *");
    await until(() => browser.tapText("editor"), "the scenario's session to be listed");
    await browser.waitFor(".composer textarea");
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
    browser.eval<string>(`[...document.querySelectorAll(".composer .cm-line")]
      .map((line) => line.querySelector(".cm-placeholder") ? "" : line.textContent).join("\\n")`);
  const holds = (text: string) => until(async () => (await content()) === text, `the field to hold ${JSON.stringify(text)}`);
  const mode = () => browser.eval<string | null>(`document.querySelector(".vim-mode")?.textContent ?? null`);
  const modeIs = (wanted: string | null) => until(async () => (await mode()) === wanted, `mode ${wanted}`);
  const said = (text: string) => until(async () => (await browser.text(".chat")).includes(`echo: ${text}`), `an answer to ${text}`);
  const focus = () => browser.eval(`(document.querySelector(${JSON.stringify(FIELD)}).focus(), true)`);

  /**
   * Picks README.md for what follows an `@`, and types on before the page draws
   * again: a page that is busy draws late, and the keys must not wait for it.
   */
  async function pickFileAndType(next: string): Promise<void> {
    await browser.pressAll("@READ");
    await until(async () => (await browser.text(".command-menu")).includes("README.md"), "the files");
    await browser.eval(`(() => {
      const draw = window.requestAnimationFrame;
      const held = [];
      window.requestAnimationFrame = (callback) => held.push(callback);
      window.drawAgain = () => {
        window.requestAnimationFrame = draw;
        for (const callback of held) callback(performance.now());
      };
      return true;
    })()`);
    await browser.press("Enter");
    // Each side of the late frame, as it may come between any two keys.
    await browser.press(next[0]!);
    await browser.eval("(window.drawAgain(), true)");
    await browser.pressAll(next.slice(1));
  }

  it("goes on after a file picked in the plain field", async () => {
    await browser.type(".composer textarea", "look at , please");
    await browser.eval(`(() => {
      const box = document.querySelector(".composer textarea");
      box.focus();
      box.setSelectionRange(8, 8);
      return true;
    })()`);
    await pickFileAndType("now");
    const value = () => browser.eval<string>(`document.querySelector(".composer textarea").value`);
    assert.equal(await value(), "look at @README.md now, please");
  });

  it("is off until it is turned on in settings, and keeps what was typed", async () => {
    await browser.type(".composer textarea", "half a thought");
    assert.ok(await browser.tap(".sidebar header button"), "the machine's button, which opens settings");
    await browser.waitFor(".settings");
    await browser.eval(`[...document.querySelectorAll(".settings-row")]
      .find((row) => row.textContent.includes("Vim keys")).querySelector("input").click()`);
    assert.ok(await browser.tap('.settings button[aria-label="cancel"]'));
    await browser.waitFor(FIELD);
    await holds("half a thought");
  });

  it("types as ever until Escape, then edits, repeats and undoes", async () => {
    await focus();
    await browser.pressAll(", done");
    await holds("half a thought, done");
    assert.equal(await mode(), null);
    assert.equal(await has(".composer.wrapped"), false, "one line stays beside the send button");

    await browser.press("Escape");
    await modeIs("normal");
    await browser.pressAll("0dw");
    await holds("a thought, done");
    await browser.press(".");
    await holds("thought, done");
    await browser.pressAll("uu");
    await holds("half a thought, done");
    await browser.pressAll("0cwone");
    await modeIs(null);
    await holds("one a thought, done");
    await browser.press("Escape");
  });

  it("breaks a line with Enter while inserting, and sends with it from normal mode", async () => {
    await browser.press("o");
    await browser.pressAll("two");
    await browser.press("Enter");
    await browser.pressAll("three");
    await holds("one a thought, done\ntwo\nthree");
    await until(() => has(".composer.wrapped"), "the field to take the full width");
    await browser.press("Escape");
    await browser.press("Enter");
    await said("one a thought, done");
    await holds("");
    await modeIs(null);
    await browser.press("Escape");
    await browser.press("u");
    await holds("");
    await browser.press("i");
  });

  it("changes and pastes over whole lines, the last one too, and takes back what it typed over", async () => {
    await browser.pressAll("one");
    await browser.press("Enter");
    await browser.pressAll("two");
    await browser.press("Escape");
    await browser.pressAll("yyVp");
    await holds("one\ntwo");
    await modeIs("normal");
    await browser.pressAll("ggVcnew");
    await holds("new\ntwo");
    await browser.press("Escape");
    await browser.pressAll("0RXY");
    await holds("XYw\ntwo");
    await browser.press("Backspace");
    await holds("Xew\ntwo");
    await browser.press("Escape");
    await browser.pressAll("ggdG");
    await holds("");
    await browser.press("i");
  });

  it("goes by rows on screen with gj and gk, and by whole lines with j", async () => {
    const long = Array(60).fill("word").join(" ");
    await browser.pressAll(long);
    await browser.press("Escape");
    await browser.pressAll("0ji1");
    await browser.press("Escape");
    await holds(`1${long}`);
    await browser.pressAll("gji2");
    await browser.press("Escape");
    const second = (await content()).indexOf("2");
    assert.ok(second > 20 && second < long.length, `gj went to ${second}`);
    await browser.pressAll("gki3");
    await browser.press("Escape");
    await until(async () => (await content()).startsWith("31word"), "gk to go back to the first row");
    await browser.pressAll("ggdG");
    await holds("");
    await browser.press("i");
  });

  it("does not send on the Enter that ends a search or a replacement", async () => {
    await browser.pressAll("red green red");
    await browser.press("Escape");
    await browser.pressAll("0/gre");
    await browser.press("Enter");
    await browser.press("x");
    await holds("red reen red");
    await browser.pressAll(":s/red/blue/g");
    await browser.press("Enter");
    await holds("blue reen blue");
    await browser.press("r");
    await browser.press("Enter");
    assert.match(await content(), /\n/, "r and Enter breaks the line");
    await browser.pressAll("ggdG");
    await holds("");
    await browser.press("i");
  });

  it("still sends with Control Enter, in either mode", async () => {
    await browser.pressAll("from insert");
    await browser.press("Enter", { ctrl: true });
    await said("from insert");
    await browser.pressAll("from normal");
    await browser.press("Escape");
    await browser.press("Enter", { ctrl: true });
    await said("from normal");
  });

  it("completes commands and files while inserting, and leaves the list on Escape", async () => {
    await browser.pressAll("/setti");
    await until(() => has(".command-menu"), "the commands");
    await browser.press("Escape");
    await modeIs("normal");
    await until(async () => !(await has(".command-menu")), "the list to go");
    await browser.pressAll("cc");
    await browser.pressAll("look at ");
    await pickFileAndType("now");
    await holds("look at @README.md now");
    await browser.press("Escape");
    await browser.pressAll("cclook at , please");
    await browser.press("Escape");
    await browser.pressAll("0f,i");
    await pickFileAndType("now");
    await holds("look at @README.md now, please");
    await browser.press("Escape");
    await browser.pressAll("dd");
    await browser.press("i");
  });

  it("keeps up with typing faster than the page renders", async () => {
    // Between two renders, as a busy page has it.
    await browser.eval(`(() => {
      const until = performance.now() + 400;
      const busy = () => { const end = performance.now() + 40; while (performance.now() < end); if (performance.now() < until) setTimeout(busy); };
      busy();
      return true;
    })()`);
    const text = "the quick brown fox jumps over the lazy dog";
    await browser.pressAll(text);
    await holds(text);
    await browser.press("Escape");
    await browser.pressAll("dd");
    await browser.press("i");
  });

  it("keeps the draft of each chat", async () => {
    await browser.pressAll("a draft");
    await browser.goto(`http://localhost:${WEB_PORT}/`);
    await until(() => browser.tapText("editor"), "the session");
    await browser.waitFor(FIELD);
    await holds("a draft");
    await focus();
    await browser.press("Escape");
    await browser.pressAll("dd");
    await holds("");
  });

  it("leaves the composer as it was on a phone, even with the setting on", async () => {
    await browser.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await browser.goto(`http://localhost:${WEB_PORT}/`);
    await until(() => browser.tapText("editor"), "the session");
    await browser.waitFor(".composer textarea");
    await browser.sleep(500);
    assert.equal(await has(FIELD), false);
  });
});
