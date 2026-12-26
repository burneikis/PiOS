import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultSettings, machineChoices, machineName, parseSettings, visibleBounds } from "../src/settings.ts";

const fallback = "http://127.0.0.1:4111/";

test("a missing or broken file gives the defaults", () => {
  assert.deepEqual(parseSettings(null, fallback), defaultSettings(fallback));
  assert.deepEqual(parseSettings("{nope", fallback), defaultSettings(fallback));
  assert.deepEqual(parseSettings(JSON.stringify({ v: 99, machineUrl: "https://x.dev/" }), fallback), defaultSettings(fallback));
});

test("saved settings read back", () => {
  const saved = {
    v: 2,
    machineUrl: fallback,
    bounds: { x: 10, y: 20, width: 900, height: 700 },
    maximized: true,
    connected: true,
    remoteUrl: "https://relay.example.dev/",
  };
  assert.deepEqual(parseSettings(JSON.stringify(saved), fallback), saved);
});

test("a version 1 file's machine off this computer becomes the remote one", () => {
  const remote = { v: 1, machineUrl: "https://relay.example.dev/", bounds: null, maximized: false, connected: true };
  assert.deepEqual(parseSettings(JSON.stringify(remote), fallback), { ...remote, v: 2, remoteUrl: "https://relay.example.dev/" });
  const local = { v: 1, machineUrl: fallback, bounds: null, maximized: false, connected: true };
  assert.equal(parseSettings(JSON.stringify(local), fallback).remoteUrl, null);
});

test("this computer is never the remote machine", () => {
  const saved = { v: 2, machineUrl: fallback, bounds: null, maximized: false, connected: true, remoteUrl: "http://localhost:4111/" };
  assert.equal(parseSettings(JSON.stringify(saved), fallback).remoteUrl, null);
});

test("a file from before the connected flag reads as never connected", () => {
  const saved = { v: 1, machineUrl: "https://relay.example.dev/", bounds: null, maximized: false };
  assert.equal(parseSettings(JSON.stringify(saved), fallback).connected, false);
});

test("a machine address that no longer reads falls back to this machine", () => {
  const saved = { v: 1, machineUrl: "http://192.168.1.4/", bounds: null, maximized: false };
  assert.equal(parseSettings(JSON.stringify(saved), fallback).machineUrl, fallback);
});

test("a window left on a monitor that is gone opens at the default place", () => {
  const screens = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  const onIt = { x: 100, y: 100, width: 1200, height: 800 };
  assert.deepEqual(visibleBounds(onIt, screens), onIt);
  assert.equal(visibleBounds({ x: 2500, y: 100, width: 1200, height: 800 }, screens), null);
  assert.equal(visibleBounds({ x: 100, y: 100, width: 50, height: 50 }, screens), null);
  assert.equal(visibleBounds(null, screens), null);
});

test("a session runs here, or on the remote machine once one has loaded", () => {
  const none = defaultSettings(fallback);
  assert.deepEqual(machineChoices(none, fallback, "darwin"), [{ url: fallback, name: "This Mac", local: true }]);
  const remote = { ...none, remoteUrl: "https://relay.example.dev/" };
  assert.deepEqual(machineChoices(remote, fallback, "linux"), [
    { url: fallback, name: "This computer", local: true },
    { url: "https://relay.example.dev/", name: "relay", local: false },
  ]);
});

test("a machine goes by its host's first label, an address by itself", () => {
  assert.equal(machineName("https://pios-relay.alex.workers.dev/"), "pios-relay");
  assert.equal(machineName("https://box.tailnet.ts.net/"), "box");
  assert.equal(machineName("http://127.0.0.1:4111/"), "127.0.0.1:4111");
});
