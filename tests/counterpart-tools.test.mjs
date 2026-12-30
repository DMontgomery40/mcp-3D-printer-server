import {CAD_CAPABILITY} from "../dist/cad/contracts.js";
import {trackedMkdtemp} from './support/temp.mjs';
// counterpart/1 tools over MCP stdio against loopback printer mocks. The SDK
// client validates structuredContent against each tool's outputSchema, so a
// passing call proves the declared schema. No printer is contacted.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import axios from "axios";
import { CrealityImplementation } from "../dist/printers/creality.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { cameraNativeAvailable } from "../dist/counterpart/camera-stream.js";
import { CounterpartService } from "../dist/counterpart/service.js";
import { SELF_CHECK_OUTPUT_SCHEMA } from "../dist/counterpart/self-check.js";
import { DIAGNOSTICS_OUTPUT_SCHEMA } from "../dist/counterpart/diagnostics.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "tests", "fixtures", "counterpart");
const fixture = async (name) => JSON.parse(await fs.readFile(path.join(FIXTURES, name), "utf8"));
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
const COUNTERPART_TOOLS = ["counterpart_printer_info", "counterpart_print_progress", "camera_snapshot", "get_printer_filaments", "pause_print", "resume_print"];

/** A loopback HTTP server answering routes from a table; records every request. */
async function mock(t, routes) {
  const requests = [];
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
    requests.push(record);
    const route = routes.find(([match]) => (typeof match === "string" ? req.url === match || req.url.startsWith(`${match}?`) : match(record)));
    if (!route) { res.writeHead(404, { "Content-Type": "application/json" }); return res.end("{}"); }
    const [, status, body, type = "application/json"] = typeof route[1] === "function" ? [route[0], ...route[1](record)] : route;
    res.writeHead(status, { "Content-Type": type });
    res.end(Buffer.isBuffer(body) ? body : body === undefined ? "" : JSON.stringify(body));
  });
  t.after(() => new Promise((resolve) => http.close(resolve)));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return { port: String(http.address().port), requests };
}

async function assertSlicerDefault(client) {
  const proposal = (await call(client, "counterpart_propose_filaments", {filaments:[], single:{}})).structuredContent;
  assert.deepEqual(proposal.problems, []);
  assert.equal(proposal.single.useSlicerDefault, true);
  assert.equal(proposal.single.needsChoice, false);
  assert.equal(proposal.single.selection, undefined);
  assert.equal(proposal.single.profile, undefined);
  assert.deepEqual(proposal.trays, []);
}

async function server(t, env, files = {}) {
  const temp = await trackedMkdtemp(path.join(os.tmpdir(), "counterpart-tools-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(temp, name), text, { mode: 0o600 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "dist", "index.js")],
    cwd: temp, // outside the repo, so a developer .env cannot change the configuration
    // An empty HOME: installed slicer profiles on the test machine must not change slots[].profile.
    env: { PATH: process.env.PATH, HOME: path.join(temp, "home"), MCP_TRANSPORT: "stdio", TEMP_DIR: temp, PRINTER_HOST: "127.0.0.1", API_KEY: "KEY", ...env },
    stderr: "pipe",
  });
  const client = new Client({ name: "counterpart-tests", version: "1" });
  // Repeated refused reads can fill the SDK's stderr stream on Node 18/20.
  // Drain it so the child can close all its pipes before the test finishes.
  transport.stderr?.resume();
  await client.connect(transport);
  t.after(() => client.close());
  await client.listTools(); // caches outputSchema validators
  return { client, temp };
}

// What auto-update reads (Counterpart #644): package.json's counterpart field before downloading, then the
// initialize version and counterpart_self_check from the updated server.
test("package.json's counterpart field names the contract, one sentence of notes and the auto-update choice", async () => {
  const { counterpart } = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(counterpart).sort(), ["autoUpdate", "contract", "notes"]);
  assert.equal(counterpart.contract, "counterpart/1");
  assert.equal(typeof counterpart.autoUpdate, "boolean");
  assert.match(counterpart.notes, /^[A-Z][^\n]*[.!]$/);
  assert.equal(counterpart.notes.split(/[.!?](?:\s|$)/).filter(Boolean).length, 1, "one sentence");
});

test("counterpart_self_check reports each runtime dependency and Web Crypto, and the server's version is the package's", async (t) => {
  const { client } = await server(t, { PRINTER_TYPE: "octoprint" });
  const { version, dependencies, optionalDependencies } = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(client.getServerVersion().version, version, "initialize reports the package version");
  const tool = (await client.listTools()).tools.find((entry) => entry.name === "counterpart_self_check");
  assert.deepEqual(tool?.outputSchema, JSON.parse(JSON.stringify(SELF_CHECK_OUTPUT_SCHEMA)));
  const { contract, server: info, ok, checks } = (await call(client, "counterpart_self_check")).structuredContent;
  assert.deepEqual([contract, info.version, ok], ["counterpart/1", version, true], JSON.stringify(checks.filter((check) => !check.ok)));
  assert.deepEqual(checks.map((check) => check.name), ["package", ...Object.keys(dependencies), ...Object.keys(optionalDependencies), "web crypto"]);
  assert.ok(checks.filter((check) => !check.optional).every((check) => check.ok));
  assert.deepEqual(checks.filter((check) => check.optional).map((check) => check.name), Object.keys(optionalDependencies));
  assert.equal(checks.find((check) => check.name === "bambu-node").version, dependencies["bambu-node"], "the pinned version is the one loaded");
});

test("the self-check judges installed versions against package.json's exact pins, ^ and ~ ranges", async () => {
  const { meetsDeclared } = await import("../dist/counterpart/self-check.js");
  for (const [version, declared, meets] of [["3.22.21", "3.22.21", true], ["3.22.22", "3.22.21", false], ["1.32.2", "^1.32.2", true], ["1.40.0", "^1.32.2", true],
    ["1.10.0", "^1.32.2", false], ["2.0.0", "^1.32.2", false], ["0.173.1", "^0.173.0", true], ["0.174.0", "^0.173.0", false], ["16.3.9", "~16.3.1", true],
    ["16.4.0", "~16.3.1", false], ["3.22.21-beta.1", "3.22.21", false], ["4.6.8-rc.0", "^4.6.7", false], ["1.0.0", ">=1", undefined]]) assert.equal(meetsDeclared(version, declared), meets, `${version} ${declared}`);
});

