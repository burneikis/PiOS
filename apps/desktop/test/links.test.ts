import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultMachineUrl,
  isExternalWebLink,
  linkInArgv,
  readDestination,
  sameOrigin,
} from "../src/links.ts";

test("the default machine is this one, on the daemon's port", () => {
  assert.equal(defaultMachineUrl({}), "http://127.0.0.1:4111/");
  assert.equal(defaultMachineUrl({ PIOS_PORT: "5000" }), "http://127.0.0.1:5000/");
  assert.equal(defaultMachineUrl({ PIOS_PORT: "nope" }), "http://127.0.0.1:4111/");
});

test("a local pairing link loads as printed", () => {
  assert.deepEqual(readDestination("http://127.0.0.1:4111/#pt=abc"), {
    machineUrl: "http://127.0.0.1:4111/",
    load: "http://127.0.0.1:4111/#pt=abc",
    pairing: true,
  });
});

test("a pios:// link is HTTPS, as on the phone, but HTTP on loopback", () => {
  assert.equal(readDestination("pios://relay.example.dev/#pt=abc")?.load, "https://relay.example.dev/#pt=abc");
  assert.equal(readDestination("pios://127.0.0.1:4111/#pt=abc")?.load, "http://127.0.0.1:4111/#pt=abc");
  assert.equal(readDestination("pios://localhost:4111/")?.machineUrl, "http://127.0.0.1:4111/");
});

test("this machine has one name, so its pairing is kept in one place", () => {
  assert.equal(readDestination("http://localhost:4111/#pt=abc")?.load, "http://127.0.0.1:4111/#pt=abc");
  assert.equal(readDestination("http://[::1]:4111/")?.machineUrl, "http://127.0.0.1:4111/");
});

test("a bare address is read as a machine, without pairing", () => {
  assert.deepEqual(readDestination("  relay.example.dev "), {
    machineUrl: "https://relay.example.dev/",
    load: "https://relay.example.dev/",
    pairing: false,
  });
  assert.equal(readDestination("127.0.0.1:4111")?.machineUrl, "http://127.0.0.1:4111/");
});

test("paths and other fragments are dropped: the machine is its origin", () => {
  assert.equal(readDestination("https://relay.example.dev/some/page#x=1")?.load, "https://relay.example.dev/");
});

test("plain HTTP off this machine, other schemes and junk are refused", () => {
  assert.equal(readDestination("http://192.168.1.4:4111/#pt=abc"), null);
  assert.equal(readDestination("file:///etc/passwd"), null);
  assert.equal(readDestination("javascript:alert(1)"), null);
  assert.equal(readDestination("https://user:pw@relay.example.dev/"), null);
  assert.equal(readDestination(""), null);
  assert.equal(readDestination("https://"), null);
});

test("navigation stays in the window only on the machine's origin", () => {
  assert.equal(sameOrigin("http://127.0.0.1:4111/git", "http://127.0.0.1:4111/"), true);
  assert.equal(sameOrigin("http://127.0.0.1:4112/", "http://127.0.0.1:4111/"), false);
  assert.equal(sameOrigin("not a url", "http://127.0.0.1:4111/"), false);
});

test("only web and mail links are handed to the OS", () => {
  assert.equal(isExternalWebLink("https://pi.dev"), true);
  assert.equal(isExternalWebLink("mailto:a@b.c"), true);
  assert.equal(isExternalWebLink("file:///tmp/x"), false);
  assert.equal(isExternalWebLink("smb://share/x"), false);
});

test("a second launch's link is found among its arguments", () => {
  assert.equal(linkInArgv(["/opt/PiOS/pios", "--flag", "pios://relay.example.dev/#pt=a"]), "pios://relay.example.dev/#pt=a");
  assert.equal(linkInArgv(["/opt/PiOS/pios"]), null);
});
