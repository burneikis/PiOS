/**
 * A picode daemon over the stub pi in a temp dir, for tests in other
 * languages (the Rust client's integration tests spawn this).
 *
 *   node run-picode-daemon.ts <dir> [--stdin-exit]
 *
 * Prints one JSON line once it listens: socket path, a git repo, and seeded
 * TUI sessions. Reusing <dir> after a kill brings the same sessions back.
 * Stops on SIGTERM (state kept: the caller owns <dir>), and with
 * `--stdin-exit` also when stdin closes.
 */
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { projectSessionDir } from "@pios/pi-host";
import { writeStubSession } from "../../pi-host/test/fake-session-file.ts";
import { makeRepo, startPicode, writeTuiSession } from "./picode-helpers.ts";

const dir = process.argv[2];
if (!dir) throw new Error("usage: run-picode-daemon.ts <dir> [--stdin-exit]");
mkdirSync(dir, { recursive: true });

const repo = existsSync(join(dir, "proj")) ? join(dir, "proj") : makeRepo(dir);
const seeded = existsSync(join(dir, "sessions"));
const harness = await startPicode({ dir });

if (!seeded) {
  writeTuiSession(dir, "seed-tui-1", repo, "seeded question");
  // A long one, to exercise background paging: 600 entries.
  const stateDir = projectSessionDir(repo, join(dir, "sessions"));
  const now = new Date().toISOString();
  const entries = Array.from({ length: 600 }, (_, i) => ({
    id: `long-${i}`,
    parentId: i === 0 ? null : `long-${i - 1}`,
    type: "message",
    timestamp: now,
    message:
      i % 2 === 0
        ? { role: "user", content: [{ type: "text", text: `question ${i}` }], timestamp: 1_000_000 + i }
        : { role: "assistant", content: [{ type: "text", text: `answer ${i}` }], timestamp: 1_000_000 + i },
  }));
  writeStubSession(join(stateDir, "seed-long.jsonl"), { id: "seed-long", cwd: repo }, entries as never);
}

console.log(JSON.stringify({ socket: harness.socketPath, dir, repo, sessions: ["seed-tui-1", "seed-long"], port: harness.server.port }));

const stop = async () => {
  await harness.server.close();
  process.exit(0);
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
if (process.argv.includes("--stdin-exit")) {
  process.stdin.resume();
  process.stdin.on("end", () => void stop());
}
