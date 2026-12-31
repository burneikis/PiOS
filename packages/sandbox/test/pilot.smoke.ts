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

  const tab = (name: string) =>
    browser.eval<boolean>(`(() => { const tab = [...document.querySelectorAll(".pilot-tabs button")].find((b) => b.textContent.includes("${name}")); tab?.click(); return !!tab?.offsetParent; })()`);

  const barShows = () => browser.eval<boolean>(`!!document.querySelector(".pilot-tabs").offsetParent`);

  it("keeps todos, and starts a session on one", async () => {
    assert.ok(await tab("Todos"));
    for (const text of ["pick a date", "tidy merged branches"]) {
      assert.ok(await browser.type('input[aria-label="new todo"]', text));
      await browser.eval(`document.querySelector(".todo-row input").form.requestSubmit()`);
      await until(shows(text), "the todo");
    }
    assert.ok(await browser.tap('[role="checkbox"][aria-label^="todo 1,"]'));
    assert.ok(await tab("Chat"));
    await say("PILOT_START - #2: tidy up: ASK_QUESTIONS 1");
    await until(shows("tidy up asks"), "its question");
    await say("PILOT_TODOS");
    await until(async () => (await browser.text(".todo-card")).includes("asks a question · tidy up"), "the todo's card");
    assert.equal(await browser.eval(`document.querySelector('.todo-card [aria-label^="todo 1,"]').getAttribute("aria-checked")`), "true");
  });

  it("shows what waits and what finished under Tasks, and jumps into it and back", async () => {
    assert.equal(await browser.text(".tab-count"), "1");
    assert.ok(await tab("Tasks"));
    await until(shows("scratch folder · todo 2 · asks: Which store"), "the task that waits");
    assert.ok((await browser.text('section[aria-label="Finished this week"]')).includes("folder default"));
    assert.ok(await browser.tap(".pilot-pane .sub-row"));
    await until(shows("started this session"), "the session");
    assert.equal(await browser.eval(`document.querySelector(".pilot-tabs").offsetParent`), null, "a session has the whole screen");
    assert.ok(await browser.tap('button[aria-label="back to pilot"]'));
    await until(shows("Finished this week"), "the tasks again");
    assert.ok(await tab("Chat"));
    await until(shows("folder default finished"), "pilot's chat");
  });

  it("makes a project, whose chat starts its own tasks", async () => {
    assert.ok(await tab("Projects"));
    assert.ok(await browser.tapText("New project"));
    await browser.waitFor(".new-project", 5_000);
    assert.ok(await browser.type('input[aria-label="project name"]', "Garden"));
    await browser.eval(`document.querySelector(".new-project").requestSubmit()`);
    await until(shows("This chat runs Garden"), "its chat, once the machine has it");
    await say("PILOT_START -: beds: dig the beds");
    await until(shows("beds finished"), "its task to report to it");
    await browser.eval("document.activeElement.blur()");
    await until(barShows, "the tabs under a project's chat");
    assert.ok(
      await browser.eval(`document.querySelector(".composer").getBoundingClientRect().bottom <= document.querySelector(".pilot-tabs").getBoundingClientRect().top`),
      "the composer sits above the tabs",
    );
    await browser.eval(`document.querySelector("textarea").focus()`);
    await until(async () => !(await barShows()), "the tabs to make room for typing");
    await browser.eval("document.activeElement.blur()");
    await until(barShows, "the tabs again");
    assert.ok(await tab("Projects"));
    await until(shows("New project"), "the projects, from their own tab");
    await until(() => browser.eval<boolean>("history.state === null"), "nothing left for system back to undo");
    assert.ok(await browser.tapText("Garden"));
    await until(shows("beds finished"), "its chat again");
    assert.ok(await browser.tap(".sub-result .job-head"));
    await until(shows("echo: dig the beds"), "the task's session");
    assert.equal(await barShows(), false, "a task's session has the whole screen");
    assert.ok(await browser.tap('button[aria-label="back to pilot"]'));
    await until(shows("beds finished"), "the project's chat again, not the tab under it");
    assert.ok(await browser.tap('button[aria-label="back to pilot"]'));
    await until(shows("garden"), "the projects");
    assert.ok(await tab("Tasks"));
    await until(shows("Garden · echo: dig the beds"), "the task, by its project");
  });

  const running = (label: string) => `.chat-header button[aria-label="${label} running"]`;

  it("lists what runs in a project's chat, and opens it", async () => {
    assert.ok(await tab("Projects"));
    assert.ok(await browser.tapText("Garden"));
    await until(shows("beds finished"), "its chat");
    assert.equal(await browser.eval(`document.querySelector(".chat-header .jobs-chip")`), null, "nothing runs yet");
    await say("PILOT_START -: greenhouse: SUBSESSIONS glazing: TOOL_STORM 200");
    await until(shows("greenhouse finished"), "the task to hand on its work");
    await say("PILOT_START -: compost: ASK_QUESTIONS 1");
    await browser.waitFor(running("2 sessions"), 10_000);
    await browser.eval("document.activeElement.blur()");
    await until(barShows, "the header again");
    assert.ok(await browser.tap(running("2 sessions")));
    await until(async () => /compost\s+asks: Which store/.test(await browser.text(".jobs-popover")), "the question");
    assert.match(await browser.text(".jobs-popover"), /glazing\s+greenhouse · 0:\d\d · /);
    assert.ok(
      await browser.eval(`(() => { const r = document.querySelector(".jobs-popover").getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })()`),
      "the list is whole on a phone",
    );
    assert.ok(await browser.eval(`(() => { const row = [...document.querySelectorAll(".jobs-popover button.jobs-row-text")].find((r) => r.textContent.includes("glazing")); row?.click(); return !!row; })()`));
    await until(shows("TOOL_STORM 200"), "the session");
    assert.ok(await browser.tap('button[aria-label="back to pilot"]'));
    await browser.waitFor(running("2 sessions"), 5_000);
  });

  it("stops one from that list, which goes once it has wound down", async () => {
    await browser.eval("document.activeElement.blur()");
    await until(barShows, "the header");
    assert.ok(await browser.tap(running("2 sessions")));
    assert.ok(await browser.tap('.jobs-popover button[aria-label="Stop glazing"]'));
    await browser.waitFor(running("1 session"), 10_000);
    assert.ok(!(await browser.text(".jobs-popover")).includes("glazing"));
    assert.ok(await browser.tap('.jobs-popover button[aria-label="Stop compost"]'));
    await browser.waitGone(running("1 session"), 10_000);
    await until(shows("compost finished"), "its chat to have been told of it");
  });

  it("lists the background jobs of a project's sessions in its chat, and stops one", async () => {
    await say("PILOT_START -: watering: BACKGROUND sleep 611");
    await browser.waitFor(running("1 background job"), 10_000);
    await browser.eval("document.activeElement.blur()");
    await until(barShows, "the header again");
    assert.ok(await browser.tap(running("1 background job")));
    assert.match(await browser.text(".jobs-popover"), /sleep 611\s+watering · running 0:\d\d/);
    assert.ok(await browser.tap(".jobs-popover .jobs-row button.small"));
    await browser.waitGone(running("1 background job"), 5_000);
  });

  it("keeps a project's todos apart, and passes messages on from pilot", async () => {
    assert.ok(await tab("Todos"));
    const garden = 'section[aria-label="Garden todos"]';
    assert.ok(await browser.type(`${garden} input`, "water it"));
    await browser.eval(`document.querySelector('${garden} .todo-row input').form.requestSubmit()`);
    await until(async () => (await browser.text(garden)).includes("water it"), "its todo");
    assert.ok(!(await browser.text('section[aria-label="Main chat todos"]')).includes("water it"));
    assert.ok(await tab("Chat"));
    await say("PILOT_TELL Garden: water the roses");
    await until(shows("Passed on to its chat"), "the card");
    assert.ok(await browser.eval(`(() => { const row = [...document.querySelectorAll(".sub-row")].find((r) => r.textContent.includes("Passed on")); row?.click(); return !!row; })()`));
    await until(async () => (await browser.text(".from-parent")).includes("water the roses"), "the message, from pilot");
  });

  it("puts a project away, and back", async () => {
    assert.ok(await browser.tap('button[aria-label="session menu"]'));
    assert.ok(await browser.tapText("Archive"));
    await until(async () => (await browser.text('section[aria-label="Archived"]')).includes("Garden"), "it to be put away");
    assert.ok(await browser.tapText("Restore"));
    await until(async () => (await browser.text('section[aria-label="Projects"]')).includes("Garden"), "it to come back");
    assert.ok(await tab("Chat"));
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

  it("goes to Sessions on /sessions, and leaves the session open there open", async () => {
    const opened = () => browser.eval<string | null>(
      `(() => { const key = Object.keys(localStorage).find((k) => k.startsWith("pios.active-session.")); return key ? localStorage.getItem(key) : null; })()`,
    );
    const inSessions = () => browser.eval<boolean>(`!document.querySelector(".workspace.piloting") && document.querySelector(".sidebar").getBoundingClientRect().left === 0`);
    assert.ok(await browser.tapText("Sessions"));
    await until(inSessions, "the list");
    assert.ok(await browser.tap(".sessions .session"));
    await until(async () => (await opened()) !== null, "a session open in Sessions");
    const before = await opened();
    assert.ok(await browser.tap('button[aria-label="back to sessions"]'));
    await until(inSessions, "the list over it");
    assert.ok(await browser.tapText("Pilot"));
    await until(shows("folder default finished"), "pilot's chat");

    assert.ok(await browser.type("textarea", "/sessions"));
    assert.ok(await browser.tap('button[aria-label="send"]'));
    await until(inSessions, "Sessions");
    assert.equal(await opened(), before);
    assert.ok(await browser.eval(`!!document.querySelector(".workspace.chatting .chat")`), "still under the list");
    assert.ok(await browser.tapText("Pilot"));
    await until(shows("folder default finished"), "pilot's chat again");
  });

  it("tags the session in the list, where pilot's own chat is not", async () => {
    assert.ok(await browser.tapText("Sessions"));
    await until(async () => (await browser.text(".sidebar")).includes("from pilot"), "the tag");
    const names = await browser.eval<string[]>(`[...document.querySelectorAll(".sessions .name")].map((n) => n.firstChild.textContent)`);
    assert.ok(names.includes("folder default") && !names.includes("pilot"), names.join(", "));
  });
});
