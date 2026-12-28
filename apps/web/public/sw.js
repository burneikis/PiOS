/*
 * App-shell cache.
 *
 * iOS drops a backgrounded PWA and relaunches it cold, so every app switch
 * pays for a full document + bundle fetch through the relay. Serving
 * the shell from the cache turns that into a local read; the network still
 * decides what is current, it just no longer blocks the first paint.
 *
 * Only static assets are cached. Nothing here touches /ws, /pair or any other
 * daemon route: those are authenticated and must never be replayed.
 */
const CACHE = "pios-shell-v1";

/**
 * Stores a document only once the bundles it names are stored too. A cached
 * document whose bundles are gone, after an update deleted them, is a blank
 * launch: the page cannot load the code it asks for.
 */
async function storeShell(response) {
  const assets = await assetsOf(response);
  const cache = await caches.open(CACHE);
  await Promise.all(assets.map(async (asset) => (await cache.match(asset)) ?? cache.add(asset)));
  await cache.put("/", response);
}

async function assetsOf(response) {
  const html = await response.clone().text();
  return [...new Set(html.match(/\/assets\/[\w.-]+/g) ?? [])];
}

/** The cached document, if everything it needs to start is cached with it. */
async function cachedShell() {
  const cached = await caches.match("/");
  if (!cached) return undefined;
  const assets = await assetsOf(cached);
  const present = await Promise.all(assets.map((asset) => caches.match(asset)));
  return present.every(Boolean) ? cached : undefined;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.all([
      fetch("/").then((response) => (response.ok ? storeShell(response) : undefined)),
      caches.open(CACHE).then((cache) => cache.add("/manifest.webmanifest")),
    ])
      // Uncached still works; it only loses the fast relaunch.
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const isShellAsset = (url) =>
  url.pathname.startsWith("/assets/") ||
  url.pathname === "/manifest.webmanifest" ||
  url.pathname === "/icon.svg";

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Navigations: cache first so a relaunch paints immediately, with a
  // background refresh so a new build is picked up on the next launch.
  // Responses are cloned the moment they arrive: once one is handed to the
  // page its body is being read, and a later clone throws.
  // Only the app's own document: the frame an agent's page runs in is not one,
  // and stored as the shell it would be what the next launch opens.
  const framed = request.destination === "iframe" || url.pathname === "/artifact-frame";
  if (request.mode === "navigate" && !framed) {
    let stored = Promise.resolve();
    const fresh = fetch(request).then((response) => {
      if (response.ok) stored = storeShell(response.clone()).catch(() => {});
      return response;
    });
    event.waitUntil(fresh.then(() => stored, () => {}));
    event.respondWith(
      cachedShell()
        .catch(() => undefined)
        .then((cached) => cached ?? fresh.catch(() => Response.error())),
    );
    return;
  }

  // Build assets are content-hashed, so a hit is always the right bytes.
  if (isShellAsset(url)) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ??
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              caches.open(CACHE).then((c) => c.put(request, copy));
            }
            return response;
          }),
      ),
    );
  }
});

/*
 * Settle notifications.
 *
 * The daemon pushes when a session settles. Safari requires a visible
 * notification for every push, so a malformed or empty payload still shows
 * something rather than costing the app its push permission.
 */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = data.title || "PiOS";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "Agent settled.",
      tag: data.tag || "pios",
      // A later settle for the same session replaces the earlier one silently.
      renotify: false,
      data: { url: data.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      // Reusing the open window keeps the socket, the outbox, and the
      // transcript; a second window would resync everything from scratch.
      for (const client of clients) {
        if (new URL(client.url).origin !== target.origin) continue;
        return client.focus().then((focused) => focused.navigate(target.href));
      }
      return self.clients.openWindow(target.href);
    }),
  );
});
