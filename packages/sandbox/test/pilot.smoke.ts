import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { Browser } from "../src/browser.ts";
import { startSandbox, type Sandbox } from "../src/sandbox.ts";
import { appUrl, startWeb, waitForWeb } from "../src/web.ts";

/** Pilot on a phone-sized screen: the way in, a session started, a question answered, the way back. */

const WEB_PORT = Number(process.env.PIOS_PILOT_SMOKE_WEB_PORT ?? 5190);
const API_PORT = Number(process.env.PIOS_PILOT_SMOKE_API_PORT ?? 4330);

describe("pilot in the web app", () => {
  let sandbox: Sandbox;
  let web: ChildProcess;
  let browser: Browser;

  before(async () => {
    sandbox = await startSandbox({ scenario: "pilot", port: API_PORT });
    web = startWeb(sandbox.baseUrl, WEB_PORT, "ignore");
    await waitForWeb(WEB_PORT);
    browser = await Browser.launch();
    await browser.goto(appUrl(sandbox, WEB_PORT));
    await browser.waitFor(".mode-switch", 20_000);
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
      await browser.sleep(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  }

  const shows = (text: string) => async () => (await browser.text(".chat")).includes(text);

  async function say(text: string): Promise<void> {
    assert.ok(await browser.type("textarea", text));
    assert.ok(await browser.tap('button[aria-label="send"]'));
  }

  it("opens from the switch, with no project controls", async () => {
    assert.ok(await browser.tapText("Pilot"));
    await until(shows("Pilot starts sessions"), "the empty pilot chat");
    assert.equal(await browser.eval("document.querySelector('.git-chip, .chat-header .menu')"), null);
  });

  it("lists sessions as a card", async () => {
    await say("LIST_SESSIONS");
    await until(shows("Nothing running or waiting"), "the list card");
    assert.ok((await browser.text(".chat")).includes("api rate limits"));
  });

  it("takes the answer to a question from a session it started", async () => {
    await say("PILOT_START pios: folder default: ASK_QUESTIONS 1");
    await until(shows("folder default asks"), "the question");
    assert.ok(await browser.tapText("SQLite"));
    await until(
      () => browser.eval<boolean>(
        `(() => { const send = [...document.querySelectorAll(".question-card .next")].find((n) => n.textContent === "Send" && !n.disabled); send?.click(); return !!send; })()`,
      ),
      "Send",
    );
    await until(shows("folder default finished"), "the answer to come back through pilot");
    await until(shows("folder default asked"), "the settled question to stay");
    assert.ok((await browser.text(".sub-result")).includes("SQLite"), "the session got what was picked");
  });

  it("opens the session over the chat, and comes back to it", async () => {
    assert.ok(await browser.tap(".sub-result .job-head"));
    await until(shows("started this session"), "the session");
    assert.ok(await browser.tap('button[aria-label="back to pilot"]'));
    await until(shows("folder default finished"), "pilot's chat");
  });

  it("brings its list in with a swipe from the left edge", async () => {
    const listed = () => browser.eval<boolean>(`document.querySelector(".sidebar").getBoundingClientRect().left === 0`);
    assert.equal(await listed(), false);
    await browser.eval(`(() => {
      const chat = document.querySelector(".chat");
      const at = (type, x) => {
        const touch = new Touch({ identifier: 1, target: chat, clientX: x, clientY: 400 });
        chat.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === "touchend" ? [] : [touch], changedTouches: [touch] }));
      };
      at("touchstart", 6); at("touchmove", 60); at("touchmove", 140); at("touchend", 140);
    })()`);
    await until(listed, "the list");
    assert.ok((await browser.text(".pilot-list")).includes("Pilot chat"));
    assert.ok(await browser.tap(".pilot-list .session"));
    await until(async () => !(await listed()), "the list to leave for the chat");
  });

  it("tags the session in the list, where pilot's own chat is not", async () => {
    assert.ok(await browser.tapText("Sessions"));
    await until(async () => (await browser.text(".sidebar")).includes("from pilot"), "the tag");
    const names = await browser.eval<string[]>(`[...document.querySelectorAll(".sessions .name")].map((n) => n.firstChild.textContent)`);
    assert.ok(names.includes("folder default") && !names.includes("pilot"), names.join(", "));
  });
});
