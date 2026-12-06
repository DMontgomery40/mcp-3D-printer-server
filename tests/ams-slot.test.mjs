// set_ams_slot (bambu-printer-mcp#191): request validation, Studio's wire payload, the inherits resolver and the
// printer path, all against mocked transports. No printer is contacted.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { trackedMkdtempSync } from "./support/temp.mjs";
import {
  AMS_SLOT_DECLARATION_NOTE,
  amsSlotDifferences,
  amsSlotWireIds,
  buildAmsSlotPayload,
  buildAmsSlotRequest,
  describeReportedSlot,
  filamentProfileFields,
  normalizeTrayColor,
  reportedAmsSlot,
} from "../dist/ams-slot.js";
import { resolveBblFilamentProfile } from "../dist/slicer/profile-flatten.js";
import { BambuImplementation } from "../dist/printers/bambu.js";

const PLA = { filamentId: "GFL00", filamentType: "PLA", settingId: "GFSL19", tempLow: 190, tempHigh: 230 };

// ---------------------------------------------------------------- validation

test("an AMS slot request takes its id, type and temperatures from the profile", () => {
  const request = buildAmsSlotRequest({ ams_id: 0, tray_id: 2, color: "#808080" }, PLA);
  assert.deepEqual(request.target, { kind: "ams", amsId: 0, trayId: 2 });
  assert.deepEqual(request.filament, { trayInfoIdx: "GFL00", trayType: "PLA", settingId: "GFSL19", color: "808080FF", tempMin: 190, tempMax: 230 });
});

test("explicit filament fields override the profile and drop its setting id", () => {
  const request = buildAmsSlotRequest({ ams_id: 1, tray_id: 0, color: "000000", tray_info_idx: "GFL99", nozzle_temp_max: 220 }, PLA);
  assert.equal(request.filament.trayInfoIdx, "GFL99");
  assert.equal(request.filament.settingId, "", "a hand-given filament id must not carry another profile's setting id");
  assert.equal(request.filament.tempMax, 220);
  assert.equal(request.filament.tempMin, 190);
});

test("slot ids are validated, including AMS-HT and the external spool", () => {
  for (const bad of [
    { ams_id: 4, tray_id: 0 }, { ams_id: -1, tray_id: 0 }, { ams_id: 136, tray_id: 0 }, { ams_id: 0.5, tray_id: 0 },
    { ams_id: "", tray_id: 0 }, { ams_id: "   ", tray_id: 0 }, { ams_id: null, tray_id: 0 },
    { ams_id: false, tray_id: 0 }, { ams_id: true, tray_id: 0 }, { ams_id: [], tray_id: 0 },
  ]) {
    assert.throws(() => buildAmsSlotRequest({ ...bad, color: "#fff000" }, PLA), /ams_id must be/, JSON.stringify(bad));
  }
  assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 4, color: "#ffffff" }, PLA), /tray_id must be an integer from 0 to 3/);
  assert.throws(() => buildAmsSlotRequest({ ams_id: 128, tray_id: 1, color: "#ffffff" }, PLA), /tray_id must be an integer from 0 to 0/);
  assert.deepEqual(buildAmsSlotRequest({ ams_id: 128, tray_id: 0, color: "#ffffff" }, PLA).target, { kind: "ams", amsId: 128, trayId: 0 });
  assert.throws(() => buildAmsSlotRequest({ ams_id: 0, color: "#ffffff" }, PLA), /Missing slot/);
  assert.throws(() => buildAmsSlotRequest({ slot: "external", ams_id: 0, tray_id: 0, color: "#ffffff" }, PLA), /not both/);
  assert.throws(() => buildAmsSlotRequest({ slot: "A1", color: "#ffffff" }, PLA), /slot must be "external"/);
  assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 0, nozzle: "main", color: "#ffffff" }, PLA), /nozzle applies only/);
  assert.throws(() => buildAmsSlotRequest({ slot: "external", nozzle: "left", color: "#ffffff" }, PLA), /nozzle must be/);
});

