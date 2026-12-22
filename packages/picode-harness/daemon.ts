import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ClientFrame, ServerFrame } from "@pios/protocol";

/** `WIRE_VERSION` of @pios/protocol, which is too heavy to load in every session. */
const WIRE_VERSION = 2;

type Reply<T extends ServerFrame["type"]> = Extract<ServerFrame, { type: T }>;

/** Asks picode's daemon one thing over its local socket. */
export function askDaemon<T extends ServerFrame["type"]>(
  request: { type: ClientFrame["type"] } & Record<string, unknown>,
  replyType: T,
  signal?: AbortSignal,
): Promise<Reply<T>> {
  const commandId = randomUUID();
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath());
    const finish = (settle: () => void) => {
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      settle();
    };
    const onAbort = () => finish(() => reject(new Error("aborted")));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    let unread = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      const lines = (unread + chunk).split("\n");
      unread = lines.pop()!;
      for (const line of lines) {
        const frame = JSON.parse(line) as ServerFrame;
        if (frame.type === "error") return finish(() => reject(new Error(frame.message)));
        if (frame.type === replyType && frame.commandId === commandId) {
          return finish(() => resolve(frame as Reply<T>));
        }
      }
    });
    socket.on("error", (error) => finish(() => reject(new Error(`picode's daemon is unreachable: ${error.message}`))));
    socket.on("close", () => finish(() => reject(new Error("picode's daemon hung up"))));
    const send = (frame: object) => socket.write(`${JSON.stringify({ v: WIRE_VERSION, ...frame })}\n`);
    send({ type: "hello", commandId: randomUUID(), deviceToken: "", clientVersion: "harness" });
    send({ ...request, commandId });
  });
}

function socketPath(): string {
  const home = process.env.PICODE_HOME ?? join(homedir(), ".picode");
  return process.env.PICODE_SOCKET ?? join(home, "run", "picode.sock");
}
