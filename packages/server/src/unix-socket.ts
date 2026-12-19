import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { JsonlFramer } from "@pios/protocol/jsonl";
import type { FrameSocket } from "./connection.ts";

/** Frames over a byte stream, one JSON object per LF-terminated line. */
export class NdjsonSocket extends EventEmitter implements FrameSocket {
  readonly OPEN = 1;
  readyState = 1;
  private readonly socket: Socket;
  // LF only: U+2028/U+2029 are legal inside JSON strings and must not split.
  private readonly framer = new JsonlFramer();

  constructor(socket: Socket) {
    super();
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      for (const line of this.framer.push(chunk)) if (line.trim()) this.emit("message", line);
    });
    socket.on("close", () => {
      this.readyState = 3;
      this.emit("close");
    });
    // Swallowed here and reported as a close: a client that vanished mid-write
    // is not the daemon's error.
    socket.on("error", () => {
      this.readyState = 3;
      this.emit("error");
    });
  }

  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  send(data: string): void {
    if (this.readyState !== this.OPEN) return;
    this.socket.write(`${data}\n`);
  }

  close(): void {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 2;
    this.socket.end();
  }

  /** For shutdown: a client that never hangs up must not hold the daemon open. */
  destroy(): void {
    this.socket.destroy();
  }
}

/**
 * The local socket: same frames as the WebSocket, no TCP, no TLS. Its
 * directory is 0700 and the socket 0600, which is the whole access check.
 */
export async function listenUnix(path: string, onSocket: (socket: NdjsonSocket) => void): Promise<Server> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  if (existsSync(path)) {
    // A socket that answers belongs to a daemon that is still running; one
    // that refuses is left over from a crash and is safe to replace.
    if (await answers(path)) throw new Error(`another daemon is listening on ${path}`);
    unlinkSync(path);
  }
  const server = createServer((socket) => onSocket(new NdjsonSocket(socket)));
  // Created with a umask that already excludes others, so there is no window
  // in which the socket is reachable before the chmod.
  const umask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } finally {
    process.umask(umask);
  }
  chmodSync(path, 0o600);
  return server;
}

function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}
