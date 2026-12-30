// counterpart_design_context (ported from bambu-printer-mcp): design facts from configuration and, when asked, one
// bounded live read. Bambu reads are stubbed on the implementation; other printer types answer from loopback HTTP
// mocks; the MCP tests run the built server over stdio, so the SDK validates structuredContent against the declared
// outputSchema. No printer is contacted.
import { trackedMkdtemp } from "./support/temp.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { CounterpartService } from "../dist/counterpart/service.js";
import { BambuImplementation } from "../dist/printers/bambu.js";
import { DESIGN_CONTEXT_OUTPUT_SCHEMA } from "../dist/counterpart/design-context.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRETS = /01PFIXTURE|094FIXTURE|dummy-token|192\.0\.2\.|127\.0\.0\.1|KEY-SECRET|resources\/profiles|gcode_file|subtask/;

/** A CounterpartService over a Bambu implementation whose fresh read returns `report` (a function may vary it). */
function bambuService(report) {
  const bambu = new BambuImplementation();
  const reads = [];
  bambu.getSafetyStatus = async (host, serial, token) => {
    reads.push([host, serial, token]);
    return typeof report === "function" ? report() : report;
  };
  bambu.getStatus = async () => { throw new Error("design context must not use the cached display report"); };
  const service = new CounterpartService(() => bambu, {}, { name: "test", version: "0" });
  return { service, reads };
}

const target = (model, serial = "01PFIXTURE") => ({ type: "bambu", host: "192.0.2.10", port: "8883", apiKey: `${serial}:dummy-token`, bambuModel: model });

function p1sReport(overrides = {}) {
  return {
    connected: true, model: "P1S", status: "IDLE",
    raw: {
      gcode_file: "/private/job.3mf", subtask_name: "secret job", nozzle_diameter: "0.4", nozzle_type: "hardened_steel",
      ams: { ams_exist_bits: "1", tray_now: "255", ams: [{ id: "0", tray: [
        { id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "FF0000FF" },
        { id: "1", state: 0 },
        { id: "2", state: 11, tray_info_idx: "GFG99", tray_type: "PETG", tray_sub_brands: "PETG HF", tray_color: "00FF00FF" },
        { id: "3", state: 0 },
      ] }] },
      vt_tray: { id: "254", tray_type: "TPU", tray_info_idx: "GFU99", tray_color: "0000FFFF" },
    },
    observation: { source: "mqtt", requestedAt: Date.now() - 200, receivedAt: Date.now() - 100, identitySource: "report" },
    ...overrides,
  };
}

test("configured-only Bambu design context gives the configured model's limits and an unknown inventory without a read", async () => {
  const { service, reads } = bambuService(p1sReport());
  const result = await service.designContext(target("p1s"), true);
  assert.deepEqual(result, { contract: "counterpart/1", model: "p1s", inventory: "unknown", volumeMm: [256, 256, 256], maxC: { nozzle: 300, bed: 100, chamber: 0 }, slicing: { mixedNozzleDiameters: false } });
  assert.deepEqual(reads, []);
  // A serial's prefix names the model when none is configured; a status-only printer is named and never read.
  assert.equal((await service.designContext(target(undefined, "030FIXTURE"), true)).model, "a1mini");
  assert.deepEqual((await service.designContext(target(undefined, "030FIXTURE"), true)).volumeMm, [180, 180, 180]);
  const h3cConfigured = await service.designContext(target("", "32XFIXTURE"), true);
  assert.deepEqual(h3cConfigured, {
    contract: "counterpart/1",
    model: "h3c",
    inventory: "unknown",
    volumeMm: [330, 320, 325],
    maxC: { nozzle: 350, bed: 120, chamber: 65 },
    slicing: { mixedNozzleDiameters: false, sameFlowRequired: true, mixedAmsAndExternal: true },
  });
  const p3c = await service.designContext(target("P3C", "331FIXTURE"), false);
  assert.deepEqual(p3c, { contract: "counterpart/1", model: "P3C", inventory: "unknown" });
  assert.deepEqual(reads, [], "configured_only H3C and status-only P3C are not read");
});

