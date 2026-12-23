import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startPicode } from "./picode-helpers.ts";

const DAEMON = fileURLToPath(new URL("../src/picode-daemon.ts", import.meta.url));
const run = promisify(execFile);

/** A `tailscale` that keeps its serve config in a file and logs its calls. */
function fakeTailscale(dir: string, serving: object = {}) {
  const state = join(dir, "serve.json");
  const log = join(dir, "calls.log");
  writeFileSync(state, JSON.stringify(serving));
  writeFileSync(log, "");
  const bin = join(dir, "tailscale");
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
if (args[0] === "status") console.log(JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.tail1.ts.net." } }));
else if (args[1] === "status") console.log(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
else {
  const port = args.find((a) => a.startsWith("--http=")).slice(7);
  fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify({ TCP: { [port]: { HTTP: true } }, Web: { ["box.tail1.ts.net:" + port]: { Handlers: { "/": { Proxy: args.at(-1) } } } } }));
}
`,
  );
  chmodSync(bin, 0o755);
  return { calls: () => readFileSync(log, "utf8").split("\n").filter((c) => c.startsWith("serve --bg")) };
}

test("pair publishes the port once and prints a link that redeems", async () => {
  const h = await startPicode();
  const dir = mkdtempSync(join(tmpdir(), "picode-pair-"));
  try {
    const tailscale = fakeTailscale(dir);
    const { port } = h.server;
    const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, PICODE_HOME: h.server.config.dataDir, PICODE_PORT: String(port), PICODE_PUBLIC_URL: "", PICODE_RELAY_URL: "" };
    const pair = async () => JSON.parse((await run(process.execPath, [DAEMON, "pair", "--json"], { env })).stdout);

    const first = await pair();
    assert.equal(first.address, `box.tail1.ts.net:${port}`);
    const token = /^picode:\/\/box\.tail1\.ts\.net:\d+\/#pt=(.+)$/.exec(first.link)![1];
    await pair();
    assert.deepEqual(tailscale.calls(), [`serve --bg --http=${port} http://127.0.0.1:${port}`]);

    const redeem = () =>
      fetch(`http://127.0.0.1:${port}/pair`, { method: "POST", body: JSON.stringify({ pairingToken: token, label: "phone" }) });
    assert.equal((await redeem()).status, 200);
    assert.equal((await redeem()).status, 401);

    const other = { TCP: { [port]: { HTTPS: true } }, Web: {} };
    fakeTailscale(dir, other);
    await assert.rejects(pair(), /already serves port/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "serve.json"), "utf8")), other);
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
