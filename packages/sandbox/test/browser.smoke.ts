import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Browser } from "../src/browser.ts";
import { startSandbox, type Sandbox } from "../src/sandbox.ts";
import { appUrl, startWeb, waitForWeb } from "../src/web.ts";

/**
 * The PWA end to end: a real browser, the dev server, the real daemon, the
 * stub pi. Slower than the rest and needs Chrome, so it runs on its own with
 * `pnpm test:browser` rather than in `pnpm test`.
 */

const WEB_PORT = Number(process.env.PIOS_SMOKE_WEB_PORT ?? 5189);
const API_PORT = Number(process.env.PIOS_SMOKE_API_PORT ?? 4329);

describe("the web app against the sandbox", () => {
  let sandbox: Sandbox;
  let web: ChildProcess;
  let browser: Browser;

  before(async () => {
    sandbox = await startSandbox({ scenario: "files", port: API_PORT });
    web = startWeb(sandbox.baseUrl, WEB_PORT, "ignore");
    await waitForWeb(WEB_PORT);
    browser = await Browser.launch();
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

  async function send(text: string): Promise<void> {
    assert.ok(await browser.type("textarea", text));
    assert.ok(await browser.tap('button[aria-label="send"]'));
  }

  async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await browser.sleep(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  }

  const shows = (text: string) => async () => (await browser.text(".chat")).includes(text);

  const tree = () => browser.text(".file-list");
  const sheet = () => browser.text(".save-file");
  const saveButton = ".save-file button.primary";

  async function openFiles(): Promise<void> {
    assert.ok(await browser.tap('button[aria-label="session menu"]'));
    assert.ok(await browser.tap(".menu-popover .list-row"));
    await until(async () => (await tree()).includes("README.md"), "the file tree");
  }

  async function leaveFiles(): Promise<void> {
    assert.ok(await browser.tap('.file-view button[aria-label="back to chat"]'));
    await browser.waitFor(".chat");
  }

  /** The bytes Chrome saved under `name`, once it has finished writing them. */
  async function downloaded(name: string): Promise<string> {
    const path = join(browser.downloadDir, name);
    await until(async () => existsSync(path), `${name} to be downloaded`);
    return readFileSync(path, "utf8");
  }

  function projectFile(name: string): string {
    return join(sandbox.sessions.find((s) => s.id === "sbx-files")!.cwd, name);
  }

  it("sends a prompt and shows the answer", async () => {
    await send("hello from the smoke test");
    await until(shows("echo: hello from the smoke test"), "the echo");
  });

  /** Hands files to a file input the way a picker would. */
  async function pick(selector: string, name: string, body: string): Promise<void> {
    const picked = await browser.eval<boolean>(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      if (!input) return false;
      const transfer = new DataTransfer();
      transfer.items.add(new File([${JSON.stringify(body)}], ${JSON.stringify(name)}, { type: "text/plain" }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    assert.ok(picked, `no ${selector}`);
  }

  it("attaches a file to a prompt as a path in the temp folder", async () => {
    await pick('.composer .attach input', "brief.txt", "from the phone");
    await until(
      async () => (await browser.text(".composer .file-chip")).includes("brief.txt") &&
        !(await browser.text(".composer .file-chip")).includes("uploading"),
      "the upload to finish",
    );
    await send("read this");
    await until(shows("/brief.txt"), "the path in the prompt");
    const sent = (await browser.text(".chat")).match(/\S*pios-upload-\S*\/brief\.txt/)?.[0];
    assert.ok(sent, "the whole path is in the prompt");
    assert.equal(readFileSync(sent, "utf8"), "from the phone");
  });

  it("uploads into the folder the file tree is showing", async () => {
    await openFiles();
    await pick('.file-view .attach input', "README.md", "uploaded");
    await until(
      async () => (await browser.text(".file-list")).includes("README (2).md"),
      "the renamed upload to be listed",
    );
    assert.equal(readFileSync(projectFile("README (2).md"), "utf8"), "uploaded");
    assert.notEqual(readFileSync(projectFile("README.md"), "utf8"), "uploaded");
    await leaveFiles();
  });

  it("puts queued messages back in the composer once, not again on reopening it", async () => {
    const typed = () => browser.eval<string>(`document.querySelector(".composer textarea")?.value ?? ""`);
    await send("SLOW_WORK");
    await browser.waitFor('button[aria-label="stop"]');
    await send("use sqlite instead");
    await browser.waitFor(".queue button.link");
    assert.ok(await browser.tap(".queue button.link"));
    await until(async () => (await typed()) === "use sqlite instead", "the queued text in the composer");

    assert.ok(await browser.type(".composer textarea", ""));
    await openFiles();
    await leaveFiles();
    await browser.waitFor(".composer textarea");
    await browser.sleep(300);
    assert.equal(await typed(), "");
    await until(shows("echo: SLOW_WORK"), "the slow turn to end");
  });

  it("names the session with /name", async () => {
    await send("/name smoke session");
    await until(
      async () => (await browser.text(".chat-header")).includes("smoke session"),
      "the header to carry the new name",
    );
  });

  it("compacts with /compact and marks where", async () => {
    await send("/compact");
    await until(shows("Context compacted"), "the compaction divider");
  });

  it("copies the last answer with /copy", async () => {
    await send("/copy");
    await until(shows("the last answer"), "the copy notice");
  });

  it("shows the session's accounting with /session", async () => {
    await send("/session");
    await until(shows("2,400 total"), "the token count");
    assert.ok(await browser.tap('.dialog button[aria-label="cancel"]'));
    await browser.waitFor("textarea");
  });

  it("exports with /export and reloads with /reload", async () => {
    await send("/export");
    await until(shows("Exported to"), "the export notice");
    await send("/reload");
    await browser.sleep(500);
    assert.ok(!(await browser.text("body")).includes("Rejected"), "the reload was accepted");
  });

  it("lets a single question go unanswered", async () => {
    await send("ASK_QUESTIONS 1");
    await browser.waitFor(".question-card");
    assert.ok(
      await browser.eval<boolean>(`(() => {
        const header = document.querySelector(".question-card > header");
        return header.scrollWidth <= header.clientWidth;
      })()`),
      "the header fits",
    );
    assert.ok(await browser.tap(".question-card > header .decline"));
    await browser.waitGone(".question-card");
    await until(shows('"cancelled":true'), "the agent to hear there is no answer");
  });

  it("opens git full screen and keeps a commit message across leaving it", async () => {
    const openGit = () => browser.tap('.chat-header button[aria-label^="git"]');
    const message = () => browser.eval<string | null>(`document.querySelector(".git-message")?.value ?? null`);

    assert.ok(await openGit());
    await until(async () => (await browser.text(".git-view")).includes("Stashes"), "the git view");
    assert.equal(await browser.eval(`document.querySelector(".chat") === null`), true, "the chat is replaced");

    assert.ok(await browser.type(".git-message", "smoke: keep me"));
    assert.ok(await browser.tapText("History"));
    assert.ok(await browser.tapText("Changes"));
    assert.equal(await message(), "smoke: keep me");

    assert.ok(await browser.tap('.git-view button[aria-label="back to chat"]'));
    await browser.waitFor(".chat");
    assert.ok(await openGit());
    await until(async () => (await message()) === "smoke: keep me", "the message to survive");
    assert.ok(await browser.tap('.git-view button[aria-label="back to chat"]'));
    await browser.waitFor(".chat");
  });

  it("marks a running shell in the list and leaves the screen when it ends", async () => {
    const marked = () => browser.eval<boolean>(`document.querySelector(".sessions .shell-mark") !== null`);
    const openTerminal = async () => {
      assert.ok(await browser.tap('button[aria-label="session menu"]'));
      await until(() => browser.tapText("Terminal"), "the terminal entry");
      await browser.waitFor(".terminal-view");
    };

    await openTerminal();
    await until(marked, "the shell mark");
    // As if typed: the shell ending on its own is what is under test.
    await until(async () => Boolean(sandbox.server.terminals.get("sbx-files")), "the shell");
    sandbox.server.terminals.get("sbx-files")!.write("exit\n");
    await browser.waitFor(".chat");
    await until(async () => !(await marked()), "the mark to clear");

    await openTerminal();
    assert.ok(await browser.tap('.terminal-view button[aria-label="close the shell"]'));
    assert.ok(await browser.tapText("Close shell"));
    await browser.waitFor(".chat");
    await until(async () => !(await marked()), "the mark to clear after a close");
  });

  it("hides dotfiles in the file tree when asked to", async () => {
    await openFiles();
    await until(async () => (await tree()).includes(".github"), "the tree to list .github");

    assert.ok(await browser.tap(".file-view .check input"));
    await until(async () => !(await tree()).includes(".git"), ".git and .github to be hidden");
    assert.ok((await tree()).includes("README.md"), "other entries stay");

    assert.ok(await browser.tap(".file-view .check input"));
    await until(async () => (await tree()).includes(".github"), ".github to come back");
    await leaveFiles();
  });

  it("hides files inside dot-directories from search too", async () => {
    await openFiles();
    assert.ok(await browser.type(".file-view .search input", "ci.yml"));
    await until(async () => (await tree()).includes(".github/workflows/ci.yml"), "the match");

    assert.ok(await browser.tap(".file-view .check input"));
    await until(async () => !(await tree()).includes("ci.yml"), "the match to be hidden");

    assert.ok(await browser.tap(".file-view .check input"));
    await until(async () => (await tree()).includes("ci.yml"), "the match to come back");
    assert.ok(await browser.type(".file-view .search input", ""));
    await leaveFiles();
  });

  it("saves a file from the tree on a long press, without opening it", async () => {
    const readme = readFileSync(projectFile("README.md"), "utf8");
    await openFiles();

    assert.ok(await browser.longPressText("README.md"));
    await until(async () => (await sheet()).includes(`${Buffer.byteLength(readme)} B`), "its size");
    assert.ok(await browser.eval<boolean>(`!!document.querySelector(".file-list")`), "still the tree");

    assert.ok(await browser.tap(saveButton));
    assert.equal(await downloaded("README.md"), readme);
    await browser.waitGone(".save-file");
    await leaveFiles();
  });

  it("saves the open file from the editor header", async () => {
    await openFiles();
    await until(() => browser.tapText("config.yaml"), "the file to open");
    await browser.waitFor(".cm-editor");

    assert.ok(await browser.tap('.file-view button[aria-label="save to device"]'));
    await until(() => browser.eval<boolean>(`!document.querySelector(${JSON.stringify(saveButton)})?.disabled`), "the bytes");
    assert.ok(await browser.tap(saveButton));
    assert.equal(await downloaded("config.yaml"), readFileSync(projectFile("config.yaml"), "utf8"));
    // Back to the tree first: Files reopens on whatever was open last.
    assert.ok(await browser.tap(".file-view .file-title"));
    await until(async () => (await tree()).includes("README.md"), "the tree");
    await leaveFiles();
  });

  it("asks before fetching a large file", async () => {
    const large = projectFile("large.bin");
    writeFileSync(large, Buffer.alloc(30 * 1024 * 1024));
    try {
      await openFiles();
      assert.ok(await browser.longPressText("large.bin"));
      await until(async () => (await sheet()).includes("30 MB, fetched only when you ask"), "the question");
      assert.equal(await browser.text(saveButton), "Fetch");

      assert.ok(await browser.tap(saveButton));
      await until(async () => (await browser.text(saveButton)) === "Save", "the fetch");
      await until(() => browser.eval<boolean>(`!document.querySelector(${JSON.stringify(saveButton)}).disabled`), "the bytes");
      assert.ok(await browser.tapText("Cancel"));
      await browser.waitGone(".save-file");
      await leaveFiles();
    } finally {
      rmSync(large);
    }
  });

  it("keeps a session mode picked before the machine's default arrives", async () => {
    const settings = (init: RequestInit = {}) =>
      fetch(`${sandbox.baseUrl}/settings`, { ...init, headers: { authorization: `Bearer ${sandbox.deviceToken}` } });
    assert.equal((await settings({ method: "PUT", body: JSON.stringify({ defaultMode: "full" }) })).status, 200);
    // Holds the answer back until it is released, as a slow link would.
    await browser.eval(`(() => {
      const real = window.fetch;
      const gate = new Promise((resolve) => { window.releaseSettings = resolve; });
      window.fetch = async (url, init) => {
        if (String(url).endsWith("/settings")) await gate;
        return real(url, init);
      };
      window.restoreFetch = () => { window.fetch = real; };
      return true;
    })()`);
    const picked = () => browser.text('.mode-row [aria-checked="true"]');
    const openPicker = async () => {
      assert.ok(await browser.tap('button[aria-label="back to sessions"]'));
      assert.ok(await browser.tap('button[aria-label="new session"]'));
      await browser.waitFor(".mode-row");
    };

    await openPicker();
    assert.ok(await browser.tapText("Bare"));
    await browser.eval("(window.releaseSettings(), true)");
    await browser.sleep(500);
    assert.equal(await picked(), "Bare");
    assert.ok(await browser.tap('.picker button[aria-label="cancel"]'));
    await browser.waitGone(".mode-row");

    // Without a pick the default does arrive, so the check above means something.
    await openPicker();
    await until(async () => (await picked()) === "Full", "the machine's default");
    assert.ok(await browser.tap('.picker button[aria-label="cancel"]'));
    await browser.waitGone(".mode-row");
    await browser.eval("(window.restoreFetch(), true)");
  });

  it("says a search found nothing instead of loading forever", async () => {
    const search = ".sessions input";
    const list = () => browser.text(".sessions");
    assert.ok(await browser.tap('button[aria-label="back to sessions"]'));
    assert.ok(await browser.type(search, "zzzz"));
    await until(async () => (await list()).includes("No matches."), "the empty search result");
    assert.equal(await browser.eval(`document.querySelectorAll(".sessions .skeleton-text").length`), 0);
    assert.ok(await browser.type(search, ""));
    await browser.waitFor(".sessions .list-row.session");
    assert.ok(await browser.tap(".sessions .list-row.session"));
    await browser.waitFor(".chat");
  });

  it("starts sub-sessions, shows their answers and folds them under their parent", async () => {
    await send("SUBSESSIONS alpha: look at the api | beta: look at the web");
    await until(
      async () => {
        const chat = await browser.text(".chat");
        return chat.includes("echo: look at the api") && chat.includes("echo: look at the web");
      },
      "both answers to come back",
      20_000,
    );
    assert.ok(await browser.tap('button[aria-label="back to sessions"]'));
    await browser.waitFor(".sessions .sub-fold");
    assert.equal(await browser.eval(`document.querySelectorAll(".sessions .sub-list li").length`), 0);
    assert.ok(await browser.tap(".sessions .sub-fold"));
    await until(
      async () => (await browser.eval(`document.querySelectorAll(".sessions .sub-list li").length`)) === 2,
      "the fold to open",
    );
    assert.ok(await browser.tap("li:has(> .sub-fold) > .list-row.session"));
    await browser.waitFor(".chat");
  });

  it("keeps an open editor through a streaming turn", async () => {
    assert.ok(await browser.tap('button[aria-label="session menu"]'));
    assert.ok(await browser.tap(".menu-popover .list-row"));
    await until(() => browser.tapText("README.md"), "the file tree");
    await until(() => browser.tapText("Edit"), "the editor");
    await browser.eval(`(document.querySelector(".cm-editor").dataset.smoke = "1", true)`);

    const live = sandbox.server.registry.get("sbx-files")!;
    await live.prompt("streaming while the editor is open");
    await browser.sleep(1500);

    assert.equal(
      await browser.eval(`document.querySelector(".cm-editor")?.dataset.smoke ?? null`),
      "1",
      "the editor was not rebuilt underneath the reader",
    );
  });
});