// A form the check cannot judge is reported, never passed (Muse P2 on #156/#110).
test("the self-check fails a dependency whose declared version it cannot judge", async () => {
  const { versionProblem } = await import("../dist/counterpart/self-check.js");
  assert.equal(versionProblem("dep", "1.40.0", "^1.32.2"), undefined);
  assert.match(versionProblem("dep", "1.10.0", "^1.32.2"), /needs dep \^1\.32\.2; 1\.10\.0 is installed/);
  for (const declared of [">=1.0.0", "*", "1.x", "^1.2", "latest", "npm:other@1.0.0"]) {
    assert.match(versionProblem("dep", "1.0.0", declared) ?? "", /cannot judge/, declared);
  }
  assert.match(versionProblem("dep", undefined, "^1.0.0"), /an unknown version/);
});

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (!result.isError) assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, "text carries the same JSON");
  return result;
}

test("every counterpart/1 tool declares an outputSchema with an object root", async (t) => {
  const { client } = await server(t, { PRINTER_TYPE: "octoprint" });
  const tools = (await client.listTools()).tools;
  for (const name of COUNTERPART_TOOLS) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, name);
    assert.equal(tool.outputSchema?.type, "object", name);
  }
  const slice = tools.find((entry) => entry.name === "slice_stl");
  for (const key of ["quality", "strength", "layer_height", "wall_loops", "sparse_infill_density"]) assert.ok(slice.inputSchema.properties[key], key);
  assert.ok(tools.find((entry) => entry.name === "slice_with_template").inputSchema.properties.layer_height);
});

test("OctoPrint over MCP: info, progress, filaments and a Classic Webcam snapshot from another host", async (t) => {
  const camera = await mock(t, [["/snapshot.jpg", 200, JPEG, "image/jpeg"]]);
  const settings = await fixture("octoprint-1.11-settings.webcam.json");
  const snapshot = `http://localhost:${camera.port}/snapshot.jpg`; // loopback as the Pi sees it
  settings.plugins.classicwebcam.snapshot = snapshot;
  settings.webcam.snapshotUrl = snapshot;
  const printer = await mock(t, [
    ["/api/job", 200, await fixture("octoprint-1.11-job.printing.json")],
    ["/api/printer", 409, { error: "Printer is not operational" }],
    ["/api/settings", 200, settings],
    ["/api/printerprofiles", 200, { profiles: { _default: { name: "Default", model: "Prusa i3", current: true } } }],
  ]);
  const { client, temp } = await server(t, { PRINTER_TYPE: "octoprint", PRINTER_PORT: printer.port });
  const info = (await call(client, "counterpart_printer_info")).structuredContent;
  assert.equal(info.contract, "counterpart/1");
  assert.equal(info.server.name, "mcp-3d-printer-server");
  assert.deepEqual(info.printer, { kind: "octoprint", host: "127.0.0.1", model: "Prusa i3", name: "Default" });
  assert.deepEqual(info.capabilities, { cad: CAD_CAPABILITY, progress: true, layers: false, camera: "http-snapshot", cameraStream: await cameraNativeAvailable(), filaments: "single", pause: true, resume: true, cancel: true, print3mf: false, gcode: true, diagnostics: true, partMeshes: true,
    filamentPresets: true, customFilaments: true,
    slicing: { supports: false, copies: false, orient: false } }, "PrusaSlicer (the default for OctoPrint) takes none of them here");
  const progress = (await call(client, "counterpart_print_progress")).structuredContent;
  assert.equal(progress.state, "printing");
  assert.equal(progress.job.name, "kan216-long.gcode");
  assert.deepEqual((await call(client, "get_printer_filaments")).structuredContent, { slots: [{ label: "Spool", id: "ext", source: "unknown" }] });
  const reply = (await call(client, "counterpart_propose_filaments", {filaments:[], single:{material:"PLA", preferredMaterial:"PLA"}})).structuredContent;
  assert.equal(reply.problems[0].code, "material-unverified");
  assert.equal(reply.single.selection, undefined);
  await assertSlicerDefault(client);
  const savePath = path.join(temp, "frame.jpg");
  const frame = (await call(client, "camera_snapshot", { save_path: savePath, timeout_ms: 3000, bambu_model: "ignored" })).structuredContent;
  assert.equal(frame.format, "image/jpeg");
  assert.equal(frame.source, "octoprint-settings");
  assert.equal(Buffer.from(frame.base64, "base64").compare(JPEG), 0);
  assert.equal(frame.savedTo, savePath);
  assert.equal((await fs.readFile(savePath)).compare(JPEG), 0);
  assert.ok(Date.parse(frame.capturedAt));
  assert.ok(camera.requests.every((request) => request.headers["x-api-key"] === undefined), "the API key never goes to another origin");
});