test("temperatures are integers with 0 < min <= max <= 300", () => {
  const base = { ams_id: 0, tray_id: 0, color: "#ffffff", tray_info_idx: "GFL99", tray_type: "PLA" };
  assert.throws(() => buildAmsSlotRequest({ ...base, nozzle_temp_min: 190.5, nozzle_temp_max: 230 }), /nozzle_temp_min must be an integer/);
  assert.throws(() => buildAmsSlotRequest({ ...base, nozzle_temp_min: 190, nozzle_temp_max: 301 }), /nozzle_temp_max must be an integer from 1 to 300/);
  assert.throws(() => buildAmsSlotRequest({ ...base, nozzle_temp_min: 0, nozzle_temp_max: 230 }), /nozzle_temp_min must be an integer from 1/);
  assert.throws(() => buildAmsSlotRequest({ ...base, nozzle_temp_min: 240, nozzle_temp_max: 230 }), /must not be above/);
  assert.throws(() => buildAmsSlotRequest(base), /nozzle_temp_min must be an integer/, "no profile and no temperatures");
  assert.equal(buildAmsSlotRequest({ ...base, nozzle_temp_min: 190, nozzle_temp_max: 300 }).filament.tempMax, 300);
});

test("a filament needs an id, a type and a colour", () => {
  assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 0, color: "#ffffff" }), /Give filament_profile/);
  assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 0 }, PLA), /color is required/);
  assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 0, color: "#ffffff", tray_info_idx: "GF L00", tray_type: "PLA" }, PLA), /tray_info_idx must be/);
  for (const bad of [null, 123, {}, []]) {
    assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 0, color: "#ffffff", tray_info_idx: bad, tray_type: "PLA" }, PLA), /tray_info_idx must be/);
    assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 0, color: "#ffffff", tray_info_idx: "GFL00", tray_type: bad }, PLA), /tray_type must be/);
  }
  assert.throws(() => normalizeTrayColor("#12345"), /#RRGGBB/);
  assert.equal(normalizeTrayColor("#a1b2c3"), "A1B2C3FF");
  assert.equal(normalizeTrayColor("a1b2c380"), "A1B2C380");
});

test("clear resets the slot exactly as Studio's Reset does and takes no filament fields", () => {
  const request = buildAmsSlotRequest({ ams_id: 0, tray_id: 1, clear: true });
  const payload = buildAmsSlotPayload(request, "P1S", "7").print;
  assert.deepEqual(
    { idx: payload.tray_info_idx, setting: payload.setting_id, type: payload.tray_type, color: payload.tray_color, min: payload.nozzle_temp_min, max: payload.nozzle_temp_max },
    { idx: "", setting: "", type: "", color: "FFFFFF00", min: 0, max: 0 },
  );
  for (const extra of [{ color: "#000000" }, { tray_type: "PLA" }, { nozzle_temp_min: 190 }, { filament_profile: "x" }]) {
    assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 1, clear: true, ...extra }), /do not also pass/);
  }
  assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 1, clear: "yes" }), /clear must be a boolean/);
});

// ---------------------------------------------------------------- wire ids (Studio command_ams_filament_settings)

test("AMS slots send the unit-local tray; the external spool follows Studio's virtual-tray ids", () => {
  const ams = buildAmsSlotRequest({ ams_id: 1, tray_id: 3, color: "#ffffff" }, PLA);
  assert.deepEqual(amsSlotWireIds(ams.target, "P1S"), { ams_id: 1, slot_id: 3, tray_id: 3, report_tray: 7 });
  const ht = buildAmsSlotRequest({ ams_id: 129, tray_id: 0, color: "#ffffff" }, PLA);
  assert.deepEqual(amsSlotWireIds(ht.target, "H2D"), { ams_id: 129, slot_id: 0, tray_id: 0, report_tray: 129 });

  const external = buildAmsSlotRequest({ slot: "external", color: "#ffffff" }, PLA);
  assert.deepEqual(amsSlotWireIds(external.target, "P1S"), { ams_id: 255, slot_id: 0, tray_id: 254, report_tray: 254 });
  assert.throws(() => amsSlotWireIds(external.target, "H2D"), /two nozzles/);

  const main = buildAmsSlotRequest({ slot: "external", nozzle: "main", color: "#ffffff" }, PLA);
  const deputy = buildAmsSlotRequest({ slot: "external", nozzle: "deputy", color: "#ffffff" }, PLA);
  assert.deepEqual(amsSlotWireIds(main.target, "H2D"), { ams_id: 255, slot_id: 0, tray_id: 254, report_tray: 255 });
  assert.deepEqual(amsSlotWireIds(deputy.target, "H2D"), { ams_id: 254, slot_id: 0, tray_id: 254, report_tray: 254 });
  assert.throws(() => amsSlotWireIds(main.target, "P1S"), /only to dual-nozzle/);
});

