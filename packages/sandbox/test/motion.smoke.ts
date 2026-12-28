import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { Browser } from "../src/browser.ts";
import { startSandbox, type Sandbox } from "../src/sandbox.ts";
import { appUrl, startWeb, waitForWeb } from "../src/web.ts";

/** What is on screen stays put, or slides, as things around it come and go. */

const WEB_PORT = Number(process.env.PIOS_MOTION_WEB_PORT ?? 5193);
const API_PORT = Number(process.env.PIOS_MOTION_API_PORT ?? 4333);

describe("motion and layout shift in the web app", () => {
  let sandbox: Sandbox;
  let web: ChildProcess;
  let browser: Browser;

  before(async () => {
    sandbox = await startSandbox({ scenario: "chat", port: API_PORT });
    web = startWeb(sandbox.baseUrl, WEB_PORT, "ignore");
    await waitForWeb(WEB_PORT);
    browser = await Browser.launch();
    await browser.goto(appUrl(sandbox, WEB_PORT));
    // Not the placeholder rows, which are there before the sessions.
    await browser.waitFor(".sessions .session:not(.static)");
  });

  after(async () => {
    await browser?.close();
    web?.kill();
    await sandbox?.close();
  });

  async function send(text: string): Promise<void> {
    assert.ok(await browser.type("textarea", text));
    assert.ok(await browser.tap('button[aria-label="send"]'));
  }

  async function shown(text: string): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if ((await browser.text(".chat")).includes(text)) return;
      await browser.sleep(100);
    }
    assert.fail(`timed out waiting for ${text}`);
  }

  /** Runs `act` in the page, and reads `measure` after every paint until `ms` later. */
  function frames(act: string, measure: string, ms: number): Promise<number[]> {
    return browser.eval<number[]>(`new Promise((resolve) => {
      const seen = [${measure}];
      const painted = new MessageChannel();
      const end = performance.now() + ${ms};
      painted.port1.onmessage = () => {
        seen.push(${measure});
        if (performance.now() > end) resolve(seen);
        else requestAnimationFrame(() => painted.port2.postMessage(0));
      };
      ${act};
      requestAnimationFrame(() => painted.port2.postMessage(0));
    })`);
  }

  const LAST_TOOL = `[...document.querySelectorAll(".tool")].at(-1)`;

  it("keeps the composer in place while the status line loads", async () => {
    const tops = await frames(
      `[...document.querySelectorAll(".sessions .session")].find((n) => n.textContent.includes("api")).click()`,
      `Math.round(document.querySelector(".composer")?.getBoundingClientRect().top ?? 0)`,
      1500,
    );
    assert.equal(new Set(tops.filter((top) => top > 0)).size, 1, `the composer moved: ${[...new Set(tops)]}`);
  });

  it("folds an answered question away instead of dropping the chat by its height", async () => {
    await send("ASK_QUESTIONS 1");
    await browser.waitFor(".question-card");
    await browser.sleep(400);
    // Whether it is folding, not how far it is: on a busy machine no frame may fall in between.
    const folding = await frames(
      `document.querySelector(".question-card > header .decline").click()`,
      `document.querySelector(".question-card")?.closest(".fold").getAnimations().length ?? -1`,
      800,
    );
    assert.equal(folding[0], 0);
    assert.ok(folding.includes(1), "it was gone at once");
    assert.equal(folding.at(-1), -1);
  });

  it("keeps a card the reader opened open when its turn is over", async () => {
    await send("TOOL_STORM 2");
    // In the second card's own command: the text before it is there first.
    await shown("step 2 line");
    await browser.eval(`(() => { const tools = [...document.querySelectorAll(".tool-head")]; tools.at(-2).click(); return true; })()`);
    await shown("echo: TOOL_STORM 2");
    await browser.sleep(800);
    const open = await browser.eval<string[]>(
      `[...document.querySelectorAll(".tool-head")].slice(-2).map((n) => n.getAttribute("aria-expanded"))`,
    );
    assert.deepEqual(open, ["true", "false"]);
  });

  it("does not animate size under Reduce Motion", async () => {
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    const heights = await frames(`${LAST_TOOL}.querySelector(".tool-head").click()`, `${LAST_TOOL}.offsetHeight`, 400);
    assert.equal(new Set(heights).size, 2, `went through ${[...new Set(heights)]}`);
    await browser.send("Emulation.setEmulatedMedia", { features: [] });
  });
});