test("errors from schema tools carry no structuredContent, so clients return them instead of throwing", async (t) => {
  const printer = await mock(t, [["/api/job", 403, { error: "Forbidden" }]]);
  const { client } = await server(t, { PRINTER_TYPE: "octoprint", PRINTER_PORT: printer.port });
  const result = await client.callTool({ name: "counterpart_print_progress", arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.match(result.content[0].text, /403/);
  // Existing tools keep their structured error.
  const legacy = await client.callTool({ name: "get_printer_status", arguments: {} });
  assert.equal(legacy.isError, true);
  assert.equal(legacy.structuredContent.status, "error");
});

test("an unreachable printer reports offline, and PrusaLink without an override has no camera", async (t) => {
  // Own the failing endpoint: guessing an adjacent unused port can hit another parallel fixture.
  const closed = createServer(request => request.socket.destroy());
  closed.listen(0, "127.0.0.1"); await once(closed, "listening");
  t.after(() => new Promise(resolve => closed.close(resolve)));
  const unusedPort = String(closed.address().port);
  const { client } = await server(t, { PRINTER_TYPE: "klipper", PRINTER_PORT: unusedPort });
  const offline = (await call(client, "counterpart_print_progress", { port: unusedPort })).structuredContent;
  assert.equal(offline.state, "offline");
  assert.deepEqual(offline.problems, []);
  for (const type of ["klipper", "octoprint", "prusa"]) {
    const lost = (await call(client, "counterpart_printer_info", { type, port: unusedPort })).structuredContent;
    assert.equal(lost.live, false, type);
    assert.equal(lost.capabilities.cameraStream, false, type);
  }
  const prusa = await mock(t, [["/api/v1/status", 200, { printer: { state: "IDLE" } }], ["/api/v1/info", 200, { name: "MK4", serial: "SN123" }]]);
  const info = (await call(client, "counterpart_printer_info", { type: "prusa", port: prusa.port })).structuredContent;
  assert.deepEqual(info.printer, { kind: "prusa", host: "127.0.0.1", name: "MK4", serial: "SN123" });
  assert.equal(info.capabilities.camera, "none");
  assert.equal(info.capabilities.layers, false);
  const snapshot = await client.callTool({ name: "camera_snapshot", arguments: { type: "prusa", port: prusa.port } });
  assert.equal(snapshot.isError, true);
  assert.match(snapshot.content[0].text, /PRINTER_CAMERA_SNAPSHOT_URL/);
});

// scan-to-make #815: a printer that never answers used to hold counterpart_printer_info for the HTTP client's timeout.
test("counterpart_printer_info answers from configuration when the printer doesn't answer in time", async (t) => {
  const silent = createServer(() => { /* accepts and never answers */ });
  silent.listen(0, "127.0.0.1"); await once(silent, "listening");
  t.after(() => { silent.closeAllConnections?.(); return new Promise(resolve => silent.close(resolve)); });
  const port = String(silent.address().port);
  const { client } = await server(t, { PRINTER_TYPE: "octoprint", PRINTER_PORT: port, PRINTER_INFO_LIVE_MS: "300" });
  const started = Date.now();
  const info = (await call(client, "counterpart_printer_info")).structuredContent;
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  assert.equal(info.live, false);
  assert.deepEqual(info.printer, { kind: "octoprint", host: "127.0.0.1" });
  assert.equal(info.capabilities.partMeshes, true);
  assert.equal(info.capabilities.diagnostics, true);
  assert.deepEqual([info.capabilities.layers, info.capabilities.pause, info.capabilities.camera], [false, false, "none"]);
  // A printer that answers gives its own answer, as before, marked live.
  const prusa = await mock(t, [["/api/v1/status", 200, { printer: { state: "IDLE" } }], ["/api/v1/info", 200, { name: "MK4", serial: "SN123" }]]);
  const answered = (await call(client, "counterpart_printer_info", { type: "prusa", port: prusa.port })).structuredContent;
  assert.equal(answered.live, true);
  assert.deepEqual(answered.printer, { kind: "prusa", host: "127.0.0.1", name: "MK4", serial: "SN123" });
});

test("PRINTER_CAMERA_SNAPSHOT_URL overrides the source; non-JPEG replies are rejected", async (t) => {
  const camera = await mock(t, [["/still.jpg", 200, JPEG, "image/jpeg"], ["/page", 200, "<html>", "text/html"]]);
  const prusa = await mock(t, [["/api/v1/status", 200, { printer: { state: "IDLE" } }]]);
  const { client } = await server(t, { PRINTER_TYPE: "prusa", PRINTER_PORT: prusa.port, PRINTER_CAMERA_SNAPSHOT_URL: `http://127.0.0.1:${camera.port}/still.jpg` });
  const frame = (await call(client, "camera_snapshot")).structuredContent;
  assert.equal(frame.source, "env-override");
  assert.equal((await call(client, "counterpart_printer_info")).structuredContent.capabilities.camera, "http-snapshot");
  const { client: html } = await server(t, { PRINTER_TYPE: "prusa", PRINTER_PORT: prusa.port, PRINTER_CAMERA_SNAPSHOT_URL: `http://127.0.0.1:${camera.port}/page` });
  const failed = await html.callTool({ name: "camera_snapshot", arguments: { timeout_ms: 2000 } });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /not a JPEG/);
});

test("Moonraker over MCP: webcam list, Spoolman slot, slicer-estimate remaining time and pause route", async (t) => {
  const camera = await mock(t, [["/webcam/snap", 200, JPEG, "image/jpeg"]]);
  const status = {
    print_stats: { state: "printing", filename: "job.gcode", print_duration: 100, message: "", info: { current_layer: 3, total_layer: 30 } },
    display_status: { progress: 0.1 }, webhooks: { state: "ready" }, extruder: { temperature: 210, target: 210 }, heater_bed: { temperature: 60, target: 60 },
  };
  const printer = await mock(t, [
    ["/printer/objects/query", 200, { result: { status } }],
    ["/server/files/metadata", 200, { result: { estimated_time: 1000 } }],
    ["/server/webcams/list", 200, { result: { webcams: [
      { name: "off", enabled: false, snapshot_url: "/never" },
      { name: "cam", enabled: true, snapshot_url: `http://127.0.0.1:${camera.port}/webcam/snap` },
    ] } }],
    ["/server/spoolman/spool_id", 200, await fixture("moonraker-spoolman-spool_id.json")],
    ["/server/spoolman/proxy", 200, await fixture("moonraker-spoolman-proxy-spool1.json")],
    ["/printer/info", 200, { result: { hostname: "voron" } }],
    ["/printer/print/pause", 200, { result: "ok" }],
  ]);
  const { client } = await server(t, { PRINTER_TYPE: "klipper", PRINTER_PORT: printer.port, API_KEY: "" });
  const progress = (await call(client, "counterpart_print_progress")).structuredContent;
  assert.deepEqual(progress.job, { name: "job.gcode", progress: 10, elapsedSec: 100, remainingSec: 900, layer: 3, totalLayers: 30 });
  await call(client, "counterpart_print_progress");
  assert.equal(printer.requests.filter((r) => r.url.startsWith("/server/files/metadata")).length, 1, "the estimate is cached between polls");
  assert.deepEqual((await call(client, "get_printer_filaments")).structuredContent.slots,
    [{ label: "Spool", id: "ext", material: "PLA", color: "#FF8800", name: "KAN-216 Test PLA Orange", source: "spoolman", spoolId: 1 }]);
  assert.equal((await call(client, "camera_snapshot")).structuredContent.source, "moonraker-webcam");
  const info = (await call(client, "counterpart_printer_info")).structuredContent;
  assert.equal(info.printer.name, "voron");
  assert.equal(info.designPrompts.design, "fdm_design");
  const proposal = (await call(client, "counterpart_propose_filaments", {filaments:[], single:{preferredMaterial:"PLA"}})).structuredContent;
  assert.equal(proposal.problems[0].code, "no-profile");
  assert.equal(proposal.single.selection, undefined);
  assert.equal(info.capabilities.layers, true);
  assert.equal((await call(client, "pause_print")).structuredContent.action, "pause");
  const resume = await client.callTool({ name: "resume_print", arguments: {} });
  assert.equal(resume.isError, true, "a job this server did not start is not resumed");
  assert.equal(printer.requests.filter((r) => r.url === "/printer/print/resume").length, 0);
});

test("Moonraker without Spoolman reports an unknown slot", async (t) => {
  const printer = await mock(t, [["/server/spoolman/spool_id", 404, { error: { code: 404, message: "Not Found" } }]]);
  const { client } = await server(t, { PRINTER_TYPE: "klipper", PRINTER_PORT: printer.port });
  assert.deepEqual((await call(client, "get_printer_filaments")).structuredContent, { slots: [{ label: "Spool", id: "ext", source: "unknown" }] });
  const reply = (await call(client, "counterpart_propose_filaments", {filaments:[], single:{material:"PLA", preferredMaterial:"PLA"}})).structuredContent;
  assert.equal(reply.problems[0].code, "material-unverified");
  assert.equal(reply.single.selection, undefined);
  await assertSlicerDefault(client);
});

test("a fixed feed can use the normal slicer preset only when no spool or material was requested", async t => {
  const { client } = await server(t, {PRINTER_TYPE:"octoprint", PRINTER_PORT:"1"});
  const propose = async single => (await call(client, "counterpart_propose_filaments", {filaments:[], single})).structuredContent;
  const answer = await propose({});
  assert.deepEqual(answer.problems, []);
  assert.equal(answer.single.useSlicerDefault, true);
  assert.equal(answer.single.reason, "slicer-default");
  assert.match(answer.single.note, /check the loaded spool/i);
  assert.equal(answer.single.colour, undefined);
  for (const request of [{material:"PLA"}, {slot:0}, {preferredMaterial:"Unknown material"}, {feed:"ams"}, {feed:"external"}]) {
    const refused = await propose(request);
    assert.equal(refused.single.needsChoice, true);
    assert.equal(refused.single.useSlicerDefault, undefined);
  }
});

test("Moonraker distinguishes an unset spool from a failed read, including wrapped Spoolman replies", async t => {
  let active = [200, {result:{spool_id:null}}];
  let details = {response:null, error:{message:"Offline"}};
  const printer = await mock(t, [
    ["/server/spoolman/spool_id", () => active],
    ["/server/spoolman/proxy", () => [200, {result:details}]],
  ]);
  const {client} = await server(t, {PRINTER_TYPE:"klipper", PRINTER_PORT:printer.port});
  const propose = () => client.callTool({name:"counterpart_propose_filaments", arguments:{filaments:[], single:{}}});
  assert.equal((await propose()).structuredContent.single.useSlicerDefault, true);
  for (const reply of [[401, {}], [503, {}], [200, {}], [200, {result:{spool_id:"bad"}}],
    [200, {result:{spool_id:-1}}], [200, {result:{spool_id:null}, error:{message:"Unavailable"}}], [200, {result:{spool_id:7}}]]) {
    active = reply;
    const r = await propose();
    assert.equal(r.isError, true, JSON.stringify(reply));
    assert.equal(r.structuredContent?.single?.useSlicerDefault, undefined);
  }
  const spool = {id:8, filament:{material:"PLA"}};
  details = {response:spool, error:null};
  assert.equal((await propose()).isError, true, "the active ID and the returned spool differ");
  for (const id of ["7", "0x7", "7.0", "7e0"]) {
    spool.id = 7;
    active = [200, {result:{spool_id:id}}];
    assert.equal((await propose()).isError, true, "invalid active ID " + id);
    active = [200, {result:{spool_id:7}}];
    spool.id = id;
    assert.equal((await propose()).isError, true, "invalid returned ID " + id);
  }
  spool.id = 7;
  const checked = (await call(client, "get_printer_filaments")).structuredContent.slots;
  assert.equal(checked[0].spoolId, 7);
  assert.equal(checked[0].material, "PLA");
});

test("a Creality Moonraker probe failure cannot look like an unmonitored fixed feed", async t => {
  let reply = [401, {}];
  const device = await mock(t, [
    ["/server/info", () => reply],
    ["/server/spoolman/spool_id", 200, {result:{spool_id:7}}],
    ["/server/spoolman/proxy", 200, {result:{id:7, filament:{material:"PLA"}}}],
  ]);
  const stock = await mock(t, []);
  const printer = new CrealityImplementation(axios.create({proxy:false}));
  printer.moonrakerPorts = [device.port, stock.port];
  const read = () => printer.counterpartFilaments("127.0.0.1", "80", "device-only-key");
  assert.equal(await printer.reportsLayers("127.0.0.1"), false);
  for (const failure of [[401, {}], [403, {}], [503, {}], [200, {error:{message:"Offline"}}], [200,{result:[]}]]) {
    reply = failure;
    await assert.rejects(read(), /Moonraker/);
  }
  reply = [404, {}];
  assert.deepEqual(await read(), [{id:"ext", source:"unknown"}]);
  reply = [200, {result:{klippy_connected:true}}];
  assert.equal((await read())[0].spoolId, 7, "a fresh read can find a newly available Moonraker");
  for (const {headers} of [...device.requests, ...stock.requests]) {
    assert.equal(headers.authorization, undefined);
    assert.ok(!headers["x-api-key"]);
  }
});

test("Creality treats a closed optional port differently from a timeout", async () => {
  let code = "ECONNABORTED";
  const printer = new CrealityImplementation({get:async () => {throw new axios.AxiosError("probe", code);}});
  const read = () => printer.counterpartFilaments("localhost", "80", "");
  await assert.rejects(read(), /Moonraker/);
  code = "ECONNREFUSED";
  assert.equal((await read())[0].source, "unknown");
});

test("upload_gcode names the remote job (jobName)", async (t) => {
  const printer = await mock(t, [["/api/files/local", 201, { done: true, files: { local: { name: "part.gcode" } } }]]);
  const { client, temp } = await server(t, { PRINTER_TYPE: "octoprint", PRINTER_PORT: printer.port });
  const gcode = path.join(temp, "part.gcode");
  await fs.writeFile(gcode, "G28\n");
  const result = await client.callTool({ name: "upload_gcode", arguments: { gcode_path: gcode, filename: "part.gcode" } });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.equal(JSON.parse(result.content[0].text).jobName, "part.gcode");
});

test("snapshot URLs resolve relative paths and loopback hosts against the printer", () => {
  const service = new CounterpartService(() => { throw new Error("unused"); }, axios.create(), { name: "x", version: "0" });
  const target = { type: "klipper", host: "192.0.2.10", port: "7125", apiKey: "" };
  assert.deepEqual(service.resolve("/webcam/?action=snapshot", target), ["http://192.0.2.10/webcam/?action=snapshot", "http://192.0.2.10:7125/webcam/?action=snapshot"]);
  assert.deepEqual(service.resolve("http://127.0.0.1:8080/?action=snapshot", target), ["http://192.0.2.10:8080/?action=snapshot"]);
  assert.deepEqual(service.resolve("http://cam.local/snap.jpg", target), ["http://cam.local/snap.jpg"]);
  assert.throws(() => service.resolve("file:///etc/passwd", target), /Unsupported snapshot URL scheme/);
});

test("get_printer_filaments: slots[].profile is the installed slicer profile for Spoolman's material, else the configured filament", async (t) => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "counterpart-profiles-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (file, value) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), typeof value === "string" ? value : JSON.stringify(value));
    return path.join(root, file);
  };
  // A fake OrcaSlicer.app: its bundled profiles, plus a machine preset in SLICER_PROFILE.
  const executable = await write("OrcaSlicer.app/Contents/MacOS/OrcaSlicer", "");
  await write("OrcaSlicer.app/Contents/Resources/profiles/OrcaFilamentLibrary/filament/Generic PLA @System.json",
    { name: "Generic PLA @System", filament_type: ["PLA"], instantiation: "true", compatible_printers: [] });
  const vendor = await write("OrcaSlicer.app/Contents/Resources/profiles/Voron/filament/Voron Generic PLA.json",
    { name: "Voron Generic PLA", filament_type: ["PLA"], instantiation: "true", compatible_printers: ["Voron 2.4 350 0.4 nozzle"] });
  const machine = await write("machine.json", { type: "machine", name: "My Voron", inherits: "Voron 2.4 350 0.4 nozzle" });
  const processProfile = await write("process.json", { type: "process", name: "0.2mm" });
  const printer = await mock(t, [
    ["/server/spoolman/spool_id", 200, await fixture("moonraker-spoolman-spool_id.json")],
    ["/server/spoolman/proxy", 200, await fixture("moonraker-spoolman-proxy-spool1.json")],
  ]);
  const { client } = await server(t, { PRINTER_TYPE: "klipper", PRINTER_PORT: printer.port, API_KEY: "",
    SLICER_TYPE: "orcaslicer", SLICER_PATH: executable, SLICER_PROFILE: `${machine};${processProfile}` });
  const [slot] = (await call(client, "get_printer_filaments")).structuredContent.slots;
  assert.equal(slot.material, "PLA");
  // The bundle is found through the executable's real path, as slice_stl finds it.
  assert.equal(slot.profile, await fs.realpath(vendor), "the profile for this printer, over the universal one");
  const proposal = (await call(client, "counterpart_propose_filaments", {filaments:[], single:{material:"PLA"}})).structuredContent;
  assert.deepEqual(proposal.trays, []);
  assert.equal(proposal.single.profile, slot.profile);
  assert.equal(proposal.single.colour, "#FF8800");
  assert.deepEqual(proposal.single.selection, {material:"PLA"});

  // No material reported: the filament slice_stl loads by default (PrusaSlicer takes one .ini preset).
  const preset = await write("PLA preset.ini", "filament_type = PLA\n");
  const octoprint = await mock(t, [["/api/printer", 409, "Printer is not operational", "text/plain"]]);
  const configured = await server(t, { PRINTER_TYPE: "octoprint", PRINTER_PORT: octoprint.port, SLICER_TYPE: "prusaslicer", FILAMENT_PROFILE: preset });
  assert.deepEqual((await call(configured.client, "get_printer_filaments")).structuredContent.slots, [{ label: "Spool", id: "ext", source: "unknown", profile: preset }]);
  const preferred = async (c, preferredMaterial) => (await call(c, "counterpart_propose_filaments",
    {filaments:[], single:{preferredMaterial}})).structuredContent;
  const pla = await preferred(configured.client, " PLA ");
  assert.equal(pla.single.profile, preset);
  assert.equal(pla.single.reason, "configured");
  const unavailable = await preferred(configured.client, "PPA-NO-MATCH");
  assert.equal(unavailable.problems[0]?.code, "no-profile");
  assert.equal(unavailable.single.selection, undefined);
  assert.equal(unavailable.single.profile, undefined);

  // A fixed feed with a configured PETG profile must find the actual PLA preset.
  const petg = await write("PETG.json", {name:"My PETG", filament_type:["PETG"]});
  const other = await server(t, { PRINTER_TYPE:"octoprint", PRINTER_PORT:octoprint.port, SLICER_TYPE:"orcaslicer",
    SLICER_PATH:executable, SLICER_PROFILE:`${machine};${processProfile}`, FILAMENT_PROFILE:petg });
  const preferredPla = await preferred(other.client, "PLA");
  assert.equal(preferredPla.single.profile, await fs.realpath(vendor));
  assert.deepEqual(preferredPla.single.selection, {material:"PLA"});
  const preferredPetg = await preferred(other.client, "PETG");
  assert.equal(preferredPetg.single.profile, petg);

  // A matching out-of-tree preset stays usable when Spoolman comes online.
  const known = await server(t, {PRINTER_TYPE:"klipper", PRINTER_PORT:printer.port, API_KEY:"",
    SLICER_TYPE:"prusaslicer", FILAMENT_PROFILE:preset});
  const actual = await preferred(known.client, "PETG");
  assert.equal(actual.single.reason, "current");
  assert.equal(actual.single.spoolId, 1);
  assert.deepEqual(actual.single.selection, {material:"PLA"});
  assert.equal(actual.single.profile, preset);
});

