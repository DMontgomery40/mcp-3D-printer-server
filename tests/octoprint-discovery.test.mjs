import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { discoverBonjour, parseAvahiLine } from "../dist/counterpart/discovery.js";
import { octoPrintBaseUrl } from "../dist/printers/octoprint.js";

const type = "_octoprint._tcp";
const avahi = (name, txt, host = "pi.local", port = 5000) =>
  ["=", "eth0", "IPv4", name, type, "local", host, "192.0.2.10", port, txt].join(";");

function browse(platform, lines) {
  return discoverBonjour(500, {platform, spawn(command, args) {
    const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), kill() {}});
    queueMicrotask(() => {
      child.stdout.end(args.includes(type) ? lines.join("\n") + "\n" : "");
      child.stdout.on("end", () => child.emit("close", 0));
    });
    return child;
  }});
}

test("OctoPrint discovery preserves the advertised sub-path on macOS and Linux", async () => {
  const mac = await browse("darwin", [
    'Upper._octoprint._tcp SRV 0 0 5000 pi.local. ; Replace with unicast FQDN of target host',
    'Upper._octoprint._tcp TXT "version=1.10" "path=/Shop/" "u=ignored-user" "p=ignored-password"',
    'Lower._octoprint._tcp SRV 0 0 5000 pi.local.',
    'Lower._octoprint._tcp TXT "path=/shop"',
    'Office._octoprint._tcp SRV 0 0 80 office.local.',
    'Office._octoprint._tcp TXT "path=/"',
  ]);
  const linux = await browse("linux", [
    avahi("Upper", '"version=1.10" "path=/Shop/" "u=ignored-user" "p=ignored-password"'),
    avahi("Lower", '"path=/shop"'), avahi("Duplicate", '"path=/shop/"', "PI.local"),
    avahi("Office", '"path=/"', "office.local", 80),
  ]);
  assert.deepEqual(mac, linux);
  assert.deepEqual(mac.map(p => [p.name, p.host, p.port, p.url]), [
    ["Upper", "pi.local", 5000, "http://pi.local:5000/Shop"],
    ["Lower", "pi.local", 5000, "http://pi.local:5000/shop"],
    ["Office", "office.local", 80, undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(mac), /ignored/);
  assert.equal(octoPrintBaseUrl(mac[0].url, "5000") + "/api/job", "http://pi.local:5000/Shop/api/job");
});

test("OctoPrint TXT paths cannot change the service host or silently redirect a malformed sub-path to root", async () => {
  for (const path of ["//another.local", "https://another.local", "/a/../b", "/a/%2e%2E/b", "/?query", "/#fragment", "/bad%zz", "/" + "a".repeat(512)]) {
    assert.equal(parseAvahiLine(avahi("Printer", '"path=' + path + '"'), type), undefined, path);
  }
  assert.equal(parseAvahiLine(avahi("Printer", '"path=/One" "path=/Two"'), type), undefined);
  assert.equal(parseAvahiLine(avahi("Printer", '"path=/Space%20Here"'), type).url, "http://pi.local:5000/Space%20Here");
  const result = await browse("darwin", [
    'Invalid._octoprint._tcp SRV 0 0 5000 pi.local.',
    'Invalid._octoprint._tcp TXT "path=//another.local"',
    'Other._octoprint._tcp SRV 0 0 5000 other.local.',
    'Other._octoprint._tcp TXT "api=0.1"',
  ]);
  assert.deepEqual(result.map(p => p.host), ["other.local"]);
});

test("URLs preserve explicit service ports even when they are the protocol default", () => {
  assert.equal(octoPrintBaseUrl("http://pi.local:80/Shop", "5000"), "http://pi.local/Shop");
  assert.equal(octoPrintBaseUrl("https://[::1]:443/Shop", "5000"), "https://[::1]/Shop");
  assert.equal(octoPrintBaseUrl("http://pi.local/Shop:80", "5000"), "http://pi.local:5000/Shop:80");
  assert.equal(octoPrintBaseUrl("https://pi.local/Shop", "5000"), "https://pi.local:5000/Shop");
  const found = parseAvahiLine(avahi("Office", '"path=/Office"', "office.local", 80), type);
  assert.equal(found.port, 80);
  assert.equal(octoPrintBaseUrl(found.url, "5000"), "http://office.local/Office");
  const moonraker = "_moonraker._tcp";
  assert.equal(parseAvahiLine(avahi("Desk", '"path=/Office"').replace(type, moonraker), moonraker).url, undefined);
});

test("OctoPrint accepts an empty TXT line but does not guess the root on an interrupted record", async () => {
  const found = await browse("darwin", [
    "Complete._octoprint._tcp SRV 0 0 80 office.local.",
    "Complete._octoprint._tcp TXT    ",
    "Partial._octoprint._tcp SRV 0 0 80 pi.local.",
  ]);
  assert.deepEqual(found.map(p => p.name), ["Complete"]);
});