test("the payload carries every field Studio sends", () => {
  const payload = buildAmsSlotPayload(buildAmsSlotRequest({ ams_id: 0, tray_id: 2, color: "#808080" }, PLA), "P1S", "42");
  assert.deepEqual(payload, {
    print: {
      command: "ams_filament_setting", sequence_id: "42", ams_id: 0, slot_id: 2, tray_id: 2,
      tray_info_idx: "GFL00", setting_id: "GFSL19", tray_color: "808080FF", nozzle_temp_min: 190, nozzle_temp_max: 230, tray_type: "PLA",
    },
  });
});

// ---------------------------------------------------------------- read-back

test("read-back finds AMS trays, vt_tray and per-nozzle vir_slot entries", () => {
  const raw = {
    ams: { ams: [{ id: "0", tray: [{ id: "0" }, { id: "1" }, { id: "2", tray_info_idx: "GFL00", tray_type: "PLA", tray_color: "808080FF", nozzle_temp_min: "190", nozzle_temp_max: "230" }] }] },
    vt_tray: { id: "254", tray_type: "TPU" },
  };
  const ams = buildAmsSlotRequest({ ams_id: 0, tray_id: 2, color: "#808080" }, PLA);
  const tray = reportedAmsSlot(raw, ams.target, "P1S");
  assert.deepEqual(amsSlotDifferences(ams.filament, describeReportedSlot(tray), false), []);
  assert.equal(reportedAmsSlot(raw, buildAmsSlotRequest({ ams_id: 1, tray_id: 0, color: "#000000" }, PLA).target, "P1S"), undefined);

  const external = buildAmsSlotRequest({ slot: "external", color: "#ffffff" }, PLA).target;
  assert.equal(reportedAmsSlot(raw, external, "P1S").tray_type, "TPU");
  const dual = { vir_slot: [{ id: "255", tray_type: "PLA" }, { id: "254", tray_type: "PETG" }], vt_tray: { tray_type: "stale" } };
  assert.equal(reportedAmsSlot(dual, buildAmsSlotRequest({ slot: "external", nozzle: "main", color: "#ffffff" }, PLA).target, "H2D").tray_type, "PLA");
  assert.equal(reportedAmsSlot(dual, buildAmsSlotRequest({ slot: "external", nozzle: "deputy", color: "#ffffff" }, PLA).target, "H2D").tray_type, "PETG");
  assert.equal(reportedAmsSlot({ vt_tray: { tray_type: "PLA" } }, buildAmsSlotRequest({ slot: "external", nozzle: "main", color: "#ffffff" }, PLA).target, "H2D"), undefined,
    "a dual-nozzle printer's legacy vt_tray cannot say which nozzle");
});

test("differences name each field the printer reports differently", () => {
  const sent = buildAmsSlotRequest({ ams_id: 0, tray_id: 0, color: "#808080" }, PLA).filament;
  const reported = { tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "000000FF", nozzle_temp_min: 190, nozzle_temp_max: 220 };
  assert.deepEqual(amsSlotDifferences(sent, reported, false), ["tray_info_idx", "tray_color", "nozzle_temp_max"]);
  assert.deepEqual(amsSlotDifferences(sent, { ...reported, tray_info_idx: "GFL00", tray_color: "808080", nozzle_temp_max: 230 }, false), [], "alpha may be dropped");
  const cleared = buildAmsSlotRequest({ ams_id: 0, tray_id: 0, clear: true }).filament;
  assert.deepEqual(amsSlotDifferences(cleared, { tray_info_idx: "", tray_type: "", tray_color: "", nozzle_temp_min: 0, nozzle_temp_max: 0 }, true), []);
});

// ---------------------------------------------------------------- inherits resolver

