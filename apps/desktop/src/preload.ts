/**
 * All the page gets from the desktop app: a native notification and which
 * session a clicked one named; where a new session can run and a way to
 * move there; and, on this computer's own daemon, a pairing token. No Node,
 * no ipcRenderer, nothing else crosses.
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
  machines(): Promise<unknown> {
    return ipcRenderer.invoke("pios:machines");
  },
  runOn(url: unknown) {
    if (typeof url === "string") ipcRenderer.send("pios:run-on", url);
  },
  localPairingToken(): Promise<unknown> {
    return ipcRenderer.invoke("pios:local-pairing");
  },
});
