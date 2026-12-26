import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_INSTALLED, pairingLinkIn, serverArgs, serverScript, shellFor } from "../src/local-server.ts";

describe("local server", () => {
  it("finds the pairing link among the shell's own output", () => {
    const output = [
      "nvm: using node v24",
      "",
      "Pair this device within 10 minutes:",
      "",
      "  http://127.0.0.1:4111/#pt=abc_DEF-123",
      "",
      "  confirmation code: 042117",
    ].join("\n");
    assert.equal(pairingLinkIn(output), "http://127.0.0.1:4111/#pt=abc_DEF-123");
    assert.equal(pairingLinkIn("https://relay.example/#pt=abc"), null);
    assert.equal(pairingLinkIn("command not found: node"), null);
  });

  it("runs in an sh shell only", () => {
    assert.equal(shellFor({ SHELL: "/usr/bin/zsh" }), "/usr/bin/zsh");
    assert.equal(shellFor({ SHELL: "/usr/bin/fish" }, "linux"), "/bin/bash");
    assert.equal(shellFor({}, "darwin"), "/bin/zsh");
  });

  it("passes the subcommand after the script", () => {
    const args = serverArgs(4111, ["pair", "--local"]);
    assert.deepEqual(args.slice(-3), ["pios-server", "pair", "--local"]);
    assert.equal(args[0], "-ilc");
  });

  it("runs pios-server from PATH for this computer alone", () => {
    const bin = mkdtempSync(join(tmpdir(), "pios-local-"));
    const fake = join(bin, "pios-server");
    writeFileSync(fake, '#!/bin/sh\necho "$* port=$PIOS_PORT bind=$PIOS_BIND relay=${PIOS_RELAY_URL-none}"\n');
    chmodSync(fake, 0o755);
    const out = execFileSync("/bin/sh", ["-c", serverScript(4111), "pios-server", "serve"], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin, PIOS_RELAY_URL: "https://relay.example" },
      encoding: "utf8",
    });
    assert.equal(out.trim(), "serve port=4111 bind=127.0.0.1 relay=none");
  });

  it("says so when pios-server isn't installed", () => {
    const home = mkdtempSync(join(tmpdir(), "pios-local-"));
    const result = spawnSync("/bin/sh", ["-c", serverScript(4111), "pios-server", "serve"], {
      env: { PATH: "/usr/bin:/bin", HOME: home },
    });
    assert.equal(result.status, NOT_INSTALLED);
  });
});
