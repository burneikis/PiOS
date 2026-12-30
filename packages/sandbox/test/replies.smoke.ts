import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { Browser } from "../src/browser.ts";
import { startSandbox, type Sandbox } from "../src/sandbox.ts";
import { appUrl, startWeb, waitForWeb } from "../src/web.ts";

/** Pilot's chat as a conversation: what was said and no more, and replies to one message of it. */

const WEB_PORT = Number(process.env.PIOS_REPLIES_SMOKE_WEB_PORT ?? 5191);
const API_PORT = Number(process.env.PIOS_REPLIES_SMOKE_API_PORT ?? 4331);
const OLD = '[data-entry="sbx-pilot-1-4"]';

describe("replies in the web app", () => {
  let sandbox: Sandbox;
  let web: ChildProcess;
  let browser: Browser;

  before(async () => {
    sandbox = await startSandbox({ scenario: "pilot-chat", port: API_PORT });
    web = startWeb(sandbox.baseUrl, WEB_PORT, "ignore");
    await waitForWeb(WEB_PORT);
    browser = await Browser.launch();
    await browser.goto(appUrl(sandbox, WEB_PORT));
    await browser.waitFor(".mode-switch", 20_000);
    await browser.tapText("Pilot");
    await browser.waitFor(".message-row", 10_000);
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
  const lastSaid = () => browser.eval<string>(`[...document.querySelectorAll(".bubble.user")].at(-1).textContent`);

  /** A finger dragged across the last answer, `by` pixels to the right. */
  const swipe = (by: number) =>
    browser.eval(`(() => {
      const bubble = [...document.querySelectorAll(".bubble.agent")].at(-1);
      const { left, top } = bubble.getBoundingClientRect();
      const at = (type, dx) => {
        const touch = new Touch({ identifier: 1, target: bubble, clientX: left + 40 + dx, clientY: top + 10 });
        bubble.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === "touchend" ? [] : [touch], changedTouches: [touch] }));
      };
      at("touchstart", 0); at("touchmove", 14); at("touchmove", ${by}); at("touchend", ${by});
    })()`);

  it("shows what was said in bubbles, without the thinking and look-ups", async () => {
    assert.equal(await has(".thinking, .tool"), false);
    const said = await browser.eval<string[]>(`[...document.querySelectorAll(".bubble.agent")].slice(-2).map((n) => n.textContent)`);
    assert.deepEqual(said, ["Nothing is waiting on you. The branches are quiet too.", "Yes. I'd give paid keys 600 a minute and leave the rest as they are."]);
  });

  it("replies with a swipe, which a short one doesn't", async () => {
    await swipe(40);
    assert.equal(await has(".reply-bar"), false);
    await swipe(90);
    await until(() => has(".reply-bar"), "the reply bar");
    assert.equal(await browser.eval("document.activeElement.tagName"), "TEXTAREA");
    const over = await browser.eval<boolean>(
      `document.querySelector(".reply-bar").getBoundingClientRect().bottom <= document.querySelector("textarea").getBoundingClientRect().top`,
    );
    assert.ok(over, "over the field, not beside it");
    await browser.tap('button[aria-label="cancel reply"]');
    await until(async () => !(await has(".reply-bar")), "the bar to go");
  });

  it("keeps the reply through a reload, and sends it with the message", async () => {
    await swipe(90);
    await until(() => has(".reply-bar"), "the reply bar");
    await browser.eval("location.reload()").catch(() => {});
    await browser.waitFor(".reply-bar", 20_000);
    assert.ok(await browser.type("textarea", "And for our own apps?"));
    assert.ok(await browser.tap('button[aria-label="send"]'));
    await until(async () => (await browser.text(".chat")).includes("echo: And for our own apps?"), "the answer");
    assert.equal(await lastSaid(), "pilotYes. I'd give paid keys 600 a minute and leave the rest as they are.And for our own apps?");
    assert.equal(await has(".reply-bar"), false);
    const page = await sandbox.server.registry.get(sandbox.server.pilot!.id)!.getEntries();
    const sent = page.entries.findLast((e) => e.message?.role === "user")!.message as { content: unknown };
    assert.match(JSON.stringify(sent.content), /replying to #250 in this chat, which you wrote[^]*chat_history with around=250/);
  });

  it("lets a drag scroll up as the chat opens, though the drawer over it was handed the touch", async () => {
    const left = await browser.eval<number>(`(async () => {
      const pane = document.querySelector(".transcript");
      const frame = () => new Promise(requestAnimationFrame);
      pane.scrollTop = pane.scrollHeight;
      await new Promise((done) => setTimeout(done, 1300));
      const drawer = document.querySelector(".sidebar");
      const at = (type) => {
        const touch = new Touch({ identifier: 1, target: drawer, clientX: 200, clientY: 300 });
        drawer.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === "touchend" ? [] : [touch], changedTouches: [touch] }));
      };
      at("touchstart");
      for (let i = 0; i < 6; i++) { pane.scrollTop -= 40; await frame(); await frame(); }
      at("touchend");
      await new Promise((done) => setTimeout(done, 400));
      return pane.scrollHeight - pane.clientHeight - pane.scrollTop;
    })()`);
    assert.ok(Math.abs(left - 240) <= 2, `scrolled up by 240, and left at ${left}`);
    await browser.tap(".scroll-bottom");
    await browser.sleep(800);
  });

  it("goes back from a quote to the message, however far up it is", async () => {
    assert.equal(await has(OLD), false, "not loaded yet");
    await browser.eval(`[...document.querySelectorAll(".bubble .reply-quote")].find((q) => q.textContent.includes("60 requests")).click()`);
    await until(() => has(`${OLD}.found`), "the message it answers");
    const { top, height } = await browser.eval<{ top: number; height: number }>(
      `(() => { const { top } = document.querySelector('${OLD}').getBoundingClientRect(); return { top, height: innerHeight }; })()`,
    );
    assert.ok(top > 0 && top < height, `on screen, not at ${top}`);
  });

  it("shows it is at work while it only thinks", async () => {
    assert.ok(await browser.type("textarea", "LONG_THINKING 3 1"));
    assert.ok(await browser.tap('button[aria-label="send"]'));
    await until(() => has(".typing"), "the dots");
    assert.equal(await has(".thinking"), false);
    await until(async () => !(await has(".typing")), "the answer in their place", 20_000);
    assert.equal(await has(".thinking"), false);
  });

  it("leaves a reply on Escape, which with vim keys is vim's until normal mode is idle", async () => {
    const computer = await Browser.launch({ viewport: { width: 1200, height: 800, scale: 1 }, mouse: true });
    const shows = (selector: string) => computer.eval<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);
    const open = async (field: string) => {
      await computer.waitFor(".mode-switch", 20_000);
      await computer.tapText("Pilot");
      await computer.waitFor(field, 20_000);
      await computer.waitFor(".message-row", 10_000);
    };
    const reply = async (field: string) => {
      await computer.eval(`[...document.querySelectorAll(".reply-button")].at(-1).click()`);
      await until(() => shows(".reply-bar"), "the reply bar");
      assert.ok(await computer.eval(`document.activeElement.matches(${JSON.stringify(field)})`), "ready to type");
    };
    const modeIs = (wanted: string | null) =>
      until(async () => (await computer.eval(`document.querySelector(".vim-mode")?.textContent ?? null`)) === wanted, `mode ${wanted}`);
    try {
      await computer.goto(appUrl(sandbox, WEB_PORT));
      await open(".composer textarea");
      assert.match(await computer.eval<string>(`document.querySelector(".composer textarea").placeholder`), /^Message pilot$/i);
      await reply(".composer textarea");
      await computer.press("Escape");
      await until(async () => !(await shows(".reply-bar")), "the bar to go");

      await computer.eval(`(localStorage.setItem("pios.settings.v1",
        JSON.stringify({ ...JSON.parse(localStorage.getItem("pios.settings.v1") ?? "{}"), vimKeys: true })), location.reload())`).catch(() => {});
      const field = ".composer .cm-content";
      await open(field);
      assert.match(await computer.eval<string>(`document.querySelector(".cm-placeholder").textContent`), /^Message pilot$/i);
      await reply(field);
      await computer.pressAll("one two");
      await computer.press("Escape");
      await modeIs("normal");
      assert.ok(await shows(".reply-bar"), "kept by the Escape that ends inserting");
      await computer.press("v");
      await modeIs("visual");
      await computer.press("Escape");
      await modeIs("normal");
      await computer.press("d");
      await computer.press("Escape");
      assert.ok(await shows(".reply-bar"), "kept by one that ends a selection or a command");
      await computer.press("Escape");
      await until(async () => !(await shows(".reply-bar")), "the bar to go");
      assert.equal(await computer.eval(`document.querySelector(".cm-line").textContent`), "one two");
    } finally {
      await computer.close();
    }
  });
});