test("a fresh Bambu report adds nozzles, feed capacity and loaded spools without serials, hosts, paths or job details", async () => {
  const { service, reads } = bambuService(p1sReport());
  const result = await service.designContext(target("p1s"));
  assert.equal(reads.length, 1);
  assert.equal(result.inventory, "reported");
  assert.ok(Math.abs(Date.parse(result.observedAt) - Date.now()) < 5_000);
  assert.equal(result.amsSlots, 4);
  assert.equal(result.externalHolders, 1);
  assert.deepEqual(result.tools, [{ id: 0, diameterMm: 0.4, type: "hardenedsteel", flow: "standard" }]);
  assert.deepEqual(result.loaded.map(({ slot, feed, label, material, colour }) => [slot, feed, label, material, colour]),
    [[0, "ams", "A1", "PLA", "#FF0000"], [2, "ams", "A3", "PETG", "#00FF00"], [254, "external", "External", "TPU", "#0000FF"]]);
  assert.equal(result.loaded[1].name, "PETG HF");
  assert.deepEqual(result.loaded.map(t=>t.filamentId),["GFL99","GFG99","GFU99"]);
  assert.doesNotMatch(JSON.stringify(result), SECRETS);
});

test("a stale, mismatched, failed or late Bambu read keeps the configured limits and leaves the inventory unknown", async t => {
  const configured = { contract: "counterpart/1", model: "p1s", inventory: "unknown", volumeMm: [256, 256, 256], maxC: { nozzle: 300, bed: 100, chamber: 0 }, slicing: { mixedNozzleDiameters: false } };
  const stale = p1sReport();
  stale.observation = { ...stale.observation, receivedAt: Date.now() - 31_000 };
  const future = p1sReport();
  future.observation = { ...future.observation, receivedAt: Date.now() + 60_000 };
  for (const [report, reason] of [
    [stale, "older than 30 s"], [future, "from the future"],
    [p1sReport({ model: "X1C" }), "another model"],
    [p1sReport({ observation: { source: "cache", receivedAt: Date.now() } }), "not a fresh MQTT report"],
    [p1sReport({ connected: false }), "disconnected"],
    [() => { throw new Error("offline"); }, "unreachable"],
  ]) {
    const { service } = bambuService(report);
    assert.deepEqual(await service.designContext(target("p1s")), configured, reason);
  }
  process.env.DESIGN_CONTEXT_LIVE_MS = "50";
  t.after(() => { delete process.env.DESIGN_CONTEXT_LIVE_MS; });
  const { service } = bambuService(() => new Promise(() => {}));
  const started = Date.now();
  assert.deepEqual(await service.designContext(target("p1s")), configured, "a printer that never answers");
  assert.ok(Date.now() - started < 2_000);
});

test("a dual-nozzle Bambu report lists both external holders, an AMS HT unit and both nozzles", async () => {
  const report = {
    connected: true, model: "H2D", status: "IDLE",
    raw: {
      device: { nozzle: { info: [{ id: 0, diameter: 0.4, type: "HS00", stat: 0 }, { id: 1, diameter: 0.6, type: "HH01", stat: 0 }] } },
      ams: { ams: [{ id: "128", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "FFFFFFFF" }] }] },
      vir_slot: [{ id: "255", tray_type: "PLA", tray_info_idx: "GFL99", tray_color: "000000FF" }, { id: "254", tray_type: "PETG", tray_info_idx: "GFG99", tray_color: "FFFF00FF" }],
    },
    observation: { source: "mqtt", requestedAt: Date.now(), receivedAt: Date.now(), identitySource: "report" },
  };
  const { service } = bambuService(report);
  const result = await service.designContext(target("h2d", "094FIXTURE"));
  assert.equal(result.inventory, "reported");
  assert.deepEqual(result.volumeMm, [350, 320, 325]);
  assert.deepEqual(result.slicing, { mixedNozzleDiameters: false }, "two nozzle diameters are reported, and a slice never mixes them");
  assert.equal(result.amsSlots, 1);
  assert.equal(result.externalHolders, 2);
  assert.deepEqual(result.tools, [{ id: 0, diameterMm: 0.4, type: "stainlesssteel", flow: "standard" }, { id: 1, diameterMm: 0.6, type: "hardenedsteel", flow: "highflow" }]);
  assert.deepEqual(result.loaded.map(({ slot, feed }) => [slot, feed]).sort((a, b) => a[0] - b[0]), [[128, "ams"], [254, "external"], [255, "external"]]);
  assert.doesNotMatch(JSON.stringify(result), SECRETS);
});

