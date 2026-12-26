/**
 * PiOS desktop: one window on the web app that pios-server already serves.
 *
 * The window loads the daemon's own origin, so the app and its API share one
 * origin, pairing works from the link's fragment exactly as in a browser, and
 * the UI is always the version the daemon runs. Everything the page needs
 * from the desktop goes through the preload's one small bridge.
 */
import { join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  Notification,
  screen,
  session,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import {
  DEFAULT_PORT,
  defaultMachineUrl,
  isExternalWebLink,
  linkInArgv,
  readDestination,
  sameOrigin,
  type Destination,
} from "./links.ts";
import { LocalServer, NotInstalledError } from "./local-server.ts";
import { machineChoices, parseSettings, remoteOf, visibleBounds, type DesktopSettings } from "./settings.ts";

/** Local pages talk back to the app by navigating here; nothing else may. */
const ACTION_SCHEME = "pios-desktop:";
const PAGES = join(__dirname, "..", "pages");
const settingsPath = () => join(app.getPath("userData"), "settings.json");

let settings: DesktopSettings;
let win: BrowserWindow | null = null;

/** This computer's daemon, which the app starts when nothing answers there. */
const localUrl = defaultMachineUrl(process.env);
let localServer: LocalServer;

function loadSettings(): DesktopSettings {
  let raw: string | null = null;
  try {
    raw = readFileSync(settingsPath(), "utf8");
  } catch {
    // First run: the defaults stand.
  }
  return parseSettings(raw, defaultMachineUrl(process.env));
}

function saveSettings(): void {
  mkdirSync(app.getPath("userData"), { recursive: true });
  writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
}

async function reachable(machineUrl: string): Promise<boolean> {
  try {
    const response = await net.fetch(new URL("/health", machineUrl).toString(), {
      signal: AbortSignal.timeout(3000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function showPage(name: "connect" | "unreachable", query: Record<string, string> = {}): void {
  void win?.loadFile(join(PAGES, `${name}.html`), { query: { url: settings.machineUrl, ...query } });
}

/**
 * Starts this computer's daemon when it is the one to load and nothing
 * answers. False when there is none to start, so the window asks for a link
 * as before.
 */
async function startLocal(): Promise<boolean> {
  if (!sameOrigin(settings.machineUrl, localUrl)) return false;
  try {
    await localServer.ensureRunning();
    return true;
  } catch (error) {
    if (!(error instanceof NotInstalledError)) console.error(error);
    return false;
  }
}

/** Loads the machine, or says why it can't, without ever leaving a blank window. */
async function openMachine(target = settings.machineUrl): Promise<void> {
  if (!(await reachable(settings.machineUrl)) && !(await startLocal())) {
    // Before any machine has loaded, nothing answering here most likely means
    // the daemon runs elsewhere: ask for its link rather than report a fault.
    return settings.connected ? showPage("unreachable") : showPage("connect", { first: "1" });
  }
  if (!win) return;
  // A link that differs from the open page only by its fragment would be a
  // same-document jump, and the app reads a pairing token only on load.
  const current = win.webContents.getURL();
  if (current && sameOrigin(current, target) && new URL(target).hash) await win.loadURL("about:blank");
  await win.loadURL(target).catch(() => showPage("unreachable"));
}

async function goTo(destination: Destination, ask: boolean): Promise<void> {
  if (ask && win) {
    // A link from outside the app may name any machine; switching is the user's call.
    const { response } = await dialog.showMessageBox(win, {
      type: "question",
      buttons: ["Connect", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      message: `${destination.pairing ? "Pair with" : "Connect to"} ${new URL(destination.machineUrl).host}?`,
      detail: "PiOS will load this machine's app in this window.",
    });
    if (response !== 0) return;
  }
  settings.machineUrl = destination.machineUrl;
  settings.remoteUrl = remoteOf(destination.machineUrl) ?? settings.remoteUrl;
  saveSettings();
  await openMachine(destination.load);
}

/** A `pios://` link from the OS: a second launch, or macOS's open-url. */
function openLink(link: string): void {
  const destination = readDestination(link);
  if (!destination || !win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  void goTo(destination, true);
}

function onLocalAction(url: URL): void {
  if (url.hostname === "retry") void openMachine();
  else if (url.hostname === "connect-page") showPage("connect");
  else if (url.hostname === "connect") {
    const destination = readDestination(url.searchParams.get("value") ?? "");
    if (destination) void goTo(destination, false);
    else showPage("connect", { error: "That isn't a machine address or a pairing link. Off this machine, the address needs https." });
  } else if (url.hostname === "back") void openMachine();
}

function createWindow(): void {
  const bounds = visibleBounds(
    settings.bounds,
    screen.getAllDisplays().map((d) => d.workArea),
  );
  win = new BrowserWindow({
    ...(bounds ?? { width: 1200, height: 800 }),
    minWidth: 420,
    minHeight: 400,
    title: "PiOS",
    backgroundColor: "#131313",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  if (settings.maximized) win.maximize();

  const contents = win.webContents;

  contents.on("did-finish-load", () => {
    if (settings.connected || !sameOrigin(contents.getURL(), settings.machineUrl)) return;
    settings.connected = true;
    saveSettings();
  });

  contents.on("will-navigate", (event, target) => {
    const current = contents.getURL();
    if (target.startsWith(ACTION_SCHEME)) {
      event.preventDefault();
      // Only the app's own pages may drive it.
      if (current.startsWith("file:")) onLocalAction(new URL(target));
      return;
    }
    if (target.startsWith("file:") || sameOrigin(target, settings.machineUrl)) return;
    event.preventDefault();
    if (isExternalWebLink(target)) void shell.openExternal(target);
  });

  contents.setWindowOpenHandler(({ url }) => {
    if (isExternalWebLink(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  // The daemon went away mid-session: say so instead of Chromium's error page.
  contents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && !url.startsWith("file:")) showPage("unreachable");
  });

  const remember = () => {
    if (!win) return;
    settings.maximized = win.isMaximized();
    if (!settings.maximized && !win.isMinimized()) settings.bounds = win.getBounds();
    saveSettings();
  };
  win.on("close", remember);
  win.on("closed", () => {
    win = null;
  });

  void openMachine();
}

function setUpPermissions(): void {
  // The page asks for little: clipboard for pasting images, full screen for
  // video. Notifications come from the app, so the web permission is refused.
  const allowed = new Set(["clipboard-read", "clipboard-sanitized-write", "fullscreen"]);
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(allowed.has(permission) && sameOrigin(contents.getURL(), settings.machineUrl));
  });
}

function setUpNotifications(): void {
  ipcMain.on("pios:notify", (event, payload: unknown) => {
    if (!win || event.sender !== win.webContents) return;
    if (!sameOrigin(event.senderFrame?.url ?? "", settings.machineUrl)) return;
    const { title, body, sessionId } = (payload ?? {}) as Record<string, unknown>;
    if (typeof title !== "string" || typeof body !== "string" || typeof sessionId !== "string") return;
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body, silent: false });
    notification.on("click", () => {
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send("pios:open-session", sessionId);
    });
    notification.show();
  });
}

/**
 * Where a new session runs. The page asks for the choices, and picking the
 * other machine loads its app in this window with the new session sheet
 * open, since each machine's app keeps its own pairing.
 */
function setUpRunOn(): void {
  const fromMachinePage = (event: IpcMainInvokeEvent | IpcMainEvent) =>
    !!win && event.sender === win.webContents && sameOrigin(event.senderFrame?.url ?? "", settings.machineUrl);

  ipcMain.handle("pios:machines", async (event) => {
    if (!fromMachinePage(event)) return [];
    const choices = machineChoices(settings, localUrl, process.platform);
    return Promise.all(
      choices.map(async (choice) => ({
        ...choice,
        current: sameOrigin(choice.url, settings.machineUrl),
        // This computer is never off: picking it starts it.
        up: choice.local || (await reachable(choice.url)),
      })),
    );
  });

  ipcMain.on("pios:run-on", (event, url: unknown) => {
    if (!fromMachinePage(event) || typeof url !== "string") return;
    const choice = machineChoices(settings, localUrl, process.platform).find((c) => c.url === url);
    if (!choice || sameOrigin(choice.url, settings.machineUrl)) return;
    settings.machineUrl = choice.url;
    saveSettings();
    void openMachine(`${choice.url}?new=1`);
  });

  // This computer's app pairs itself: the token comes from the CLI on this
  // machine, as `pios-server pair --local` would print it for the user.
  ipcMain.handle("pios:local-pairing", async (event) => {
    if (!fromMachinePage(event) || !sameOrigin(settings.machineUrl, localUrl)) return null;
    try {
      const link = await localServer.pairingLink();
      const destination = readDestination(link);
      if (!destination || !sameOrigin(destination.machineUrl, localUrl)) return null;
      return new URLSearchParams(new URL(link).hash.slice(1)).get("pt");
    } catch (error) {
      console.error(error);
      return null;
    }
  });
}

function buildMenu(): void {
  const mac = process.platform === "darwin";
  const machine: MenuItemConstructorOptions[] = [
    { label: "Connect to a Machine…", click: () => showPage("connect") },
    { label: "Open in Browser", click: () => void shell.openExternal(settings.machineUrl) },
  ];
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" as const }] : []),
    {
      label: "File",
      submenu: [...machine, { type: "separator" }, mac ? { role: "close" } : { role: "quit" }],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // macOS hands links over before the app is ready.
  let pendingLink: string | null = linkInArgv(process.argv);
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (win) openLink(url);
    else pendingLink = url;
  });
  app.on("second-instance", (_event, argv) => {
    const link = linkInArgv(argv);
    if (link) openLink(link);
    else if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.setAsDefaultProtocolClient("pios");
  app.whenReady().then(() => {
    settings = loadSettings();
    localServer = new LocalServer(
      Number(new URL(localUrl).port) || DEFAULT_PORT,
      join(app.getPath("logs"), "pios-server.log"),
      () => reachable(localUrl),
    );
    setUpPermissions();
    setUpNotifications();
    setUpRunOn();
    buildMenu();
    createWindow();
    if (pendingLink) openLink(pendingLink);
    pendingLink = null;
  });

  // One window is the app: closing it quits, on the Mac too, so a notification
  // never promises a window that isn't there.
  app.on("window-all-closed", () => app.quit());
  // Sessions on this computer stop with the app, if the app started their daemon.
  app.on("will-quit", () => localServer?.stop());
}