function profilesTree() {
  const root = trackedMkdtempSync(path.join(os.tmpdir(), "ams-slot-profiles-"));
  const dir = path.join(root, "BBL", "filament");
  fs.mkdirSync(path.join(dir, "Polymaker"), { recursive: true });
  fs.mkdirSync(path.join(root, "BBL", "machine"), { recursive: true });
  fs.mkdirSync(path.join(root, "BBL", "process"), { recursive: true });
  const write = (sub, name, data) => fs.writeFileSync(path.join(dir, sub, `${name}.json`), JSON.stringify({ name, ...data }));
  write("", "fdm_filament_pla", { type: "filament", filament_type: ["PLA"], nozzle_temperature_range_low: ["190"], nozzle_temperature_range_high: ["240"] });
  write("Polymaker", "Brand PLA @base", { type: "filament", inherits: "fdm_filament_pla", filament_id: "GFL00", nozzle_temperature_range_high: ["230"] });
  write("Polymaker", "Brand PLA @BBL X1C", { type: "filament", inherits: "Brand PLA @base", setting_id: "GFSL19" });
  fs.writeFileSync(path.join(root, "BBL", "machine", "Some Printer.json"), JSON.stringify({ name: "Some Printer", type: "machine" }));
  return root;
}

test("a filament profile resolves through its inherits chain including vendor subdirectories", async () => {
  const root = profilesTree();
  const fields = filamentProfileFields(await resolveBblFilamentProfile(root, "Brand PLA @BBL X1C"));
  assert.deepEqual(fields, { filamentId: "GFL00", filamentType: "PLA", settingId: "GFSL19", tempLow: 190, tempHigh: 230 });
});

test("unknown and non-filament profiles are refused by name", async () => {
  const root = profilesTree();
  await assert.rejects(resolveBblFilamentProfile(root, "No Such PLA"), /"No Such PLA" was not found/);
  await assert.rejects(resolveBblFilamentProfile(root, "Some Printer"), /machine profile, not a filament profile/);
});

// ---------------------------------------------------------------- printer path (mocked)

const SLOT = { ams_id: 0, tray_id: 2, color: "#808080" };

function tray(fields = {}) {
  return { id: "2", tray_info_idx: "GFA00", tray_type: "PLA", tray_color: "FFFFFFFF", nozzle_temp_min: "190", nozzle_temp_max: "230", ...fields };
}
function report(state, trayFields) {
  return { connected: true, model: "P1S", status: state, raw: { gcode_state: state, print_error: 0, hms: [], ams: { ams: [{ id: "0", tray: [{ id: "0" }, { id: "1" }, tray(trayFields)] }] } } };
}
function mockPrinter(reports) {
  const bambu = new BambuImplementation(undefined, async () => true);
  const published = [];
  let reads = 0;
  bambu.getSafetyStatus = async () => reports[Math.min(reads++, reports.length - 1)];
  bambu.getPrinter = async () => ({ publish: async (message) => { published.push(message); } });
  return { bambu, published, reads: () => reads };
}
const FAST = { readBackMs: 200, readBackIntervalMs: 10 };

test("a slot that reports what was sent is applied, and says it is a manual declaration", async () => {
  const { bambu, published } = mockPrinter([report("IDLE"), report("IDLE"), report("IDLE", { tray_info_idx: "GFL00", tray_color: "808080FF" })]);
  const result = await bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST);
  assert.equal(result.status, "applied");
  assert.equal(published.length, 1);
  assert.equal(published[0].print.command, "ams_filament_setting");
  assert.equal(published[0].print.tray_info_idx, "GFL00");
  assert.equal(result.reported.tray_info_idx, "GFL00");
  assert.equal(result.declaration, "manual");
  assert.equal(result.note, AMS_SLOT_DECLARATION_NOTE);
});

test("a slot that keeps reporting something else is a mismatch that names the fields", async () => {
  const { bambu } = mockPrinter([report("FINISH"), report("FINISH", { tray_color: "808080FF" })]);
  const result = await bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST);
  assert.equal(result.status, "mismatch");
  assert.deepEqual(result.differences, ["tray_info_idx"]);
  assert.equal(result.reported.tray_info_idx, "GFA00");
});

test("a slot missing from every fresh report is unconfirmed, and a failed read does not throw after sending", async () => {
  const empty = { connected: true, model: "P1S", status: "IDLE", raw: { gcode_state: "IDLE", print_error: 0, hms: [] } };
  const { bambu, published } = mockPrinter([empty]);
  let reads = 0;
  bambu.getSafetyStatus = async () => { if (reads++ === 1) throw new Error("report timed out"); return empty; };
  const result = await bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST);
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.reported, null);
  assert.equal(published.length, 1);
});