/** A loopback HTTP server answering routes from a table; records every request. */
async function mock(t, routes) {
  const requests = [];
  const http = createServer((req, res) => {
    requests.push(req.url);
    const route = routes.find(([match]) => req.url === match || req.url.startsWith(`${match}?`));
    if (!route) { res.writeHead(404, { "Content-Type": "application/json" }); return res.end("{}"); }
    res.writeHead(route[1], { "Content-Type": "application/json" });
    res.end(JSON.stringify(route[2]));
  });
  t.after(() => new Promise(resolve => http.close(resolve)));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return { port: String(http.address().port), requests };
}

async function server(t, env) {
  const temp = await trackedMkdtemp(path.join(os.tmpdir(), "design-context-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "dist", "index.js")],
    cwd: temp, // outside the repo, so a developer .env cannot change the configuration
    env: { PATH: process.env.PATH, HOME: path.join(temp, "home"), MCP_TRANSPORT: "stdio", TEMP_DIR: temp, PRINTER_HOST: "127.0.0.1", API_KEY: "KEY-SECRET", BAMBU_MODEL: "", ...env },
    stderr: "pipe",
  });
  transport.stderr?.resume();
  const client = new Client({ name: "design-context-tests", version: "1" });
  await client.connect(transport);
  t.after(() => client.close());
  const { tools } = await client.listTools(); // caches outputSchema validators
  return { client, tools };
}

async function context(client, args = {}) {
  const result = await client.callTool({ name: "counterpart_design_context", arguments: args });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.doesNotMatch(result.content[0].text, SECRETS);
  return result.structuredContent;
}

test("over MCP, Bambu design context is a read-only tool with its outputSchema and no printer traffic when configured_only", async t => {
  const { client, tools } = await server(t, { PRINTER_TYPE: "bambu", BAMBU_MODEL: "a1mini", BAMBU_SERIAL: "030FIXTURE", BAMBU_TOKEN: "dummy-token" });
  const tool = tools.find(entry => entry.name === "counterpart_design_context");
  assert.deepEqual(tool.outputSchema, JSON.parse(JSON.stringify(DESIGN_CONTEXT_OUTPUT_SCHEMA)));
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.properties.configured_only.type, "boolean");
  const result = await context(client, { configured_only: true });
  assert.deepEqual(result, { contract: "counterpart/1", model: "a1mini", inventory: "unknown", volumeMm: [180, 180, 180], maxC: { nozzle: 300, bed: 80, chamber: 0 }, slicing: { mixedNozzleDiameters: false } });
  const info = (await client.callTool({ name: "counterpart_printer_info", arguments: { configured_only: true } })).structuredContent;
  assert.equal(info.printer.model, result.model, "a client compares the two models");
});

