import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import { WIRE_VERSION } from "@pios/protocol";
import type { PiosServer } from "@pios/server";

const TIMEOUT_MS = 20_000;

/**
 * Sends prompts over the socket, as an app would, each once the one before it
 * has settled or stopped on a question.
 */
export async function sendPrompts(
  server: PiosServer,
  deviceToken: string,
  prompts: { to: string | "pilot"; text: string }[],
): Promise<void> {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  await once(socket, "open");
  const send = (frame: Record<string, unknown>) => {
    const commandId = randomUUID();
    const answered = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${String(frame.type)}`)), TIMEOUT_MS);
      const listen = (data: unknown) => {
        const reply = JSON.parse(String(data)) as { type: string; commandId?: string; message?: string };
        if (reply.type !== "welcome" && reply.commandId !== commandId) return;
        clearTimeout(timer);
        socket.off("message", listen);
        if (reply.type === "error") reject(new Error(reply.message));
        else resolve();
      };
      socket.on("message", listen);
    });
    socket.send(JSON.stringify({ v: WIRE_VERSION, commandId, ...frame }));
    return answered;
  };

  try {
    await send({ type: "hello", deviceToken, clientVersion: "sandbox" });
    for (const { to, text } of prompts) {
      const sessionId = to === "pilot" ? server.pilot!.id : to;
      await send({ type: "prompt", sessionId, messageId: randomUUID(), text, streamingBehavior: "followUp" });
      await settled(server, sessionId);
    }
  } finally {
    socket.close();
  }
}

/** Idle for a moment, not just between a turn and the report that follows it, or waiting on the user. */
async function settled(server: PiosServer, sessionId: string): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  let idleSince: number | null = null;
  while (Date.now() < deadline) {
    const session = server.registry.get(sessionId);
    if (session?.pendingDialogs.length) return;
    if (session?.info.status !== "idle") idleSince = null;
    else if (Date.now() - (idleSince ??= Date.now()) > 700) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${sessionId} did not settle`);
}