// printer-handoff (scan-to-make services/printer-handoff/src/print.ts) chooses a
// filament only when slice_stl has filament_colours and load_filaments and
// print_3mf has ams_slots and use_ams; it passes them with bambu-printer-mcp's names.
test("Bambu: the tool schemas carry the AMS arguments Counterpart's printer handoff sends", async (t) => {
  const { client } = await server(t, { PRINTER_TYPE: "bambu", BAMBU_SERIAL: "S", BAMBU_TOKEN: "T", BAMBU_MODEL: "p1s" });
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  const print = tools.get("print_3mf").inputSchema.properties;
  for (const key of ["ams_slots", "use_ams", "ams_mapping"]) assert.ok(Object.hasOwn(print, key), `print_3mf.${key}`);
  assert.deepEqual(print.ams_slots, { type: "array", items: { type: "number" }, description: print.ams_slots.description });
  assert.deepEqual(print.ams_mapping.anyOf.map((entry) => entry.type), ["array", "object"]);
  const slice = tools.get("slice_stl").inputSchema.properties;
  for (const key of ["filament_colours", "load_filaments"]) assert.ok(Object.hasOwn(slice, key), `slice_stl.${key}`);
  const filaments = tools.get("get_printer_filaments").inputSchema.properties;
  for (const key of ["bambu_model", "nozzle_diameter"]) assert.ok(Object.hasOwn(filaments, key), `get_printer_filaments.${key}`);
});

