import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocket } from "ws";

/**
 * The smallest Chrome DevTools client that can prove a UI change works.
 *
 * Deliberately not a browser-automation framework: an agent needs to look at
 * a phone-sized viewport, read some text back, and tap a thing. Anything more
 * is a dependency that has to be installed before the first screenshot.
 */

const CHROME_CANDIDATES = [
  "chromium",
  "google-chrome-stable",
  "google-chrome",
  "brave",
  "chrome",
];

/** iPhone 14-ish. The app is a phone client; desktop pixels prove nothing. */
export const PHONE_VIEWPORT = { width: 390, height: 844, scale: 2 };

interface Viewport {
  width: number;
  height: number;
  scale?: number;
}

export interface BrowserOptions {
  headless?: boolean;
  viewport?: Viewport;
  /** Report a mouse, as a computer has: headless Chrome may find none. */
  mouse?: boolean;
}

/** Blink's own numbers for `hover: hover` and `pointer: fine`. */
const MOUSE = "primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4";

/** The keys a press can name that are not a character, with their codes. */
const NAMED_KEYS: Record<string, number> = { Escape: 27, Enter: 13, Backspace: 8, Tab: 9, ArrowUp: 38, ArrowDown: 40 };

export class Browser {
  private readonly proc: ChildProcess;
  private readonly socket: WebSocket;
  private readonly profileDir: string;
  private readonly viewport: Viewport;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  /** Where downloads land: inside the throwaway profile, so close() removes them. */
  get downloadDir(): string {
    return join(this.profileDir, "downloads");
  }

  private constructor(proc: ChildProcess, socket: WebSocket, profileDir: string, viewport: Viewport) {
    this.viewport = viewport;
    this.proc = proc;
    this.socket = socket;
    this.profileDir = profileDir;
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (message.id === undefined) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
  }

  static async launch(options: BrowserOptions = {}): Promise<Browser> {
    const binary = chromeBinary();
    const profileDir = mkdtempSync(join(tmpdir(), "pios-chrome-"));
    const viewport = options.viewport ?? PHONE_VIEWPORT;
    const proc = spawn(
      binary,
      [
        // Chrome picks a free one. Two suites on one port would drive one page.
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        ...(options.headless === false ? [] : ["--headless=new"]),
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        ...(options.mouse ? [`--blink-settings=${MOUSE}`] : []),
        `--window-size=${viewport.width},${viewport.height}`,
        // The emulated scale misses a sandboxed frame, which then draws at the wrong size.
        `--force-device-scale-factor=${viewport.scale ?? 2}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );

    return Browser.attach(proc, await waitForTarget(profileDir), profileDir, viewport);
  }

  /** Another tab of this browser, sharing its storage. It goes when the browser closes. */
  async newTab(): Promise<Browser> {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const target = new URL(this.socket.url);
    target.pathname = `/devtools/page/${targetId}`;
    return Browser.attach(this.proc, target.href, this.profileDir, this.viewport);
  }

  private static async attach(proc: ChildProcess, target: string, profileDir: string, viewport: Viewport): Promise<Browser> {
    const socket = new WebSocket(target);
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    const browser = new Browser(proc, socket, profileDir, viewport);
    await browser.send("Page.enable");
    await browser.send("Runtime.enable");
    await browser.send("Page.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: browser.downloadDir,
    });
    // A window without focus fires no focus events, and headless may have none.
    await browser.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await browser.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.scale ?? 2,
      mobile: true,
    });
    return browser;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`CDP timeout: ${method}`));
      }, 30_000);
    });
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    // `Page.loadEventFired` says the document loaded, not that React drew;
    // the callers that care wait on a selector instead.
    await this.sleep(400);
  }

  /** Evaluates in the page and returns the JSON value. */
  async eval<T = unknown>(expression: string): Promise<T> {
    const result = await this.send("Runtime.evaluate", {
      expression: `(async () => { return (${expression}); })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? "eval failed");
    }
    return result.result?.value as T;
  }

  /** Resolves once a selector matches, so screenshots are not of a blank app. */
  async waitFor(selector: string, timeoutMs = 10_000): Promise<void> {
    if (!(await this.reaches(selector, true, timeoutMs))) throw new Error(`timed out waiting for ${selector}`);
  }

