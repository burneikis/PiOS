import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { text } from "node:stream/consumers";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ClientFrameSchema, WIRE_VERSION, type ServerFrame } from "@pios/protocol";
import { NdjsonSocket } from "./unix-socket.ts";

const USAGE = `usage: picode-daemon trigger --source <name> --key <topic> [options] [prompt]

Starts a session for the topic, or follows up in the one it already has.
The prompt is read from stdin when it is not given. Prints one line of JSON:
{"sessionId","cwd","created","duplicate"}. Exits 1 when nothing was delivered.

  --cwd <dir>       folder for a new session (default: the current one)
  --event <id>      makes retries safe: the same id is delivered once
  --title <text>    title of a new session
  --mode <mode>     full (default), plain or bare
  --branch <name>   branch for a new session's worktree
  --no-worktree     run a new session in the folder itself`;

type Triggered = Extract<ServerFrame, { type: "triggered" }>;

export async function triggerCommand(args: string[], socketPath: string): Promise<number> {
  try {
    const frame = await parseTrigger(args);
    if (!frame) {
      console.log(USAGE);
      return 0;
    }
    const { sessionId, cwd, created, duplicate } = await send(frame, socketPath);
    console.log(JSON.stringify({ sessionId, cwd, created, duplicate }));
    return 0;
  } catch (error) {
    console.error(`picode-daemon trigger: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function parseTrigger(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      source: { type: "string" },
      key: { type: "string" },
      cwd: { type: "string", default: "." },
      event: { type: "string" },
      title: { type: "string" },
      mode: { type: "string" },
      branch: { type: "string" },
      "no-worktree": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return undefined;
  const parsed = ClientFrameSchema.safeParse({
    v: WIRE_VERSION,
    type: "trigger",
    commandId: randomUUID(),
    source: values.source,
    key: values.key,
    eventId: values.event,
    prompt: positionals.length > 0 ? positionals.join(" ") : (await text(process.stdin)).trim(),
    cwd: resolve(values.cwd),
    branch: values.branch,
    worktree: !values["no-worktree"],
    mode: values.mode,
    title: values.title,
  });
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  return parsed.data;
}

function send(frame: { commandId: string }, socketPath: string): Promise<Triggered> {
  return new Promise((resolve, reject) => {
    const raw = createConnection(socketPath);
    raw.once("error", (error) => reject(new Error(`no daemon on ${socketPath}: ${error.message}`)));
    const socket = new NdjsonSocket(raw);
    // Already rejected above, with the reason this event does not carry.
    socket.on("error", () => {});
    socket.on("close", () => reject(new Error("the daemon hung up before answering")));
    socket.on("message", (line: string) => {
      const reply = JSON.parse(line) as ServerFrame;
      if (reply.type === "error") {
        reject(new Error(reply.message));
        socket.close();
      } else if (reply.type === "triggered" && reply.commandId === frame.commandId) {
        resolve(reply);
        socket.close();
      }
    });
    socket.send(JSON.stringify({ v: WIRE_VERSION, type: "hello", commandId: randomUUID(), deviceToken: "", clientVersion: "trigger" }));
    socket.send(JSON.stringify(frame));
  });
}