test("Bambu: counterpart_printer_info reports AMS filaments", async () => {
  const bambu = Object.create((await import("../dist/printers/bambu.js")).BambuImplementation.prototype);
  bambu.getStatus = async () => ({ connected: true, model: "P1S", serial: "01P00A000000000" });
  const service = new CounterpartService(() => bambu, axios.create(), { name: "test", version: "0" });
  const info = await service.printerInfo({ type: "bambu", host: "192.0.2.1", port: "8883", apiKey: "S:T" });
  assert.equal(info.capabilities.filaments, "ams");
  // The model with its maker, as Bambu names it, for a client to show as given (Counterpart #698).
  assert.deepEqual([info.printer.model, info.printer.displayName], ["P1S", "Bambu Lab P1S"]);
  assert.deepEqual(info.capabilities.slicing, { supports: true, copies: true, orient: true }, "the Bambu-compatible CLI route takes all three");
  const orca = new CounterpartService(() => bambu, axios.create(), { name: "test", version: "0" }, undefined, () => ({ slicerType: "orcaslicer" }));
  assert.deepEqual((await orca.printerInfo({ type: "bambu", host: "192.0.2.1", port: "8883", apiKey: "S:T" })).capabilities.slicing,
    { supports: true, copies: true, orient: true }, "OrcaSlicer for a Bambu printer slices on the Bambu route");
});