test("OctoPrint design context reports its printer profile's volume, nozzle and model, and no spools it cannot see", async t => {
  const printer = await mock(t, [
    ["/api/printerprofiles", 200, { profiles: { _default: { id: "_default", name: "Workshop", model: "Prusa i3 MK3S", current: true, default: true,
      volume: { width: 250, depth: 210, height: 200, formFactor: "rectangular" }, extruder: { count: 1, nozzleDiameter: 0.4 } } } }],
    ["/api/settings", 200, { appearance: { name: "Workshop" } }],
  ]);
  const env = { PRINTER_TYPE: "octoprint", PRINTER_PORT: printer.port };
  const { client } = await server(t, env);
  assert.deepEqual(await context(client, { configured_only: true }), { contract: "counterpart/1", inventory: "unknown" });
  assert.deepEqual(printer.requests, [], "configured_only contacts nothing");
  assert.deepEqual(await context(client), { contract: "counterpart/1", model: "Prusa i3 MK3S", inventory: "unknown", volumeMm: [250, 210, 200], tools: [{ id: 0, diameterMm: 0.4 }] });
  // Heater limits only when the operator configured all three; this server's defaults are its own caps, not the printer's.
  const configured = await server(t, { ...env, PRINTER_MAX_NOZZLE_TEMP: "285", PRINTER_MAX_BED_TEMP: "110", PRINTER_MAX_CHAMBER_TEMP: "0" });
  assert.deepEqual((await context(configured.client, { configured_only: true })).maxC, { nozzle: 285, bed: 110, chamber: 0 });
  const partial = await server(t, { ...env, PRINTER_MAX_NOZZLE_TEMP: "285", PRINTER_MAX_BED_TEMP: "110" });
  assert.equal((await context(partial.client, { configured_only: true })).maxC, undefined);
  const invalid = await server(t, { ...env, PRINTER_MAX_NOZZLE_TEMP: "hot", PRINTER_MAX_BED_TEMP: "110", PRINTER_MAX_CHAMBER_TEMP: "0" });
  assert.equal((await context(invalid.client, { configured_only: true })).maxC, undefined);
});

test("a circular OctoPrint bed or an unreachable printer gives no volume, and the reply stays valid", async t => {
  const printer = await mock(t, [
    ["/api/printerprofiles", 200, { profiles: { delta: { id: "delta", model: "Delta", current: true,
      volume: { width: 200, depth: 200, height: 300, formFactor: "circular" }, extruder: { count: 2, nozzleDiameter: 0.4 } } } }],
  ]);
  const { client } = await server(t, { PRINTER_TYPE: "octoprint", PRINTER_PORT: printer.port });
  assert.deepEqual(await context(client), { contract: "counterpart/1", model: "Delta", inventory: "unknown" });
  const away = await server(t, { PRINTER_TYPE: "octoprint", PRINTER_HOST: "127.0.0.1", PRINTER_PORT: "9", DESIGN_CONTEXT_LIVE_MS: "500" });
  assert.deepEqual(await context(away.client), { contract: "counterpart/1", inventory: "unknown" });
});

test("Klipper design context reports the Spoolman spool and the configured nozzle diameter", async t => {
  const printer = await mock(t, [
    ["/printer/info", 200, { result: { hostname: "voron" } }],
    ["/printer/objects/query", 200, { result: { status: { configfile: { settings: { extruder: { nozzle_diameter: 0.6, max_temp: 300 } } } } } }],
    ["/server/spoolman/spool_id", 200, { result: { spool_id: 3 } }],
    ["/server/spoolman/proxy", 200, { result: { id: 3, filament: { material: "PETG", color_hex: "ff8800", name: "Orange PETG" } } }],
  ]);
  const { client } = await server(t, { PRINTER_TYPE: "klipper", PRINTER_PORT: printer.port });
  const result = await context(client);
  assert.equal(result.inventory, "reported");
  assert.ok(Math.abs(Date.parse(result.observedAt) - Date.now()) < 10_000);
  assert.deepEqual(result.tools, [{ id: 0, diameterMm: 0.6 }]);
  assert.equal(result.volumeMm, undefined, "axis travel is not a build volume");
  assert.equal(result.externalHolders, 1);
  assert.deepEqual(result.loaded, [{ slot: 254, feed: "external", label: "Spool", material: "PETG", name: "Orange PETG", colour: "#FF8800" }]);
  assert.equal(result.model, undefined, "a hostname is not a model");
});

