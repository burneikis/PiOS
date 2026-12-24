import {
  branchWithPi,
  createDefaultAgentSessionFactory,
  inProcessHost,
  subprocessHost,
  type SessionHost,
} from "@pios/pi-host";
import type { ServerConfig } from "./config.ts";

/**
 * Builds the host the daemon runs sessions on.
 *
 * Both hosts satisfy the same contract, so the choice is configuration rather
 * than a rewrite: subprocess isolates a crashing pi to one child, in-process
 * skips the JSONL hop and the per-session spawn.
 */
export function createSessionHost(config: ServerConfig): SessionHost {
  const sessionDir = config.sessionDir;
  const branchSessionFile = branchWithPi(sessionDir);
  // In-process sessions have no dialogs to ask through, so only pi as a
  // child gets the harness, added to the user's own setup and never in
  // place of it.
  return config.sessionHostMode === "in-process"
    ? inProcessHost(createDefaultAgentSessionFactory({ sessionDir }), branchSessionFile)
    : subprocessHost({
        sessionDir,
        branchSessionFile,
        extraArgs: config.harnessPath ? ["-e", config.harnessPath] : [],
      });
}