test("an active job is refused before anything is sent", async () => {
  for (const state of ["PREPARE", "SLICING", "RUNNING", "PAUSE"]) {
    const { bambu, published } = mockPrinter([report(state)]);
    await assert.rejects(
      bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST),
      (error) => error.code === "printer-not-ready" && new RegExp(state).test(error.message),
    );
    assert.equal(published.length, 0, `${state}: nothing published`);
  }
});

test("a dual-nozzle external spool without a nozzle is refused before anything is sent", async () => {
  const h2d = { connected: true, model: "H2D", status: "IDLE", raw: { gcode_state: "IDLE", print_error: 0, hms: [] } };
  const { bambu, published } = mockPrinter([h2d]);
  await assert.rejects(
    bambu.setAmsSlot("127.0.0.1", "0948TEST", "token", buildAmsSlotRequest({ slot: "external", color: "#ffffff" }, PLA), FAST),
    /two nozzles/,
  );
  assert.equal(published.length, 0);
});

test("the external spool of a single-nozzle printer is set through vt_tray read-back", async () => {
  const idle = (vt) => ({ connected: true, model: "P1S", status: "IDLE", raw: { gcode_state: "IDLE", print_error: 0, hms: [], vt_tray: vt } });
  const { bambu, published } = mockPrinter([
    idle({ id: "254", tray_type: "TPU", tray_info_idx: "GFU99", tray_color: "FFFFFFFF", nozzle_temp_min: "200", nozzle_temp_max: "250" }),
    idle({ id: "254", tray_type: "PLA", tray_info_idx: "GFL00", tray_color: "000000FF", nozzle_temp_min: "190", nozzle_temp_max: "230" }),
  ]);
  const result = await bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest({ slot: "external", color: "#000000" }, PLA), FAST);
  assert.equal(result.status, "applied");
  assert.equal(published[0].print.ams_id, 255);
  assert.equal(published[0].print.tray_id, 254);
});

test("a slot that already held the requested values is unchanged, not applied, and the result shows what it held", async () => {
  const held = { tray_info_idx: "GFL00", tray_color: "808080FF" };
  const { bambu, published } = mockPrinter([report("IDLE", held), report("IDLE", held)]);
  const result = await bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST);
  assert.equal(result.status, "unchanged");
  assert.match(result.message, /cannot confirm/);
  assert.equal(result.previous.tray_info_idx, "GFL00");
  assert.equal(published.length, 1, "the command is still sent");
});

test("only IDLE, FINISH or an ended FAILED job is accepted; anything else is refused before anything is sent", async () => {
  for (const state of ["", "UNKNOWN", "INIT", "CALIBRATING", "PREPARE", "RUNNING", "PAUSE", "FAILED"]) {
    const { bambu, published } = mockPrinter([report(state)]);
    await assert.rejects(
      bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST),
      (error) => error.code === "printer-not-ready",
      `state ${JSON.stringify(state)}`,
    );
    assert.equal(published.length, 0);
  }
  for (const state of ["IDLE", "FINISH"]) {
    const { bambu } = mockPrinter([report(state), report(state, { tray_info_idx: "GFL00", tray_color: "808080FF" })]);
    assert.equal((await bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST)).status, "applied", state);
  }
  // A P1S after a user-stopped job: FAILED, explicitly idle, no error, no HMS, a named job (isFinishedIdleJob).
  const stopped = (status) => { status.model = "P1S"; Object.assign(status.raw, { print_type: "idle", gcode_file: "job.3mf", hms: [] }); return status; };
  const { bambu } = mockPrinter([stopped(report("FAILED")), stopped(report("FAILED", { tray_info_idx: "GFL00", tray_color: "808080FF" }))]);
  assert.equal((await bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST)).status, "applied", "ended FAILED");
});

test("a printer that reports itself as an X2D is refused whatever its serial", async () => {
  const x2d = { connected: true, model: "X2D", status: "IDLE", raw: { gcode_state: "IDLE", print_error: 0, hms: [] } };
  const { bambu, published } = mockPrinter([x2d]);
  await assert.rejects(bambu.setAmsSlot("127.0.0.1", "01PTEST", "token", buildAmsSlotRequest(SLOT, PLA), FAST), /does not support the X2D/);
  assert.equal(published.length, 0);
});

