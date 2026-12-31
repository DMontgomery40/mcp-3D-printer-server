import {trackedMkdtempSync} from './support/temp.mjs';
// The Bambu print route over MCP: counterpart_print_route (ported from
// bambu-printer-mcp tests/counterpart.test.mjs) and print_3mf through FULU's
// authenticated LAN session, with tests/fixtures/fake-fulu-host.mjs as the
// bridge host and fresh printer state patched in. No printer is contacted.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(__dirname, "..", "dist", "index.js");
const FAKE_FULU_HOST = path.join(__dirname, "fixtures", "fake-fulu-host.mjs");
const shellQuoteArg = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

async function server(t, env = {}, { files = {}, preload } = {}) {
  const directory = trackedMkdtempSync(path.join(os.tmpdir(), "bambu-route-mcp-"));
  for (const [name, { text, mode }] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), text, { mode });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...(preload ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : []), SERVER_ENTRY],
    // The server's working directory holds the only .env it can read or write.
    cwd: directory,
    env: {
      PATH: process.env.PATH, HOME: path.join(directory, "home"), MCP_TRANSPORT: "stdio", PRINTER_TYPE: "bambu", PRINTER_HOST: "192.0.2.10",
      BAMBU_SERIAL: "01PTESTSERIAL", BAMBU_TOKEN: "printer-secret-never-returned", BAMBU_MODEL: "p1s", BAMBU_STUDIO_CONFIG: "",
      ...env,
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "bambu-route-tests", version: "1" });
  t.after(async () => { await client.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await client.connect(transport);
  await client.listTools();
  return { client, directory };
}

const route = async (client, args = {}) => JSON.parse((await client.callTool({ name: "counterpart_print_route", arguments: args })).content[0].text);

const WITH_BRIDGE = { BAMBU_NETWORK_BRIDGE_COMMAND: "/usr/bin/true" };

test("counterpart_print_route reads the route and changes it in the running server and its .env", async (t) => {
  const dotenv = "# printer\nBAMBU_SERIAL=01PTESTSERIAL\nBAMBU_DEFAULT_CONNECTION_MODE=bambu_network\nBAMBU_DEFAULT_CONNECTION_TYPE=lan\nBAMBU_REQUIRE_X=1\n";
  const { client, directory } = await server(t, WITH_BRIDGE, { files: { ".env": { text: dotenv, mode: 0o600 } } });
  const read = await route(client);
  assert.deepEqual([read.route, read.mode, read.type, read.savedTo], ["lan", "bambu_network", "lan", null]);
  assert.deepEqual(read.choices, ["lan", "cloud", "developer"]);
  assert.deepEqual(read.options.map(option => [option.id, option.label, option.available]),
    [["lan", "Local network", true], ["cloud", "Bambu Cloud", true], ["developer", "Local network, Developer Mode", true], ["open_bamboo_networking", "Open Bamboo Networking", false]]);
  assert.match(read.options[0].controls, /authenticated connection.*Pause, Resume and Stop/);

  const cloud = await route(client, { route: "cloud" });
  assert.deepEqual([cloud.route, cloud.mode, cloud.type], ["cloud", "bambu_network", "cloud"]);
  const file = path.join(fs.realpathSync(directory), ".env");
  assert.equal(fs.realpathSync(cloud.savedTo), file);
  assert.equal(fs.readFileSync(file, "utf8"), dotenv.replace("CONNECTION_TYPE=lan", "CONNECTION_TYPE=cloud"), "only the route line changes");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the file keeps its permissions");
  assert.equal((await route(client)).route, "cloud", "the running server uses the new route");

  // Developer Mode is the direct LAN route; choosing the local network again goes back through FULU.
  const developer = await route(client, { route: "developer" });
  assert.deepEqual([developer.route, developer.mode, developer.type], ["developer", "lan_mqtt_ftps", "lan"]);
  assert.match(fs.readFileSync(file, "utf8"), /BAMBU_DEFAULT_CONNECTION_MODE=lan_mqtt_ftps\nBAMBU_DEFAULT_CONNECTION_TYPE=lan/);
  assert.equal((await route(client, { route: "lan" })).mode, "bambu_network");
  assert.equal(fs.readFileSync(file, "utf8"), dotenv);
});

test("counterpart_print_route without FULU's bridge: only Developer Mode can be chosen, and no .env is created", async (t) => {
  // No FULU install to discover either, whatever this machine has.
  const { client, directory } = await server(t, { BAMBU_DEFAULT_CONNECTION_MODE: "lan_mqtt_ftps", SLICER_PATH: "/nonexistent/OrcaSlicer" });
  const read = await route(client);
  assert.deepEqual([read.route, read.mode, read.type], ["developer", "lan_mqtt_ftps", "lan"]);
  assert.deepEqual(read.choices, ["developer"]);
  for (const unavailable of ["cloud", "lan"]) {
    const refused = await client.callTool({ name: "counterpart_print_route", arguments: { route: unavailable } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /isn't available here.*BAMBU_NETWORK_BRIDGE_COMMAND/);
  }
  assert.equal((await route(client)).mode, "lan_mqtt_ftps", "a refused change keeps the route");
  assert.equal(fs.existsSync(path.join(directory, ".env")), false);
  const refused = await client.callTool({ name: "counterpart_print_route", arguments: { route: "wifi" } });
  assert.equal(refused.isError, true);
});

test("bambu-printer-mcp's native and Bambu Connect routes are refused, not sent over another connection", async (t) => {
  const preload = `import { BambuImplementation } from ${JSON.stringify(new URL("../dist/printers/bambu.js", import.meta.url).href)};
    BambuImplementation.prototype.getPrinter = async () => { throw new Error("Legacy MQTT must not be used"); };`;
  const { client } = await server(t, {}, { preload });
  for (const mode of ["bambu_native", "bambu_connect"]) {
    const result = await client.callTool({ name: "pause_print", arguments: { connection_mode: mode } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, new RegExp(`${mode} is not available in mcp-3D-printer-server`));
  }
});

async function twoFilamentProject(directory, plates = 1) {
  const file = path.join(directory, "two.3mf");
  const zip = new JSZip();
  // Only the last plate carries G-code, so printing any other plate cannot pass inspection.
  const plate = plates;
  zip.file("3D/3dmodel.model", '<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices/><triangles/></mesh></object></resources><build><item objectid="1"/></build></model>');
  zip.file(`Metadata/plate_${plate}.gcode`, "; printer_model = Bambu Lab P1S\n; nozzle_diameter = 0.4\n; filament_type = PLA;PETG\n; filament_colour = #FFFFFF;#000000\n; curr_bed_type = Textured PEI Plate\nM104 S240\nM140 S70\nG1 X10 Y10 Z1\n");
  zip.file(`Metadata/plate_${plate}.json`, JSON.stringify({ filament_ids: [1] }));
  zip.file("Metadata/project_settings.config", JSON.stringify({ printer_model: "p1s", nozzle_diameter: ["0.4"], filament_type: ["PLA", "PETG"], filament_colour: ["#FFFFFF", "#000000"], filament_ids: ["GFL99", "GFG99"], curr_bed_type: "Textured PEI Plate" }));
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
  return file;
}

// ams_slots names the used filament's tray; a project-level ams_mapping with a tray for the unused filament 1 is sent
// as Bambu Studio sends it, -1 there (SelectMachine.cpp:1463-1500).
for (const plateIndex of [0, 1]) for (const ams of [{ ams_slots: [3] }, { ams_mapping: [1, 3] }]) test(`print_3mf on FULU's LAN route sends the checked job for plate ${plateIndex + 1} with Bambu Studio's AMS fields (${Object.keys(ams)[0]}), never plain MQTT`, { timeout: 120_000 }, async (t) => {
  const work = trackedMkdtempSync(path.join(os.tmpdir(), "fulu-print-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const log = path.join(work, "host.jsonl");
  const preload = `import { BambuImplementation } from ${JSON.stringify(new URL("../dist/printers/bambu.js", import.meta.url).href)};
    BambuImplementation.prototype.getPrinter = async () => { throw new Error("Legacy MQTT must not be used"); };
    BambuImplementation.prototype.getSafetyStatus = async () => ({ connected: true, model: "p1s", status: "IDLE", serial: "01PTESTSERIAL",
      raw: { model: "p1s", gcode_state: "IDLE", nozzle_diameter: "0.4", print_error: 0, hms: [],
        ams: { ams: [{ id: "0", tray: [{ id: "0", tray_type: "PLA" }, { id: "1", tray_type: "PLA" }, { id: "2", tray_type: "PLA" }, { id: "3", tray_type: "PETG", tray_color: "000000FF" }] }] } },
      observation: { source: "mqtt", receivedAt: Date.now(), requestedAt: Date.now() - 1, identitySource: "report" } });`;
  const { client } = await server(t, {
    BAMBU_NETWORK_BRIDGE_COMMAND: `${shellQuoteArg(process.execPath)} ${shellQuoteArg(FAKE_FULU_HOST)}`,
    BAMBU_NETWORK_CONFIG_DIR: path.join(work, "config"), PJARCZAK_BAMBU_PLUGIN_DIR: path.join(work, "plugins"), FAKE_FULU_LOG: log,
    BAMBU_DEFAULT_CONNECTION_MODE: "bambu_network", BAMBU_DEFAULT_CONNECTION_TYPE: "lan",
  }, { preload });
  // Codex review on #52: the FULU route used to inspect and dispatch plate 1 whatever plate_index said.
  const file = await twoFilamentProject(work, plateIndex + 1);
  const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file, ...ams, use_ams: true, plate_index: plateIndex } }, undefined, { timeout: 110_000 });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  const printed = JSON.parse(result.content[0].text);
  assert.equal(printed.bridgeMethod, "net.start_local_print");
  assert.match(printed.printerJobName, /^checked-[a-f0-9-]+-two$/);
  assert.deepEqual(printed.amsMapping, [-1, 3]);
  assert.equal(printed.params.password, "[redacted]");
  assert.doesNotMatch(result.content[0].text, /printer-secret-never-returned/);

  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.method);
  const methods = calls.map((entry) => entry.method);
  const print = calls.filter((entry) => entry.method === "net.start_local_print").at(-1);
  assert.ok(methods.indexOf("net.connect_printer") < methods.indexOf("net.start_local_print"), "the plug-in's own LAN session opens first");
  const params = print.payload.params;
  assert.equal(params.task_name, printed.printerJobName);
  assert.equal(params.task_use_ams, true);
  assert.equal(params.ams_mapping, "[-1,3]");
  assert.equal(params.ams_mapping2, JSON.stringify([{ ams_id: 255, slot_id: 255 }, { ams_id: 0, slot_id: 3 }]));
  assert.deepEqual(JSON.parse(params.ams_mapping_info), [
    { ams: -1, targetColor: "", filamentId: "", filamentType: "" },
    { ams: 3, targetColor: "000000FF", filamentId: "GFG99", filamentType: "PETG", sourceColor: "#000000FF" },
  ]);
  assert.equal(params.connection_type, "lan");
  assert.equal(params.plate_index, plateIndex + 1);
});

test("print_3mf on FULU's route still refuses a tray of the wrong material before the bridge starts", async (t) => {
  const work = trackedMkdtempSync(path.join(os.tmpdir(), "fulu-refuse-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const log = path.join(work, "host.jsonl");
  const preload = `import { BambuImplementation } from ${JSON.stringify(new URL("../dist/printers/bambu.js", import.meta.url).href)};
    BambuImplementation.prototype.getSafetyStatus = async () => ({ connected: true, model: "p1s", status: "IDLE", serial: "01PTESTSERIAL",
      raw: { model: "p1s", gcode_state: "IDLE", nozzle_diameter: "0.4", print_error: 0, hms: [], ams: { ams: [{ id: "0", tray: [{ id: "0", tray_type: "PLA" }] }] } },
      observation: { source: "mqtt", receivedAt: Date.now(), requestedAt: Date.now() - 1, identitySource: "report" } });`;
  const { client } = await server(t, {
    BAMBU_NETWORK_BRIDGE_COMMAND: `${shellQuoteArg(process.execPath)} ${shellQuoteArg(FAKE_FULU_HOST)}`,
    BAMBU_NETWORK_CONFIG_DIR: path.join(work, "config"), FAKE_FULU_LOG: log,
  }, { preload });
  const file = await twoFilamentProject(work);
  const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file, ams_slots: [0], connection_mode: "bambu_network", connection_type: "lan" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /PETG|PLA|material/i);
  assert.equal(fs.existsSync(log), false, "the bridge host never started");
});

test("print_3mf refuses a pre-sliced file missing requested layer pauses before dispatch", async t => {
  const { client, directory } = await server(t);
  const zip = new JSZip();
  zip.file('Metadata/plate_1.gcode', '; Z_HEIGHT: 0.2\nG1\n; Z_HEIGHT: 0.4\nG1\n; Z_HEIGHT: 0.6\nG1\n');
  const file = path.join(directory, 'missing-pause.3mf');
  fs.writeFileSync(file, await zip.generateAsync({type: 'nodebuffer'}));
  const reply = await client.callTool({name: 'print_3mf', arguments: {three_mf_path: file, bambu_model: 'p1s', pause_at_layers: [3]}});
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /already sliced without a pause before layer 3/);
});

test("print_3mf checks requested pauses on the plate it prints, not plate 1", async t => {
  // Codex review on #52: plate 1's pause used to satisfy a request to print plate 2.
  const { client, directory } = await server(t);
  const zip = new JSZip();
  const layers = '; Z_HEIGHT: 0.2\nG1\n; Z_HEIGHT: 0.4\nG1\n; Z_HEIGHT: 0.6\n';
  zip.file('Metadata/plate_1.gcode', layers + '; PAUSE_PRINTING\nG1\n');
  zip.file('Metadata/plate_2.gcode', layers + 'G1\n');
  const file = path.join(directory, 'two-plates.3mf');
  fs.writeFileSync(file, await zip.generateAsync({type: 'nodebuffer'}));
  const reply = await client.callTool({name: 'print_3mf', arguments: {three_mf_path: file, bambu_model: 'p1s', pause_at_layers: [3], plate_index: 1}});
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /already sliced without a pause before layer 3/);
});

for(const changedAt of [2,3]) test(`FULU print rechecks the terminal job before dispatch (read ${changedAt})`,async t=>{
  const work=trackedMkdtempSync(path.join(os.tmpdir(),'fulu-terminal-'));
  t.after(()=>fs.rmSync(work,{recursive:true,force:true}));
  const log=path.join(work,'host.jsonl');
  const preload=`import { BambuImplementation } from ${JSON.stringify(new URL('../dist/printers/bambu.js',import.meta.url).href)};
    let reads=0;
    BambuImplementation.prototype.getSafetyStatus=async()=>({connected:true,model:'p1s',serial:'01PTESTSERIAL',
      raw:{model:'p1s',gcode_state:'FINISH',subtask_name:++reads>=${changedAt}?'changed':'previous',print_error:0,hms:[],nozzle_diameter:'0.4',ams:{ams:[{id:'0',tray:[{id:'3',tray_type:'PETG'}]}]}},
      observation:{source:'mqtt',requestedAt:Date.now()-1,receivedAt:Date.now(),identitySource:'report'}});`;
  const {client}=await server(t,{BAMBU_NETWORK_BRIDGE_COMMAND:`${shellQuoteArg(process.execPath)} ${shellQuoteArg(FAKE_FULU_HOST)}`,
    BAMBU_NETWORK_CONFIG_DIR:path.join(work,'config'),PJARCZAK_BAMBU_PLUGIN_DIR:path.join(work,'plugins'),FAKE_FULU_LOG:log},{preload});
  const file=await twoFilamentProject(work);
  const result=await client.callTool({name:'print_3mf',arguments:{three_mf_path:file,ams_slots:[3],use_ams:true,connection_mode:'bambu_network',connection_type:'lan'}});
  assert.equal(result.isError,true);
  assert.match(result.content[0].text,/job changed/i);
  const calls=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse):[];
  assert.equal(calls.some(call=>['net.start_local_print','net.start_local_print_with_record','net.start_print'].includes(call.method)),false);
});