test("Bambu: the display name comes from the serial's prefix, else the model, and is absent when neither is known", async () => {
  const { bambuDisplayName } = await import("../dist/counterpart/service.js");
  assert.equal(bambuDisplayName("A1M", "03900A000000000"), "Bambu Lab A1", "bambu-node's A1M for a 039 serial is a full-size A1");
  assert.equal(bambuDisplayName("A1", "03000A000000000"), "Bambu Lab A1 Mini");
  assert.equal(bambuDisplayName("h2d_pro", undefined), "Bambu Lab H2D Pro");
  assert.equal(bambuDisplayName("x1c", "S"), "Bambu Lab X1C", "an unknown prefix falls back to the model");
  assert.equal(bambuDisplayName("Unknown", undefined), undefined);
  assert.equal(bambuDisplayName(undefined, undefined), undefined);
});

test("slice capabilities follow the slicer route", async () => {
  const { sliceCapabilities } = await import("../dist/slicer/capabilities.js");
  assert.deepEqual(sliceCapabilities("orcaslicer", false), { supports: true, copies: false, orient: false });
  assert.deepEqual(sliceCapabilities("prusaslicer", false), { supports: false, copies: false, orient: false });
  assert.deepEqual(sliceCapabilities("cura", false), { supports: false, copies: false, orient: false });
  assert.deepEqual(sliceCapabilities("bambustudio", false), { supports: true, copies: true, orient: true });
});

test("counterpart_diagnostics returns this server's redacted bundle within max_bytes, and leaves the plug-in logs out", async (t) => {
  const config = await trackedMkdtemp(path.join(os.tmpdir(), "diagnostics-config-"));
  t.after(() => fs.rm(config, { recursive: true, force: true }));
  const bridgeDir = path.join(config, "bambu-network");
  await fs.mkdir(path.join(bridgeDir, "log"), { recursive: true });
  const access = "39af81c2";
  await fs.writeFile(path.join(bridgeDir, "control-trace.log"), [
    JSON.stringify({ at: "2026-11-14T10:00:00Z", step: "send", command: "pause", code: 0 }),
    `{"step":"connect","url":"mqtts://bblp:${access}@192.168.1.20:8883","password":"${access}"}`,
    "Authorization: Bearer cloudtoken-abc123 for tester@example.com Cookie: sid=cookie-xyz",
    JSON.stringify({ at: "2026-11-14T10:00:01Z", step: "delivered", command: "pause", heldMs: 120 }),
  ].join("\n") + "\n");
  await fs.writeFile(path.join(bridgeDir, "log", "debug_network.log"), `plugin ticket=${"x".repeat(10)} api_key=pluginkey-77 serial 01PTESTSERIAL\n`.repeat(20_000));
  const { client } = await server(t, { PRINTER_TYPE: "bambu", BAMBU_SERIAL: "01PTESTSERIAL", BAMBU_TOKEN: access, BAMBU_MODEL: "p1s",
    BAMBU_NETWORK_CONFIG_DIR: bridgeDir, LAN_PASSWORD: "lanpass-4411", BAMBU_CLOUD_EMAIL: "owner@example.org" });
  const tool = (await client.listTools()).tools.find((entry) => entry.name === "counterpart_diagnostics");
  assert.deepEqual(tool?.outputSchema, JSON.parse(JSON.stringify(DIAGNOSTICS_OUTPUT_SCHEMA)));

  // A failed call with a secret argument: its error is recorded, the argument's value never returned.
  const failed = await client.callTool({ name: "counterpart_make_3mf", arguments: { parts: [], bambu_token: "argsecret-5566" } });
  assert.equal(failed.isError, true);

  const maxBytes = 200_000;
  const bundle = (await call(client, "counterpart_diagnostics", { max_bytes: maxBytes })).structuredContent;
  const { name, version } = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"));
  assert.deepEqual([bundle.package, bundle.version], [name, version]);
  const names = bundle.files.map((file) => file.name);
  assert.deepEqual(names, ["server.json", "printers.json", "settings.json", "slicer.json", "cad.json", "tool-errors.log", "server-stderr.log"]);
  // Other programs write the plug-in logs, and they can hold secrets this server cannot recognise.
  assert.ok(bundle.notes.some((note) => /fulu\) and native helper logs are not included/.test(note)), bundle.notes.join("\n"));
  assert.ok(names.every((file) => !path.isAbsolute(file) && !file.split("/").includes("..")));
  const size = bundle.files.reduce((sum, file) => sum + Buffer.byteLength(file.name) + Buffer.byteLength(file.content), 0) + bundle.notes.reduce((sum, note) => sum + Buffer.byteLength(note), 0);
  assert.ok(size <= maxBytes, `${size} > ${maxBytes}`);

  const text = JSON.stringify(bundle);
  for (const secret of [access, "cloudtoken-abc123", "tester@example.com", "cookie-xyz", "pluginkey-77", "lanpass-4411", "owner@example.org", "argsecret-5566"]) {
    assert.ok(!text.includes(secret), `${secret} leaked`);
  }
  const printers = JSON.parse(bundle.files.find((file) => file.name === "printers.json").content).printers;
  assert.deepEqual(printers.map((p) => [p.id, p.kind, p.serial, p.model, p.credentialSet, p.firmware]), [["01PTESTSERIAL", "bambu", "01PTESTSERIAL", "p1s", true, "unknown"]]);
  assert.equal(JSON.parse(bundle.files.find((file) => file.name === "settings.json").content).BAMBU_TOKEN, "[set]");
  assert.match(bundle.files.find((file) => file.name === "tool-errors.log").content, /counterpart_make_3mf: /);

  const other = (await call(client, "counterpart_diagnostics", { printer: "01POTHER" })).structuredContent;
  assert.deepEqual(JSON.parse(other.files.find((file) => file.name === "printers.json").content).printers, []);
  assert.ok(other.notes.some((note) => /No configured printer is 01POTHER/.test(note)));
  const mine = (await call(client, "counterpart_diagnostics", { printer: "127.0.0.1" })).structuredContent;
  assert.equal(JSON.parse(mine.files.find((file) => file.name === "printers.json").content).printers.length, 1);
  assert.equal((await client.callTool({ name: "counterpart_diagnostics", arguments: { max_bytes: 8_388_609 } })).isError, true);
});