test("Klipper without Spoolman, or Spoolman without a colour, reports an unknown or partial inventory", async t => {
  const without = await mock(t, [["/server/spoolman/spool_id", 404, { error: { code: 404 } }]]);
  const a = await server(t, { PRINTER_TYPE: "klipper", PRINTER_PORT: without.port });
  const unknown = await context(a.client);
  assert.equal(unknown.inventory, "unknown");
  assert.equal(unknown.loaded, undefined);
  assert.equal(unknown.observedAt, undefined);
  const plain = await mock(t, [
    ["/server/spoolman/spool_id", 200, { result: { spool_id: 4 } }],
    ["/server/spoolman/proxy", 200, { result: { id: 4, filament: { material: "PLA" } } }],
  ]);
  const b = await server(t, { PRINTER_TYPE: "klipper", PRINTER_PORT: plain.port });
  const partial = await context(b.client);
  assert.equal(partial.inventory, "partial");
  assert.deepEqual(partial.loaded, [{ slot: 254, feed: "external", label: "Spool", material: "PLA" }]);
});

test("H3C design context exposes external TPU285 holders and mixed AMS + external feed support", async () => {
  const { bambuDesignContext } = await import("../dist/counterpart/design-context.js");
  const raw = {
    ams: { ams_exist_bits: "1", ams: [{ id: "32", tray: Array.from({ length: 9 }, (_, i) => ({ id: String(i), state: 11 })) }] },
    device: {
      holder: { info2: 3 },
      nozzle: {
        exist: 0x1ff0000,
        hc: 511,
        info: Array.from({ length: 9 }, (_, n) => ({
          id: 16 + n, addr_id: n, snow: 8192 + n, diameter: "0.4", type: n === 7 ? "HT01" : "HS01", stat: 0,
        })).reverse(),
      },
    },
  };
  const trays = [
    { slot: 30, ams_id: 32, loaded: true, tray_type: "TPU", label: "AMS-3H 3", tray_color: "808080FF", spool_name: "TPU for AMS" },
    { slot: 248, ams_id: 248, loaded: true, tray_type: "TPU", label: "8-Ext", tray_color: "84C4E3FF", spool_name: "TPU 75A" },
  ];
  const ctx = bambuDesignContext("H3C", { raw, receivedAt: Date.now(), trays });
  assert.equal(ctx.model, "H3C");
  assert.equal(ctx.inventory, "reported");
  assert.equal(ctx.amsSlots, 9);
  assert.equal(ctx.externalHolders, 1);
  assert.deepEqual(ctx.slicing, { mixedNozzleDiameters: false, sameFlowRequired: true, mixedAmsAndExternal: true });
  assert.deepEqual(ctx.loaded.map(s => [s.slot, s.feed, s.material]), [[30, "ams", "TPU"], [248, "external", "TPU"]]);
  assert.equal(ctx.tools.find(t => t.dock === 8)?.flow, "tpu285");
  assert.equal(ctx.tools.find(t => t.dock === 8)?.slot, 248);

  const noTpuRaw = structuredClone(raw);
  noTpuRaw.device.nozzle.info[1].type = "HS01";
  const withoutTpu = bambuDesignContext("H3C", { raw: noTpuRaw, receivedAt: Date.now(), trays: [trays[0]] });
  assert.equal(withoutTpu.externalHolders, 0);
  assert.equal(withoutTpu.slicing.mixedAmsAndExternal, true);
});

