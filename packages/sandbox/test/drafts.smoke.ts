import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { Browser } from "../src/browser.ts";
import { startSandbox, type Sandbox } from "../src/sandbox.ts";
import { appUrl, startWeb, waitForWeb } from "../src/web.ts";

/** What is in the composer: unsent text stays with its chat, and sent text stays gone. */

const WEB_PORT = Number(process.env.PIOS_DRAFTS_SMOKE_WEB_PORT ?? 5194);
const API_PORT = Number(process.env.PIOS_DRAFTS_SMOKE_API_PORT ?? 4334);
const FIELD = ".composer textarea";
const COMPUTER = { width: 1200, height: 800, scale: 1 };

describe("the composer's text", () => {
  let sandbox: Sandbox;
  let web: ChildProcess;
  let browser: Browser;

  before(async () => {
    sandbox = await startSandbox({ scenario: "many-sessions", port: API_PORT });
    web = startWeb(sandbox.baseUrl, WEB_PORT, "ignore");
    await waitForWeb(WEB_PORT);
  });

  // A browser of its own for each, so no test starts with another's text.
  beforeEach(async () => {
    browser = await Browser.launch({ viewport: COMPUTER });
    await browser.goto(appUrl(sandbox, WEB_PORT));
  });

  afterEach(() => browser?.close());

  after(async () => {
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

  const typed = (tab = browser) => tab.eval<string | null>(`document.querySelector("${FIELD}")?.value ?? null`);
  const holds = (text: string, tab = browser) =>
    until(async () => (await typed(tab)) === text, `the composer to hold ${JSON.stringify(text)}`);
  /** Long enough for anything still on its way to have arrived. */
  const stays = async (text: string, tab = browser) => {
    await holds(text, tab);
    await tab.sleep(700);
    assert.equal(await typed(tab), text);
  };

  async function open(name: string, tab = browser): Promise<void> {
    await until(
      () => tab.eval<boolean>(`(() => {
        const row = [...document.querySelectorAll(".sidebar .session")].find((n) => n.innerText.trim().split("\\n")[0] === "${name}");
        row?.click();
        return !!row;
      })()`),
      `${name} in the list`,
    );
    await until(async () => (await tab.text(".chat-header .title")) === name, `${name} to open`);
    await tab.waitFor(FIELD);
    await tab.waitFor(".bubble");
  }

  const type = async (text: string, tab = browser) => assert.ok(await tab.type(FIELD, text));
  const answered = (text: string) => until(async () => (await browser.text(".chat")).includes(`echo: ${text}`), `an answer to ${text}`);
  async function send(): Promise<void> {
    const text = (await typed())!;
    assert.ok(await browser.tap('button[aria-label="send"]'));
    await answered(text);
  }

  async function throughFiles(): Promise<void> {
    assert.ok(await browser.tap('button[aria-label="Files"]'));
    await browser.waitFor(".file-view");
    assert.ok(await browser.tap('.file-view button[aria-label="back to chat"]'));
    await browser.waitFor(FIELD);
  }

  async function reload(): Promise<void> {
    await browser.eval("(window.old = true)");
    await browser.send("Page.reload");
    await until(() => browser.eval<boolean>("!window.old").catch(() => false), "the reload");
    await browser.waitFor(FIELD, 20_000);
  }

  /** A long press on what was said, which opens a branch from just before it. */
  async function rewind(text: string): Promise<void> {
    const at = await browser.eval<{ x: number; y: number }>(`(() => {
      const box = [...document.querySelectorAll(".bubble.user.pressable")]
        .find((b) => b.textContent.includes(${JSON.stringify(text)})).getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
    const mouse = { ...at, button: "left", clickCount: 1 };
    await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
    await browser.sleep(700);
    await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse });
    await holds(text);
  }

  it("keeps unsent text through other views, other chats and a reload", async () => {
    await open("web");
    await type("for web");
    await open("api");
    await stays("");
    await type("for api");
    await throughFiles();
    await stays("for api");
    await open("web");
    await stays("for web");
    await reload();
    await stays("for web");
    await open("api");
    await stays("for api");
  });

  it("doesn't bring back a rewound message once it is sent", async () => {
    await open("web");
    await rewind("work on web");
    await throughFiles();
    await stays("work on web");
    await send();
    await stays("");
    await throughFiles();
    await stays("");
  });

  it("doesn't put a rewound message in the next chat opened", async () => {
    await open("api");
    await type("for api");
    await open("spike");
    await rewind("work on spike");
    await open("api");
    await stays("for api");
  });

  it("keeps what was edited in a rewound message", async () => {
    await open("infra");
    await rewind("work on infra");
    await type("work on infra, carefully");
    await throughFiles();
    await stays("work on infra, carefully");
    await reload();
    await stays("work on infra, carefully");
  });

  it("puts an extension's text in once, and again when it asks again", async () => {
    await open("docs");
    await type("FILL_COMPOSER try the cache");
    await browser.tap('button[aria-label="send"]');
    await stays("try the cache");
    await type("try the new cache");
    await throughFiles();
    await stays("try the new cache");
    await reload();
    await stays("try the new cache");
    await send();
    await stays("");
    await throughFiles();
    await stays("");
    await reload();
    await stays("");
    await open("api");
    await open("docs");
    await stays("");

    // In front of the composer, so it is built again once answered.
    await type("ASK_DIALOG");
    await browser.tap('button[aria-label="send"]');
    await browser.waitGone(FIELD);
    await until(() => browser.tap(".dock button.primary"), "a way to answer");
    await browser.waitFor(FIELD);
    await stays("");

    await type("FILL_COMPOSER try the cache");
    await browser.tap('button[aria-label="send"]');
    await stays("try the cache");
  });

  it("knows a message was sent when the browser died before saving that its draft went", async () => {
    await open("release");
    await type("a message to send");
    // What is on disk when the browser is killed is what it held a while ago.
    await browser.eval(`(sessionStorage.setItem("then", JSON.stringify({ ...localStorage })), true)`);
    const killed = async () => {
      await browser.eval(`(localStorage.clear(), Object.assign(localStorage, JSON.parse(sessionStorage.getItem("then"))), true)`);
      await reload();
    };
    await type("something else to send");
    await killed();
    await stays("a message to send");
    await send();
    await stays("");
    await killed();
    await stays("");
    await type("a message");
    await reload();
    await stays("a message");
  });

  it("clears the draft in another tab too, and shows it what is typed", async () => {
    await open("hotfix");
    const other = await browser.newTab();
    await other.goto(`http://localhost:${WEB_PORT}/`);
    await open("hotfix", other);
    await type("typed in one tab");
    await holds("typed in one tab", other);
    await send();
    await stays("", other);
    await type("n", other);
    await stays("n");
    await reload();
    await stays("n");
  });
});
