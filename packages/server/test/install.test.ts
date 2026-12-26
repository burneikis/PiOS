import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../packaging/install.sh", import.meta.url));

/**
 * Runs the installer in a home of its own. Everything that would touch the
 * real machine is a stub on PATH that records how it was called.
 */
function install(t: TestContext, os: string, options: { portTaken?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "pios-install-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "tools & more");
  mkdirSync(bin);
  const calls = join(home, "calls");
  const loaded = join(home, "loaded");
  if (options.portTaken) writeFileSync(loaded, "");
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("uname", `echo ${os}`);
  stub("pnpm", "exit 0");
  stub("pi", "exit 0");
  stub("tailscale", "exit 1");
  stub("systemctl", "exit 0");
  stub("loginctl", "echo Linger=yes");
  stub("sleep", "exit 0");
  stub("launchctl", `case $1 in print) exit 113;; bootstrap) touch "${loaded}";; esac`);
  stub("curl", `[ -e "${loaded}" ]`);

  const result = spawnSync("bash", [script], {
    env: { HOME: home, USER: "someone", PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  return {
    ...result,
    home,
    calls: readFileSync(calls, "utf8"),
    plist: join(home, "Library/LaunchAgents/dev.pios.server.plist"),
    unit: join(home, ".config/systemd/user/pios-server.service"),
    shim: join(home, ".local/bin/pios-server"),
  };
}

test("on macOS it loads a LaunchAgent that runs the shim", (t) => {
  const run = install(t, "Darwin");
  assert.equal(run.status, 0, run.stderr);
  const plist = readFileSync(run.plist, "utf8");
  assert.ok(plist.includes(`<string>${run.shim}</string>`));
  assert.ok(plist.includes(`${run.home}/tools &amp; more:`), "PATH is baked in, escaped");
  assert.doesNotMatch(plist, /&(?!amp;|lt;|gt;)/);
  assert.match(run.calls, /launchctl bootstrap gui\/\d+ .*dev\.pios\.server\.plist/);
  assert.doesNotMatch(run.calls, /systemctl|loginctl/);
  assert.equal(existsSync(run.unit), false);
  assert.doesNotMatch(readFileSync(run.shim, "utf8"), /PIOS_RELAY_URL|PIOS_PUBLIC_URL/);
  assert.match(run.stdout, /pios-server pair --local/);
});

test("on macOS it refuses while another daemon holds the port", (t) => {
  const run = install(t, "Darwin", { portTaken: true });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /already running on port 4111/);
  assert.doesNotMatch(run.calls, /launchctl bootstrap/);
});

test("on Linux it starts the systemd user unit", (t) => {
  const run = install(t, "Linux");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(run.unit));
  assert.match(run.calls, /systemctl --user restart pios-server\.service/);
  assert.doesNotMatch(run.calls, /launchctl/);
  assert.equal(existsSync(run.plist), false);
});

test("anywhere else it changes nothing", (t) => {
  const run = install(t, "FreeBSD");
  assert.equal(run.status, 1);
  assert.equal(existsSync(run.shim), false);
});