test("CounterpartService.designContext reads live H3C rack inventory, TPU285 external holders and mixed AMS+external support", async () => {
  const h3cStatus = {
    connected: true,
    model: "H3C",
    status: "IDLE",
    raw: {
      ams: {
        ams_exist_bits: "1",
        tray_exist_bits: "1ff0000000",
        ams: [{
          id: "32",
          tray: Array.from({ length: 9 }, (_, i) => ({
            id: String(i), state: 11, tray_type: i === 2 ? "TPU" : "PLA",
            tray_info_idx: i === 2 ? "GFU01" : "GFA00", tray_color: i === 2 ? "808080FF" : "FFFFFFFF",
          })),
        }],
      },
      vir_slot: [
        { id: "248", tray_type: "TPU", tray_info_idx: "GFU02", tray_color: "84C4E3FF" },
        { id: "255", tray_type: "TPU", tray_info_idx: "GFU02", tray_color: "FF0000FF" },
      ],
      device: {
        holder: { info2: 3 },
        nozzle: {
          exist: 0x1ff0000,
          hc: 511,
          info: Array.from({ length: 9 }, (_, n) => ({
            id: 16 + n, addr_id: n, snow: 8192 + n, diameter: "0.4", type: n === 7 ? "HT01" : "HS01", stat: 0,
          })).reverse(),
        },
      },
    },
    observation: { source: "mqtt", requestedAt: Date.now() - 200, receivedAt: Date.now() - 100, identitySource: "report" },
  };
  const { service, reads } = bambuService(h3cStatus);
  const ctx = await service.designContext(target("", "32XFIXTURE"), false);
  assert.equal(reads.length, 1);
  assert.equal(ctx.model, "H3C");
  assert.equal(ctx.inventory, "reported");
  assert.equal(ctx.amsSlots, 9);
  assert.equal(ctx.externalHolders, 1);
  assert.deepEqual(ctx.slicing, { mixedNozzleDiameters: false, sameFlowRequired: true, mixedAmsAndExternal: true });
  // Only dock 8 (TPU285) external spool 248 is kept; dock 1 (standard HS01) engaged with AMS-3H 1 has external spool 255 filtered out.
  assert.deepEqual(ctx.loaded.filter(s => s.feed === "external").map(s => [s.slot, s.label, s.material, s.colour]), [
    [248, "8-Ext", "TPU", "#84C4E3"],
  ]);
  assert.equal(ctx.loaded.filter(s => s.feed === "ams").length, 9);
  assert.equal(ctx.tools.find(t => t.dock === 8)?.flow, "tpu285");

  // Dock 7 (standard HS01) externally loaded with 1.75 mm TPU 90A (slot 249 / 7-Ext) is exposed in both loaded and tools.
  const ext7Status = structuredClone(h3cStatus);
  ext7Status.raw.ams.tray_exist_bits = "13f0000000";
  ext7Status.raw.ams.ams[0].tray[6] = { id: "6", state: 256, print_status: 0 };
  ext7Status.raw.vir_slot.push({ id: "249", tray_type: "TPU", tray_info_idx: "GFU03", tray_color: "56B7E6FF", tray_diameter: "1.75" });
  const dock7 = ext7Status.raw.device.nozzle.info.find(n => n.addr_id === 6);
  Object.assign(dock7, { snow: (249 << 8) | 0, stat: 161, fila_id: "GFU03" });
  const { service: extService } = bambuService(ext7Status);
  const extCtx = await extService.designContext(target("", "32XFIXTURE"), false);
  assert.equal(extCtx.tools.find(t => t.dock === 7)?.slot, 249);
  assert.equal(extCtx.tools.find(t => t.dock === 7)?.flow, "standard");
  assert.deepEqual(extCtx.loaded.filter(s => s.feed === "external").map(s => [s.slot, s.label, s.material, s.colour]), [
    [248, "8-Ext", "TPU", "#84C4E3"],
    [249, "7-Ext", "TPU", "#56B7E6"],
  ]);
  assert.equal(extCtx.externalHolders, 2);
});
