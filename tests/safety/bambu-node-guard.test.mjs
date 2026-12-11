import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Runs the real, unpatched bambu-node 3.22.21 message parser in a child
// process. No MQTT connection is opened and no printer is contacted.
const root = fileURLToPath(new URL("../..", import.meta.url));
const guard = pathToFileURL(`${root}/dist/printers/bambu-connections.js`).href;

function run(body) {
  const script = `
    import { BambuClient } from "bambu-node";
    import { subscribePrinterReports } from ${JSON.stringify(guard)};
    async function report(client, packet) {
      const topic = "device/" + client.config.serialNumber + "/report";
      client.mqttClient = { subscribe: (name, ack) => ack(null, [{ topic: name, qos: 0 }]) };
      await subscribePrinterReports(client);
      client.emit("rawMessage", topic, Buffer.from(JSON.stringify(packet)));
    }
    const client = new BambuClient({ host: "192.0.2.1", serialNumber: "094TESTONLY", accessToken: "unused" });
    await report(client, { print: { command: "push_status", gcode_state: "IDLE" } });
    ${body}
    setTimeout(() => { console.log("alive"); process.exit(0); }, 100);
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
}

test("unpatched bambu-node terminates Node from its async parser for an H2D serial", () => {
  // Without the guard the same inputs terminate Node with an unhandled rejection.
  const script = `
    import { BambuClient } from "bambu-node";
    const client = new BambuClient({ host: "192.0.2.1", serialNumber: "094TESTONLY", accessToken: "unused" });
    void client.onMessage(JSON.stringify({ info: { command: "get_version", module: [{ name: "ota", sn: "094TESTONLY" }] } }), "device/094TESTONLY/report");
    setTimeout(() => { console.log("alive"); process.exit(0); }, 100);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
  // Node truncates fatal output to a pipe, so assert the termination itself.
  assert.notEqual(result.status, 0, "unguarded rejection must terminate the process");
  assert.doesNotMatch(result.stdout, /alive/);
});

test("the report adapter keeps the server alive for known bambu-node internal parser errors", () => {
  const result = run(`
    await report(client, { info: { command: "get_version", module: [{ name: "ota", sn: "094TESTONLY" }] } });
    const noOta = new BambuClient({ host: "192.0.2.1", serialNumber: "01PTESTONLY", accessToken: "unused" });
    await report(noOta, { info: { command: "get_version", module: [{ name: "ams", sn: "X" }] } });
    const paused = new BambuClient({ host: "192.0.2.1", serialNumber: "01PTESTONLY", accessToken: "unused" });
    paused._printerStatus = "PAUSE";
    await report(paused, { print: { command: "push_status", gcode_state: "IDLE" } });
  `);
  assert.equal(result.status, 0, result.stderr.slice(-2000));
  assert.match(result.stdout, /alive/);
  for (const message of ["Printer model not supported!", "OTA module version data not found", "Edge case detected"]) {
    assert.ok(result.stderr.includes(`Ignored internal status-tracking error: ${message}`), message);
  }
});

test("report handling leaves unrelated rejection policy to the process", () => {
  for (const body of [
    'void Promise.reject(new Error("unrelated failure"));',
    'void Promise.reject(new Error("Printer model not supported!"));',
    'void Promise.reject("not an error");',
  ]) {
    const result = run(body);
    assert.notEqual(result.status, 0, body);
    assert.doesNotMatch(result.stdout, /alive/, body);
  }
});