test("counterpart_diagnostics says credentialSet from every place this server reads the access code, and never returns it", async (t) => {
  const code = "dummy-access-7731";
  const printer = { PRINTER_TYPE: "bambu", BAMBU_SERIAL: "01PTESTSERIAL", BAMBU_MODEL: "p1s" };
  const printers = (bundle) => JSON.parse(bundle.files.find((file) => file.name === "printers.json").content).printers;
  for (const [label, env, files] of [
    ["BAMBU_TOKEN in the environment", { BAMBU_TOKEN: code }, {}],
    ["BAMBU_TOKEN in .env", {}, { ".env": `BAMBU_TOKEN=${code}\n` }],
  ]) {
    const { client } = await server(t, { ...printer, ...env }, files);
    const bundle = (await call(client, "counterpart_diagnostics")).structuredContent;
    assert.deepEqual(printers(bundle).map((p) => p.credentialSet), [true], label);
    assert.ok(!JSON.stringify(bundle).includes(code), `${label}: the code leaked`);
  }
  // A name this server does not read: false, a note that names it, and its value still redacted.
  const { client } = await server(t, { ...printer, BAMBU_PRINTER_ACCESS_CODE: code });
  const bundle = (await call(client, "counterpart_diagnostics")).structuredContent;
  assert.deepEqual(printers(bundle).map((p) => p.credentialSet), [false]);
  assert.ok(bundle.notes.some((note) => /BAMBU_PRINTER_ACCESS_CODE is set, but this server reads the access code only from BAMBU_TOKEN/.test(note)), bundle.notes.join("\n"));
  assert.ok(!JSON.stringify(bundle).includes(code), "the unread code leaked");
});

test("counterpart_printer_info advertises counterpart_diagnostics", async (t) => {
  const { client } = await server(t, { PRINTER_TYPE: "bambu", BAMBU_SERIAL: "01PTESTSERIAL", BAMBU_TOKEN: "39af81c2", BAMBU_MODEL: "p1s", PRINTER_HOST: "127.0.0.1" });
  const info = (await call(client, "counterpart_printer_info")).structuredContent;
  assert.equal(info.capabilities.diagnostics, true);
});

test("Bambu progress reads Studio 2.9 text by printer, keeps warnings visible and falls back to the code", async (t) => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "studio-hms-"));
  const previous = process.env.BAMBU_STUDIO_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.BAMBU_STUDIO_CONFIG;
    else process.env.BAMBU_STUDIO_CONFIG = previous;
  });
  process.env.BAMBU_STUDIO_CONFIG = path.join(root, "BambuStudio.conf");
  const folder = path.join(root, "hms");
  for (const subdir of ["cloud", "local", ""]) {
    await fs.mkdir(path.join(folder, subdir), { recursive: true });
    await fs.writeFile(path.join(folder, subdir, "hms_en_22E.json"), JSON.stringify({ data: {
      device_hms: { en: [
        { ecode: "0500FFFF0003FF0A", intro: subdir || "legacy" },
        { ecode: "0500FFFF0003FF0B", intro: "" },
      ] },
      device_error: { en: [{ ecode: "0ABCFE01", intro: "print problem" }] },
    } }));
  }
  const { BambuImplementation } = await import("../dist/printers/bambu.js");
  const bambu = new BambuImplementation();
  bambu.flightRecords.sample = async () => {};
  bambu.getStatus = async () => ({ connected: true, raw: { gcode_state: "FAILED", print_error: 0x0abcfe01,
    hms: [{ attr: 0x0500ffff, code: 0x0003ff0a }, { attr: 0x0500ffff, code: 0x0003ff0b }] } });
  const service = new CounterpartService(() => bambu, axios.create(), { name: "test", version: "0" });
  const read = async (serial = "22ETEST") => (await service.printProgress({
    type: "bambu", host: "192.0.2.1", port: "8883", apiKey: serial + ":test",
  })).problems;
  for (const source of ["cloud", "local", "legacy"]) {
    const problems = await read();
    assert.equal(problems[0].message, "print problem");
    assert.equal(problems[1].message, source);
    assert.equal(problems[1].severity, "warning");
    assert.equal(problems[2].message, "HMS 0500_FFFF_0003_FF0B");
    assert.equal((await read("030TEST"))[1].message, "HMS 0500_FFFF_0003_FF0A");
    if (source !== "legacy") await fs.rm(path.join(folder, source, "hms_en_22E.json"));
  }
});

test("Bambu progress reads missing HMS text from the selected Studio installation before its first GUI launch", async (t) => {
  // Fixture text, not Bambu's. A CLI-only Studio ships its own hms tables beside its profiles.
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "studio-bundled-hms-"));
  const resources = path.join(root, "BambuStudio.app", "Contents", "Resources");
  await fs.mkdir(path.join(resources, "hms"), { recursive: true });
  await fs.mkdir(path.join(resources, "profiles", "BBL", "machine"), { recursive: true });
  const table = text => JSON.stringify({ data: { device_hms: { en: [{ ecode: "0500FFFF0003FF0C", intro: text }] } } });
  await fs.writeFile(path.join(resources, "hms", "hms_en_22E.json"), table("Fixture: bundled table text."));
  await fs.writeFile(path.join(resources, "hms", "hms_en_31B.json"), table("Other model."));
  const env = { BAMBU_STUDIO_CONFIG: path.join(root, "never-opened", "BambuStudio.conf"),
    SLICER_TYPE: "bambustudio", SLICER_PATH: path.join(resources, "..", "MacOS", "BambuStudio"), BAMBU_PROFILES_ROOT: "" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const { BambuImplementation } = await import("../dist/printers/bambu.js");
  const bambu = new BambuImplementation();
  bambu.flightRecords.sample = async () => {};
  bambu.getStatus = async () => ({ connected: true, raw: { gcode_state: "RUNNING", hms: [{ attr: 0x0500ffff, code: 0x0003ff0c }] } });
  const service = new CounterpartService(() => bambu, axios.create(), { name: "test", version: "0" });
  const read = async () => (await service.printProgress({ type: "bambu", host: "192.0.2.1", port: "8883", apiKey: "22ETEST:test" })).problems[0];
  assert.equal((await read()).message, "Fixture: bundled table text.");
  // Empty text never borrows another model's message, and another slicer type never reads Studio's tree.
  await fs.writeFile(path.join(resources, "hms", "hms_en_22E.json"), table(""));
  assert.equal((await read()).message, "HMS 0500_FFFF_0003_FF0C");
  await fs.writeFile(path.join(resources, "hms", "hms_en_22E.json"), table("Fixture: bundled table text."));
  process.env.SLICER_TYPE = "orcaslicer";
  assert.equal((await read()).message, "HMS 0500_FFFF_0003_FF0C");
  // A selected path without a profile tree is ignored, not an error.
  process.env.SLICER_TYPE = "bambustudio";
  process.env.SLICER_PATH = path.join(root, "missing", "bambu-studio");
  assert.equal((await read()).message, "HMS 0500_FFFF_0003_FF0C");
});

