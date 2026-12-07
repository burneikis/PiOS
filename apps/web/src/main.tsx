import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { trackViewport } from "./viewport.ts";
import "./styles.css";

trackViewport();

const container = document.getElementById("root");
if (!container) throw new Error("missing #root");

// Dev serves modules unbundled, so a shell cache there would only serve stale
// code; in a build it is what makes an iOS relaunch paint without a round trip.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {
      // Insecure origin or a blocked registration: the app works uncached.
    });
  });
}

const RELOADED_AT = "pios.reloadedForUpdate";

// A lazy view this page was built with is gone: the machine was updated since
// it loaded, and React would unmount the whole app over the failed import.
// The cached shell is that older build too, so it is dropped before the
// reload, or the reload would bring the same page back. Once only, so a chunk
// that is broken rather than replaced cannot loop.
window.addEventListener("vite:preloadError", (event) => {
  if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT) ?? 0) < 30_000) return;
  sessionStorage.setItem(RELOADED_AT, String(Date.now()));
  event.preventDefault();
  const dropped = "caches" in window
    ? caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
    : Promise.resolve();
  void dropped.finally(() => window.location.reload());
});

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
