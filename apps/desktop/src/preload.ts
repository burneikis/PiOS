/**
 * The only thing the page gets from the desktop app: a way to show a native
 * notification, and to hear which session a clicked one named. No Node, no
 * ipcRenderer, nothing else crosses.
 */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("piosDesktop", {
  isDesktop: true,
  notify(title: unknown, body: unknown, sessionId: unknown) {
    if (typeof title !== "string" || typeof body !== "string" || typeof sessionId !== "string") return;
    ipcRenderer.send("pios:notify", { title, body, sessionId });
  },
  onOpenSession(callback: (sessionId: string) => void) {
    const listener = (_event: unknown, sessionId: unknown) => {
      if (typeof sessionId === "string" && sessionId) callback(sessionId);
    };
    ipcRenderer.on("pios:open-session", listener);
    return () => {
      ipcRenderer.removeListener("pios:open-session", listener);
    };
  },
});