  async waitGone(selector: string, timeoutMs = 10_000): Promise<void> {
    if (!(await this.reaches(selector, false, timeoutMs))) throw new Error(`timed out waiting for ${selector} to go`);
  }

  private async reaches(selector: string, present: boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.eval<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);
      if (found === present) return true;
      await this.sleep(100);
    }
    return false;
  }

  /** Taps the innermost clickable element whose text or label contains `text`. */
  async tapText(text: string): Promise<boolean> {
    return this.eval<boolean>(`(() => {
      const hit = ${clickableByText(text)};
      if (!hit) return false;
      hit.click();
      return true;
    })()`);
  }

  /**
   * Holds a real mouse button down on what `tapText` would tap, long enough
   * for a long press to fire, then lets go.
   *
   * Real input rather than synthetic events, so the click the browser sends
   * on release is part of what is tested.
   */
  async longPressText(text: string, holdMs = 700): Promise<boolean> {
    const at = await this.eval<{ x: number; y: number } | null>(`(() => {
      const hit = ${clickableByText(text)};
      if (!hit) return null;
      hit.scrollIntoView({ block: "center" });
      const box = hit.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
    if (!at) return false;
    const mouse = { ...at, button: "left", clickCount: 1 };
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
    await this.sleep(holdMs);
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse });
    return true;
  }

  async tap(selector: string): Promise<boolean> {
    return this.eval<boolean>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
    );
  }

  /** Types into an input the way React listens for it. */
  async type(selector: string, value: string): Promise<boolean> {
    return this.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
  }

  /** One key on a real keyboard: a character, or a name like `Escape`. */
  async press(key: string, modifiers: { ctrl?: boolean } = {}): Promise<void> {
    const named = NAMED_KEYS[key];
    const text = modifiers.ctrl ? undefined : key === "Enter" ? "\r" : named ? undefined : key;
    const event = {
      key,
      windowsVirtualKeyCode: named ?? key.toUpperCase().charCodeAt(0),
      modifiers: modifiers.ctrl ? 2 : 0,
    };
    await this.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event, text });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  }

  /** Each character of `keys`, pressed in turn. */
  async pressAll(keys: string): Promise<void> {
    for (const key of keys) await this.press(key);
  }

  async text(selector = "body"): Promise<string> {
    return this.eval<string>(
      `(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '')`,
    );
  }

  async screenshot(path: string): Promise<string> {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(data, "base64"));
    return path;
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async close(): Promise<void> {
    this.socket.close();
    this.proc.kill();
    // Chrome keeps writing its profile for a moment after the signal, so a
    // plain remove loses a race and throws ENOTEMPTY over a passing run.
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) resolve();
      else this.proc.once("exit", () => resolve());
      setTimeout(resolve, 2_000);
    });
    rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function chromeBinary(): string {
  const explicit = process.env.PIOS_CHROME;
  if (explicit) return explicit;
  for (const candidate of CHROME_CANDIDATES) {
    for (const dir of (process.env.PATH ?? "").split(":")) {
      if (dir && existsSync(join(dir, candidate))) return join(dir, candidate);
    }
  }
  throw new Error(
    `no Chrome found. Install chromium or set PIOS_CHROME to a binary.`,
  );
}

async function waitForTarget(profileDir: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const [port] = readFileSync(join(profileDir, "DevToolsActivePort"), "utf8").split("\n");
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = (await response.json()) as { type: string; webSocketDebuggerUrl?: string }[];
      const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // Chrome has not opened the port yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("Chrome did not expose a debugging target");
}

/**
 * Page-side expression for the innermost clickable element whose text or
 * label contains `text`.
 *
 * Innermost matters: a row's `li` wrapper also contains the text, and
 * clicking it dispatches an event no handler is listening for. Labels count
 * too, or an icon-only control could not be reached at all.
 */
function clickableByText(text: string): string {
  return `(() => {
    const needle = ${JSON.stringify(text)};
    const nodes = [...document.querySelectorAll('button, a, [role="button"], .list-row')];
    const byText = nodes.filter((n) => (n.textContent || '').includes(needle));
    // Labels are the fallback, never a rival: a row's own delete button is
    // labelled after the row, and tapping it is not what was asked for.
    const matches = byText.length
      ? byText
      : nodes.filter((n) => (n.getAttribute('aria-label') || '').includes(needle));
    return matches.findLast((n) => !matches.some((o) => o !== n && n.contains(o))) ?? null;
  })()`;
}