test("configuration-only printer info skips the network, even when a printer is reachable (#815)", async t => {
  const printer = await mock(t, [["/api/v1/info", 200, { name: "MK4", serial: "SN123" }]]);
  const { client } = await server(t, { PRINTER_TYPE: "prusa", PRINTER_PORT: printer.port });
  const info = (await call(client, "counterpart_printer_info", { configured_only: true })).structuredContent;
  assert.equal(info.live, false);
  assert.equal(info.capabilities.diagnostics, true);
  assert.equal(info.capabilities.partMeshes, true);
  assert.equal(info.capabilities.cameraStream, false);
  const configured = await server(t, { PRINTER_TYPE: "prusa", PRINTER_PORT: printer.port,
    PRINTER_CAMERA_SNAPSHOT_URL: "http://127.0.0.1:" + printer.port + "/still" });
  const withCamera = (await call(configured.client, "counterpart_printer_info", { configured_only: true })).structuredContent;
  assert.equal(withCamera.capabilities.cameraStream, await cameraNativeAvailable());
  assert.deepEqual(printer.requests, []);
  const live = (await call(client, "counterpart_printer_info")).structuredContent;
  assert.equal(live.live, true);
  assert.equal(live.printer.name, "MK4");
});

test("a failed Bambu connection never becomes live printer info", async () => {
  const { BambuImplementation } = await import("../dist/printers/bambu.js");
  const bambu = new BambuImplementation();
  let requests = 0;
  bambu.getStatus = async () => { requests++; return { connected: false, status: "error" }; };
  const service = new CounterpartService(() => bambu, axios.create(), { name: "test", version: "0" });
  const target = { type: "bambu", host: "192.0.2.1", port: "8883", apiKey: "030TEST:DUMMY" };
  assert.equal((await service.printerInfo(target, true)).live, false);
  assert.equal(requests, 0);
  const info = await service.printerInfo(target);
  assert.equal(info.live, false);
  assert.equal(info.printer.serial, "030TEST");
  assert.equal(requests, 1);
});

test("the pinned Bambu Studio message is available without any local Studio installation", async () => {
  const { studioMessage } = await import("../dist/studio-hms-text.js");
  assert.match(studioMessage("error", "0500C010", "20PTEST"), /external storage|USB flash drive/i);
});

test("failed authentication or a proxy failure never becomes a live printer", async t => {
  let code = 401;
  const printer = await mock(t, [["/api/settings", () => [code, {}]], ["/api/v1/info", () => [code, {}]]]);
  const { client } = await server(t, { PRINTER_TYPE: "octoprint", PRINTER_PORT: printer.port,
    PRINTER_CAMERA_SNAPSHOT_URL: "http://127.0.0.1:" + printer.port + "/still" });
  for (code of [401, 403, 502, 503, 504]) for (const type of ["octoprint", "prusa"]) {
    const info = (await call(client, "counterpart_printer_info", { type, port: printer.port })).structuredContent;
    assert.equal(info.live, false, type + " " + code);
    assert.equal(info.capabilities.cameraStream, await cameraNativeAvailable());
  }
  assert.equal(printer.requests.some(request => request.url === "/still"), false);
});

test("both configured and live status-only printers suppress actions from a previous model (#892)", async t => {
  const previous = process.env.BAMBU_MODEL;
  t.after(() => { if (previous === undefined) delete process.env.BAMBU_MODEL; else process.env.BAMBU_MODEL = previous; });
  const bambu = Object.create((await import("../dist/printers/bambu.js")).BambuImplementation.prototype);
  const service = new CounterpartService(() => bambu, axios.create(), {name:"test",version:"1"});
  const check = (info, name) => {
    const {printer, capabilities: c} = info;
    assert.equal(printer.displayName, "Bambu Lab " + name);
    assert.equal(printer.model, name);
    assert.deepEqual([c.print3mf, c.gcode, c.resume, c.pause, c.filaments], [false, false, false, false, "none"]);
    assert.deepEqual([c.cancel, c.progress, c.layers], [true, true, true]);
    assert.deepEqual(c.slicing, {supports: false, copies: false, orient: false});
  };
  for (const [serial, model, name] of [["331TEST", "p1s", "P3C"], ["331TEST", "h2c", "P3C"], ["", "N11", "P3C"], ["", "Bambu Lab P3C", "P3C"]]) {
    process.env.BAMBU_MODEL = "p3c";
    const other = await service.printerInfo({type:"bambu", host:"127.0.0.2", port:"8883", apiKey:"01POTHER:fixture"}, true);
    assert.equal(other.printer.displayName, "Bambu Lab P1S");
    assert.equal(other.capabilities.print3mf, true);
    const h3cOther = await service.printerInfo({type:"bambu", host:"127.0.0.3", port:"8883", apiKey:"32XOTHER:fixture", bambuModel:"h3c"}, true);
    assert.equal(h3cOther.printer.displayName, "Bambu Lab H3C");
    assert.equal(h3cOther.capabilities.print3mf, true);
    const target = {type:"bambu", host:"127.0.0.1", port:"8883", bambuModel:model, apiKey:(serial || "ZZZTEST") + ":fixture"};
    let calls = 0;
    bambu.getStatus = async () => { calls++; return {connected:true,status:"IDLE",model:name,serial:serial || "ZZZTEST"}; };
    const config = await service.printerInfo(target, true);
    assert.equal(calls, 0);
    assert.equal(config.live, false);
    check(config, name);
    const live = await service.printerInfo(target);
    assert.notEqual(live.live, false);
    assert.equal(calls, 1);
    check(live, name);
    assert.equal((await service.printerFeed(target, "p1s")).known, false);
    await assert.rejects(service.bambuFilaments(target), /feeds are unavailable/);
  }
});