test("a monitoring connection preserves emergency pause and does not label another P1S as an H3C", async t => {
  const preload = `import { BambuImplementation } from ${JSON.stringify(new URL("../dist/printers/bambu.js", import.meta.url).href)};
    BambuImplementation.prototype.getPrinter = async () => { throw new Error("No real connection expected"); };
    BambuImplementation.prototype.pauseJob = async () => ({status:"success", action:"pause", message:"Test pause."});`;
  const { client } = await server(t, {BAMBU_SERIAL:"32XTEST", BAMBU_MODEL:"h3c"}, {preload});
  const paused = await client.callTool({name:"pause_print", arguments:{}});
  assert.equal(paused.structuredContent?.action, "pause", JSON.stringify(paused));
  const other = await client.callTool({name:"counterpart_printer_info", arguments:{
    configured_only:true, host:"192.0.2.11", bambu_serial:"01POTHER", bambu_token:"other-test-token",
  }});
  assert.equal(other.structuredContent?.printer.displayName, "Bambu Lab P1S", JSON.stringify(other));
  assert.equal(other.structuredContent.capabilities.print3mf, true);
});

test("FULU bridge result -26 returns structured printer-command-rejected refusal through print_3mf", async t => {
  const work = trackedMkdtempSync(path.join(os.tmpdir(), "fulu-signed-26-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const log = path.join(work, "host.jsonl");
  const preload = `import { BambuImplementation } from ${JSON.stringify(new URL("../dist/printers/bambu.js", import.meta.url).href)};
    BambuImplementation.prototype.getSafetyStatus = async () => ({ connected: true, model: "p1s", serial: "01PTESTSERIAL",
      raw: { model: "p1s", gcode_state: "IDLE", print_error: 0, hms: [], nozzle_diameter: "0.4", sdcard: true, ams: { ams: [{ id: "0", tray: [{ id: "3", tray_type: "PETG" }] }] } },
      observation: { source: "mqtt", requestedAt: Date.now() - 1, receivedAt: Date.now(), identitySource: "report" } });`;
  const { client } = await server(t, {
    BAMBU_NETWORK_BRIDGE_COMMAND: `${shellQuoteArg(process.execPath)} ${shellQuoteArg(FAKE_FULU_HOST)}`,
    BAMBU_NETWORK_CONFIG_DIR: path.join(work, "config"),
    PJARCZAK_BAMBU_PLUGIN_DIR: path.join(work, "plugins"),
    FAKE_FULU_LOG: log,
    FAKE_FULU_LOGGED_IN: "1",
    FAKE_FULU_WITH_RECORD_RESULT: "-26",
  }, { preload });
  const file = await twoFilamentProject(work);
  const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file, ams_slots: [3], use_ams: true, connection_mode: "bambu_network", connection_type: "cloud" } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, "printer-command-rejected");
  assert.equal(result.structuredContent.printOutcome, "rejected");
  assert.match(result.content[0].text, /BAMBU_NETWORK_SIGNED_ERROR/);
});