test("a hand-given filament id keeps the profile's setting id only when it is the profile's own id", () => {
  assert.equal(buildAmsSlotRequest({ ...SLOT, tray_info_idx: "GFL00" }, PLA).filament.settingId, "GFSL19");
  assert.equal(buildAmsSlotRequest({ ...SLOT, tray_info_idx: "GFL99" }, PLA).filament.settingId, "");
});

// ---------------------------------------------------------------- MCP handler (offline: network use is recorded)

async function offlineServer(t, extraEnv = {}) {
  const dir = trackedMkdtempSync(path.join(os.tmpdir(), "ams-slot-mcp-"));
  const networkLog = path.join(dir, "network.log");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", fileURLToPath(new URL("./fixtures/inspection-no-network.mjs", import.meta.url)), fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    cwd: dir,
    stderr: "pipe",
    env: { HOME: dir, MCP_TRANSPORT: "stdio", PRINTER_TYPE: "bambu", BAMBU_MODEL: "", PRINTER_HOST: "127.0.0.1", BAMBU_SERIAL: "01PTEST", BAMBU_TOKEN: "token",
      TEMP_DIR: dir, INSPECTION_NETWORK_LOG: networkLog, ...extraEnv },
  });
  transport.stderr.on("data", () => {});
  const client = new Client({ name: "ams-slot-test", version: "1" }, { capabilities: {} });
  t.after(async () => { await client.close(); await transport.close(); });
  await client.connect(transport);
  const call = async (args) => {
    const result = await client.callTool({ name: "set_ams_slot", arguments: args });
    return { isError: result.isError === true, text: result.content.map((c) => c.text ?? "").join("\n") };
  };
  return { client, call, networkUsed: () => fs.existsSync(networkLog) };
}

test("set_ams_slot is listed with a closed schema and refuses bad requests before any network use", async (t) => {
  const { client, call, networkUsed } = await offlineServer(t, { SLICER_TYPE: "bambustudio", BAMBU_PROFILES_ROOT: profilesTree() });
  const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "set_ams_slot");
  assert.ok(tool, "set_ams_slot is listed");
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(tool.annotations.readOnlyHint, false);

  const nonBambu = await call({ ...SLOT, type: "octoprint", filament_profile: "Brand PLA @BBL X1C" });
  assert.ok(nonBambu.isError && /only supported for Bambu Lab printers/.test(nonBambu.text), nonBambu.text);
  const x2d = await call({ ...SLOT, filament_profile: "Brand PLA @BBL X1C", bambu_serial: "20P9AJ000000000" });
  assert.ok(x2d.isError && /does not support the X2D/.test(x2d.text), x2d.text);
  const both = await call({ ams_id: 0, tray_id: 1, clear: true, filament_profile: "Brand PLA @BBL X1C" });
  assert.ok(both.isError && /do not also pass filament_profile/.test(both.text), both.text);
  const unknown = await call({ ...SLOT, filament_profile: "No Such PLA" });
  assert.ok(unknown.isError && /was not found/.test(unknown.text) && /tray_info_idx and tray_type/.test(unknown.text), unknown.text);
  const badSlot = await call({ ams_id: 4, tray_id: 0, filament_profile: "Brand PLA @BBL X1C", color: "#000000" });
  assert.ok(badSlot.isError && /ams_id must be/.test(badSlot.text), badSlot.text);
  const hot = await call({ ...SLOT, tray_info_idx: "GFL99", tray_type: "PLA", nozzle_temp_min: 190, nozzle_temp_max: 320 });
  assert.ok(hot.isError && /nozzle_temp_max/.test(hot.text), hot.text);
  const badProfile = await call({ ...SLOT, filament_profile: 42 });
  assert.ok(badProfile.isError && /filament_profile must be/.test(badProfile.text), badProfile.text);
  const emptyProfile = await call({ ...SLOT, filament_profile: "   " });
  assert.ok(emptyProfile.isError && /filament_profile must be/.test(emptyProfile.text), emptyProfile.text);
  assert.equal(networkUsed(), false, "no request reached the network");
});
