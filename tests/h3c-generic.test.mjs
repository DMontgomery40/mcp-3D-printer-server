import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import JSZip from "jszip";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { execFileSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

let mods = {};
let tempDir = null;
let distRoot = null;

function resolveDistRoot() {
  if (process.env.H3C_TEST_DIST) {
    return path.resolve(process.env.H3C_TEST_DIST);
  }
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-generic-test-"));
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tempDir, "node_modules"), "dir");
  fs.symlinkSync(path.join(repoRoot, "src"), path.join(tempDir, "src"), "dir");
  fs.copyFileSync(path.join(repoRoot, "package.json"), path.join(tempDir, "package.json"));
  const outDist = path.join(tempDir, "dist");
  const tscBin = path.join(repoRoot, "node_modules", ".bin", "tsc");
  execFileSync(tscBin, ["-p", path.join(repoRoot, "tsconfig.json"), "--outDir", outDist], {
    cwd: repoRoot,
    stdio: "pipe",
  });
  return outDist;
}

async function loadMod(relDist) {
  return import(pathToFileURL(path.join(distRoot, relDist)).href);
}

before(async () => {
  distRoot = resolveDistRoot();
  mods.limits = await loadMod("safety/limits.js");
  mods.statusOnly = await loadMod("safety/status-only-models.js");
  mods.printerState = await loadMod("safety/printer-state.js");
  mods.printFile = await loadMod("safety/print-file.js");
  mods.h3c = await loadMod("safety/h3c.js");
  mods.nozzles = await loadMod("h3c-nozzles.js");
  mods.amsMapping = await loadMod("ams-mapping.js");
  mods.amsSlot = await loadMod("ams-slot.js");
  mods.studioOpts = await loadMod("studio-print-options.js");
  mods.presets = await loadMod("slicer/filament-presets.js");
  mods.service = await loadMod("counterpart/service.js");
  mods.bambu = await loadMod("printers/bambu.js");
  mods.bambuFilaments = await loadMod("printers/bambu-filaments.js");
  mods.singleSpool = await loadMod("counterpart/single-spool.js");
  mods.make3mf = await loadMod("counterpart/make-3mf.js");
});

after(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function freshH3cReport({ dock8TrayType = "PLA", dock8Id = "GFA00", dock8Engaged = true, dryingState = 0 } = {}) {
  const now = Date.now();
  const dock8Snow = dock8Engaged ? (32 << 8) | 8 : ((255 - 8) << 8) | 255;
  const dock8Stat = dock8Engaged ? (2 << 6) | 32 : 0;
  const dock7Snow = 248 << 8; // dock 7 (addr_id 7, 1-based dock 8) TPU285 external 248
  const dock7Stat = (2 << 6) | 32;
  const trayExistBits = ((1n << 36n) | (1n << 35n)).toString(16);
  const readDoneBits = ((1n << 36n) | (1n << 35n)).toString(16);
  return {
    connected: true,
    fresh: true,
    model: "H3C",
    serial: "32X00A000000001",
    observation: { source: "mqtt", requestedAt: now, receivedAt: now, model: "h3c", serial: "32X00A000000001" },
    raw: {
      gcode_state: "IDLE",
      print_error: 0,
      mc_print_error_code: 0,
      queue_total: 0,
      queue_number: 0,
      hms: [],
      ams_status: 0,
      fun2: "20",
      device: {
        sn: "32X00A000000001",
        holder: { stat: 0, job: 0, info2: 1 | (1 << 1) | (0x1ff << 5) },
        nozzle: {
          state: 0,
          exist: (1 << 24) | (1 << 23),
          hc: (1 << 8) | (1 << 7),
          info: [
            { id: 24, addr_id: 8, diameter: 0.4, type: "HS01", stat: dock8Stat, sn: "SN-DOCK-9", snow: dock8Snow, fila_id: dock8Id, base_type: 0 },
            { id: 23, addr_id: 7, diameter: 0.4, type: "HT01", stat: dock7Stat, sn: "SN-DOCK-8", snow: dock7Snow, fila_id: "GFU06", base_type: 0 },
          ],
        },
      },
      ams: {
        ams_exist_bits: (1n << 13n).toString(16),
        tray_exist_bits: trayExistBits,
        tray_reading_bits: "0",
        tray_read_done_bits: readDoneBits,
        ams: [{
          id: "32",
          info: "6",
          zone_info: [
            { zone_id: 0, zone_slots: [7, 8], info: (dryingState << 4).toString(16), temp: 25, humidity_raw: 20, dry_time: dryingState ? 60 : 0, dry_sf_reason: [] },
            { zone_id: 1, zone_slots: [0, 1, 2, 3, 4, 5, 6], info: "0", temp: 25, humidity_raw: 20, dry_time: 0, dry_sf_reason: [] },
          ],
          tray: [
            { id: "8", tray_type: dock8TrayType, tray_info_idx: dock8Id, tray_diameter: "1.75", tray_color: "FFFFFFFF", print_status: 0, drying_temp: 55 },
          ],
        }],
      },
      vir_slot: [
        { id: "248", tray_type: "TPU", tray_info_idx: "GFU06", tray_diameter: "2.85", tray_color: "000000FF" },
      ],
    },
  };
}

test("H3C is a full supported model while P3C remains strictly status-only", () => {
  assert.equal(mods.limits.normalizeModel("h3c"), "h3c");
  assert.equal(mods.limits.normalizeModel("Bambu Lab H3C"), "h3c");
  assert.deepEqual(mods.limits.MACHINE_LIMITS.h3c, { nozzle: 350, bed: 120, chamber: 65, volume: [330, 320, 325] });
  assert.equal(mods.limits.fileModelFitsPrinter("p1s", "p1p"), true);
  assert.equal(mods.limits.fileModelFitsPrinter("h2d", "h3c"), false);

  assert.equal(mods.statusOnly.isStatusOnlyModel("h3c"), false);
  assert.equal(mods.statusOnly.isStatusOnlyModel("N10"), false);
  assert.equal(mods.statusOnly.statusOnlyPrinterName("32X00A000000001", "h3c"), undefined);
  assert.equal(mods.printerState.MODEL_IDS.N10, "H3C");
  assert.equal(mods.printerState.SERIAL_MODELS["32X"], "H3C");

  // P3C remains explicitly unvalidated and status-only
  assert.equal(mods.statusOnly.isStatusOnlyModel("p3c"), true);
  assert.equal(mods.statusOnly.isStatusOnlyModel("N11"), true);
  assert.equal(mods.statusOnly.statusOnlyPrinterName("33100A000000001", undefined), "P3C");
  assert.throws(() => mods.statusOnly.assertNotStatusOnly("N11"), /status only/i);
  assert.throws(() => mods.statusOnly.assertSupportedTarget("33100A000000001"), /status only/i);
});

test("H3C safety validation covers AMS-3H engaged/auto-feed, TPU285 external, busy drying zone, and canceled jobs", () => {
  const engaged = freshH3cReport({ dock8Engaged: true });
  const job = {
    model: "h3c",
    useAMS: true,
    amsMapping: [36],
    materials: ["PLA"],
    filamentTypes: ["PLA"],
    usedFilamentPositions: [0],
    nozzleDiameters: [0.4],
    nozzleFlows: ["standard"],
    filamentNozzleIndices: [0],
    filamentNozzleGroups: [0],
    rackAutoFeedPositions: [0],
  };
  const validated = mods.printerState.validatePrinterState(engaged, job);
  assert.equal(validated.model, "h3c");

  // Unloaded dock with auto-feed passes when AMS is idle
  const unloaded = freshH3cReport({ dock8Engaged: false });
  assert.equal(mods.printerState.validatePrinterState(unloaded, job).model, "h3c");

  // Busy drying zone refuses print
  const drying = freshH3cReport({ dock8Engaged: true, dryingState: 2 });
  assert.throws(() => mods.printerState.validatePrinterState(drying, job), /drying zone/i);

  // TPU285 external spool 248 passes for 2.85 mm TPU, refuses AMS-3H slot 35
  const tpuJob = {
    ...job,
    amsMapping: [248],
    materials: ["TPU"],
    filamentTypes: ["TPU"],
    nozzleFlows: ["tpu285"],
    projectFilaments: [{ index: 0, filamentId: "GFU06", material: "TPU" }],
  };
  assert.equal(mods.printerState.validatePrinterState(engaged, tpuJob).model, "h3c");

  // Canceled-job recovery on H3C (0300400C)
  const canceledRaw = {
    gcode_state: "FAILED",
    print_type: "local",
    print_error: mods.printerState.TASK_CANCELLED,
    fail_reason: String(mods.printerState.TASK_CANCELLED),
    subtask_name: "prior_job",
    hms: [],
  };
  assert.equal(mods.printerState.isCancelledJob(canceledRaw, "h3c"), true);
});

test("H3C AMS mapping, slot declarations, studio print options, and nozzle CLI args", () => {
  assert.match(mods.amsMapping.describeAmsTrayRange({ ams3h: true }), /28–36/);
  assert.equal(mods.amsMapping.h3cUseAms([36], { ams: { ams: [{ id: "32" }] } }), true);
  assert.equal(mods.amsMapping.h3cUseAms([254], { ams: { ams: [{ id: "32" }] } }), false);

  const wire = mods.amsSlot.amsSlotWireIds({ kind: "ams", amsId: 32, trayId: 8 }, "h3c");
  assert.deepEqual(wire, { ams_id: 32, slot_id: 8, tray_id: 8, report_tray: 36 });
  assert.throws(() => mods.amsSlot.amsSlotWireIds({ kind: "ams", amsId: 0, trayId: 0 }, "h3c"), /AMS-3H unit 32/);

  const lanOpts = mods.studioOpts.resolveStudioPrintOptions("h3c", { autoOffsetCali: 0 });
  assert.equal(lanOpts.auto_offset_cali, 0);
  assert.throws(() => mods.studioOpts.resolveStudioPrintOptions("h3c", { autoOffsetCali: 1 }), /auto_offset_cali 0/);

  const cliArgs = mods.nozzles.h3cNozzleArgs([
    { diameter: 0.4, flow: "standard" },
    { diameter: 0.6, flow: "tpu285" },
  ]);
  assert.ok(cliArgs.includes("--multi-nozzle-diameter-mode"));
  assert.ok(cliArgs.includes("Nozzle Manual"));
  assert.ok(cliArgs.includes("Standard,TPU285"));
});

test("H3C custom filament preset compilation enforces flow variants and 2.85 mm diameter rules", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-presets-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bblDir = path.join(scratch, "BBL", "filament");
  fs.mkdirSync(bblDir, { recursive: true });
  fs.writeFileSync(path.join(bblDir, "Bambu PETG HF @BBL H3C.json"), JSON.stringify({
    type: "filament",
    name: "Bambu PETG HF @BBL H3C",
    from: "system",
    instantiation: "true",
    filament_vendor: ["Bambu Lab"],
    filament_id: "GFG02",
    filament_type: ["PETG"],
    filament_diameter: ["1.75"],
    filament_extruder_variant: ["Direct Drive Standard", "Direct Drive High Flow"],
    compatible_printers: ["Bambu Lab H3C 0.4 nozzle"],
    nozzle_temperature: ["245", "250"],
    nozzle_temperature_initial_layer: ["245", "250"],
    filament_colour: ["#FFFFFF"],
  }));

  const compiled = await mods.presets.compileCustomFilamentProfile(
    { name: "Shop PETG HF", material: "PETG", settings: { nozzleTemp: 252 } },
    {
      profilesRoot: scratch,
      slicerType: "bambustudio",
      model: "h3c",
      nozzle: { diameter: 0.4, flow: "high_flow" },
      tempDir: path.join(scratch, "out"),
      userFilamentDirs: [],
    },
  );
  assert.equal(compiled.baseLeafName, "Bambu PETG HF @BBL H3C");
  const json = JSON.parse(fs.readFileSync(compiled.filePath, "utf8"));
  assert.deepEqual(json.nozzle_temperature, ["252", "252"]);

  // 2.85 mm filament on standard 1.75 mm nozzle is rejected
  await assert.rejects(
    mods.presets.compileCustomFilamentProfile(
      { name: "2.85mm TPU", material: "TPU", settings: { diameterMm: 2.85, nozzleTemp: 230 } },
      {
        profilesRoot: scratch,
        slicerType: "bambustudio",
        model: "h3c",
        nozzle: { diameter: 0.4, flow: "standard" },
        tempDir: path.join(scratch, "out"),
        userFilamentDirs: [],
      },
    ),
    /2\.85 mm filament/,
  );
});

test("CounterpartService exposes full capabilities and design context for H3C while keeping P3C status-only", async () => {
  const svc = new mods.service.CounterpartService(
    async () => ({}),
    {},
    { name: "mcp-3d-printer-server", version: "test" },
    undefined,
    () => ({ slicerType: "bambustudio" }),
  );

  const h3cTarget = { type: "bambu", host: "127.0.0.1", port: 8883, apiKey: "32X00A000000001:token", bambuModel: "h3c" };
  const h3cInfo = await svc.printerInfo(h3cTarget, true);
  assert.equal(h3cInfo.printer.displayName, "Bambu Lab H3C");
  assert.equal(h3cInfo.capabilities.filaments, "ams");
  assert.equal(h3cInfo.capabilities.print3mf, true);
  assert.equal(h3cInfo.capabilities.gcode, false);
  assert.equal(h3cInfo.capabilities.plateLayout, true);
  assert.equal(h3cInfo.capabilities.slicing.supports, true);
  assert.equal(h3cInfo.capabilities.filamentPresets, true);

  const h3cCtx = await svc.designContext(h3cTarget, true);
  assert.deepEqual(h3cCtx.volumeMm, [330, 320, 325]);
  assert.deepEqual(h3cCtx.maxC, { nozzle: 350, bed: 120, chamber: 65 });
  assert.equal(h3cCtx.slicing.sameFlowRequired, true);
  assert.equal(h3cCtx.slicing.mixedAmsAndExternal, true);

  const p3cTarget = { type: "bambu", host: "127.0.0.1", port: 8883, apiKey: "33100A000000001:token", bambuModel: "p3c" };
  const p3cInfo = await svc.printerInfo(p3cTarget, true);
  assert.equal(p3cInfo.printer.displayName, "Bambu Lab P3C");
  assert.equal(p3cInfo.capabilities.filaments, "none");
  assert.equal(p3cInfo.capabilities.print3mf, false);
  assert.equal(p3cInfo.capabilities.gcode, false);
  assert.equal(p3cInfo.capabilities.slicing.supports, false);
});

test("inspectPrintFile accepts H3C sliced 3MF with prime-tower M109 wait", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-3mf-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const zip = new JSZip();
  const gcode = [
    "; printer_model = Bambu Lab H3C",
    "; nozzle_diameter = 0.4",
    "; nozzle_volume_type = Standard",
    "; filament_type = PLA",
    "; filament_map = 1",
    "; physical_extruder_map = 0",
    "; filament_nozzle_map = 0",
    "; filament_volume_map = 0",
    "; extruder_type = Direct Drive",
    "; filament_extruder_variant = Direct Drive Standard",
    "; filament_self_index = 1",
    "; filament_colour = #FFFFFF",
    "; curr_bed_type = Textured PEI Plate",
    "; EXECUTABLE_BLOCK_START",
    "T0",
    "M104 S220",
    "M109 S220",
    "M140 S55",
    "G1 X20 Y20 Z0.2 E1",
  ].join("\n") + "\n";
  zip.file("Metadata/plate_1.gcode", gcode);
  zip.file("Metadata/project_settings.config", JSON.stringify({
    printer_model: "Bambu Lab H3C",
    nozzle_diameter: ["0.4"],
    nozzle_volume_type: ["Standard"],
    filament_type: ["PLA"],
    filament_ids: ["GFA00"],
    filament_colour: ["#FFFFFF"],
    curr_bed_type: "Textured PEI Plate",
    nozzle_temperature_initial_layer: ["220"],
    filament_extruder_variant: ["Direct Drive Standard"],
    filament_self_index: ["1"],
  }));
  const filePath = path.join(scratch, "h3c_plate.3mf");
  fs.writeFileSync(filePath, await zip.generateAsync({ type: "nodebuffer" }));

  const inspected = await mods.printFile.inspectPrintFile(filePath, { model: "h3c", plateIndex: 0 });
  assert.equal(inspected.model, "h3c");
  assert.deepEqual(inspected.materials, ["PLA"]);
  assert.deepEqual(inspected.filamentNozzleGroups, [0]);
});

function fullH3cStatus({
  sdcard = true,
  storage = "normal",
  auth = false,
  dock8Colour = "FFFFFFFF",
  dock8Id = "GFA00",
  dock8Type = "PLA",
  dock0Colour = "0000FFFF",
  dock0Id = "GFA00",
  dock0Type = "PLA",
  dock7Empty = false,
  dryingState = 0,
  slot0External = false,
  ext247And254 = false,
} = {}) {
  const now = Date.now();
  const virSlot = [];
  for (let d = 0; d < 9; d++) {
    const id = 255 - d;
    if (d === 7) {
      virSlot.push({ id: String(id), tray_type: "TPU", tray_info_idx: "GFU06", tray_color: "000000FF", tray_sub_brands: "TPU 85A 2.85", nozzle_temp_min: "210", nozzle_temp_max: "240", tray_diameter: "2.85" });
    } else if (d === 0 && slot0External) {
      virSlot.push({ id: String(id), tray_type: "PLA", tray_info_idx: "GFA00", tray_color: "FF0000FF", tray_sub_brands: "PLA Basic", nozzle_temp_min: "190", nozzle_temp_max: "230", tray_diameter: "1.75" });
    } else if (ext247And254 && (id === 247 || id === 254)) {
      virSlot.push({ id: String(id), tray_type: "PLA", tray_info_idx: "GFA00", tray_color: id === 247 ? "FFFFFFFF" : "0000FFFF", tray_sub_brands: "PLA Basic", nozzle_temp_min: "190", nozzle_temp_max: "230", tray_diameter: "1.75" });
    } else {
      virSlot.push({ id: String(id), tray_type: "", tray_info_idx: "", tray_color: "00000000" });
    }
  }
  const dock0Snow = slot0External ? (255 << 8) : ((32 << 8) | 0);
  const dock1Snow = ext247And254 ? (254 << 8) : ((32 << 8) | 1);
  const dock8Snow = ext247And254 ? (247 << 8) : ((32 << 8) | 8);
  const dock7Snow = dock7Empty ? ((248 << 8) | 0xff) : (248 << 8);
  const dock7Stat = dock7Empty ? 0 : ((2 << 6) | 32);
  const trayExistBits = ((1n << 36n) | (1n << 28n)).toString(16);
  const readDoneBits = ((1n << 36n) | (1n << 28n)).toString(16);
  const raw = {
    gcode_state: "IDLE",
    print_error: 0,
    mc_print_error_code: 0,
    queue_total: 0,
    queue_number: 0,
    hms: [],
    ams_status: 0,
    sdcard,
    home_flag: storage === "normal" ? (1 << 8) : storage === "read_only" ? (2 << 8) : 0,
    ...(auth ? { fun: "20000000", fun2: "0" } : { fun: "0", fun2: "20" }),
    device: {
      sn: "32X00A000000001",
      holder: { stat: 0, job: 0, info2: 1 | (1 << 1) | (0x1ff << 5) },
      nozzle: {
        state: 0,
        exist: (1 << 24) | (1 << 23) | (1 << 17) | (1 << 16),
        hc: (1 << 8) | (1 << 7) | (1 << 1) | (1 << 0),
        info: [
          { id: 16, addr_id: 0, diameter: 0.4, type: "HS01", stat: (2 << 6) | 32, sn: "SN-DOCK-1", snow: dock0Snow, fila_id: dock0Id, base_type: 0 },
          { id: 17, addr_id: 1, diameter: 0.4, type: "HS01", stat: (2 << 6) | 32, sn: "SN-DOCK-2", snow: dock1Snow, fila_id: "GFA00", base_type: 0 },
          { id: 23, addr_id: 7, diameter: 0.4, type: "HT01", stat: dock7Stat, sn: "SN-DOCK-8", snow: dock7Snow, fila_id: dock7Empty ? "" : "GFU06", base_type: 0 },
          { id: 24, addr_id: 8, diameter: 0.4, type: "HS01", stat: (2 << 6) | 32, sn: "SN-DOCK-9", snow: dock8Snow, fila_id: dock8Id, base_type: 0 },
        ],
      },
    },
    ams: {
      ams_exist_bits: (1n << 13n).toString(16),
      tray_exist_bits: trayExistBits,
      tray_reading_bits: "0",
      tray_read_done_bits: readDoneBits,
      ams: [{
        id: "32",
        info: "6",
        zone_info: [
          { zone_id: 0, zone_slots: [0, 1, 2, 3, 4, 5, 6], info: (dryingState << 4).toString(16), temp: 25, humidity_raw: 20, dry_time: dryingState ? 60 : 0, dry_sf_reason: [] },
          { zone_id: 1, zone_slots: [7, 8], info: "0", temp: 25, humidity_raw: 20, dry_time: 0, dry_sf_reason: [] },
        ],
        tray: [
          { id: "0", state: 10, tray_type: dock0Type, tray_info_idx: dock0Id, tray_diameter: "1.75", tray_color: dock0Colour, tray_sub_brands: "PLA Basic", print_status: 0, drying_temp: 55 },
          { id: "8", state: 10, tray_type: dock8Type, tray_info_idx: dock8Id, tray_diameter: "1.75", tray_color: dock8Colour, tray_sub_brands: "PLA Basic", print_status: 0, drying_temp: 55 },
        ],
      }],
    },
    vir_slot: virSlot,
  };
  return {
    connected: true,
    fresh: true,
    model: "H3C",
    serial: "32X00A000000001",
    status: "IDLE",
    nozzleTemp: 25,
    bedTemp: 25,
    chamberTemp: 25,
    observation: { source: "mqtt", requestedAt: now - 10, receivedAt: now, model: "h3c", serial: "32X00A000000001" },
    receivedAt: now,
    raw,
    ams: raw.ams,
  };
}

async function makeH3c3mf(dir, name, materials = ["PLA"], colours = ["#FFFFFF"], nozzleDia = "0.4", volume = "Standard", ids = ["GFA00"]) {
  const zip = new JSZip();
  const gcode = [
    "; printer_model = Bambu Lab H3C",
    `; nozzle_diameter = ${nozzleDia}`,
    `; nozzle_volume_type = ${volume}`,
    `; filament_type = ${materials.join(";")}`,
    `; filament_map = ${materials.map(() => 1).join(",")}`,
    `; physical_extruder_map = 0`,
    `; filament_nozzle_map = ${materials.map((_, i) => i).join(",")}`,
    `; filament_volume_map = ${materials.map(() => volume === "TPU285" ? 4 : 0).join(",")}`,
    ...(volume === "TPU285" ? [`; filament_diameter = ${materials.map(() => "2.85").join(",")}`] : []),
    `; extruder_type = Direct Drive`,
    `; filament_extruder_variant = ${materials.map(() => volume === "TPU285" ? "Direct Drive TPU285" : "Direct Drive Standard").join(",")}`,
    `; filament_self_index = ${materials.map((_, i) => i + 1).join(",")}`,
    `; filament_colour = ${colours.join(";")}`,
    "; curr_bed_type = Textured PEI Plate",
    "; EXECUTABLE_BLOCK_START",
    ...(volume === "TPU285" ? ["; MACHINE_START_GCODE_START", "M650.1 S0", "M620 M", "M620 S0A", "T0", "M621 S0A", "; MACHINE_START_GCODE_END"] : []),
    ...materials.flatMap((_, i) => [
      `T${i}`,
      "M104 S220",
      "M109 S220",
    ]),
    "M140 S55",
    "G1 X20 Y20 Z0.2 E1",
  ].join("\n") + "\n";
  zip.file("3D/3dmodel.model", '<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources/><build/></model>');
  zip.file("Metadata/plate_1.gcode", gcode);
  zip.file("Metadata/plate_1.json", JSON.stringify({ filament_ids: materials.map((_, i) => i) }));
  zip.file("Metadata/project_settings.config", JSON.stringify({
    printer_model: "Bambu Lab H3C",
    nozzle_diameter: [nozzleDia],
    nozzle_volume_type: [volume],
    filament_type: materials,
    filament_ids: ids,
    filament_colour: colours,
    curr_bed_type: "Textured PEI Plate",
    nozzle_temperature_initial_layer: materials.map(() => "220"),
    filament_extruder_variant: materials.map(() => volume === "TPU285" ? "Direct Drive TPU285" : "Direct Drive Standard"),
    ...(volume === "TPU285" ? { filament_diameter: materials.map(() => "2.85") } : {}),
    filament_self_index: materials.map((_, i) => String(i + 1)),
  }));
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, await zip.generateAsync({ type: "nodebuffer" }));
  return filePath;
}

test("BambuImplementation.print3mf sends exact H3C LAN packet for AMS-3H slots 36 & 28, external 248/255, and hand-feed note", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-lan-pkt-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const dual3mf = await makeH3c3mf(scratch, "dual.3mf", ["PLA", "PLA"], ["#FFFFFF", "#0000FF"], "0.4", "Standard", ["GFA00", "GFA00"]);
  const tpu3mf = await makeH3c3mf(scratch, "tpu.3mf", ["TPU"], ["#000000"], "0.4", "TPU285", ["GFU06"]);
  const ext2553mf = await makeH3c3mf(scratch, "ext255.3mf", ["PLA"], ["#FF0000"], "0.4", "Standard", ["GFA00"]);

  const runPrint = async (filePath, statusQueue, opts) => {
    const impl = new mods.bambu.BambuImplementation();
    const sent = [];
    let call = 0;
    impl.getSafetyStatus = async () => statusQueue[Math.min(call++, statusQueue.length - 1)];
    impl.ftpUpload = async () => {};
    impl.getPrinter = async () => ({ publish: async (payload) => { sent.push(payload); } });
    impl.watchDispatch = () => ({ dispose: () => {} });
    impl.settleRecorded = async () => ({ state: "confirmed", status: "RUNNING" });
    const res = await impl.print3mf("192.0.2.10", "32X00A000000001", "12345678", {
      projectName: "test",
      filePath,
      plateIndex: 0,
      bambuModel: "h3c",
      bedType: "textured_plate",
      ...opts,
    });
    return { res, sent };
  };

  // 1. AMS-3H slots 36 & 28: exact ams_mapping2 {32,8}/{32,0}, ftp:// two slashes, boolean timelapse
  const { sent: sentAms } = await runPrint(dual3mf, [fullH3cStatus()], {
    useAMS: true,
    amsSlots: [36, 28],
    timelapse: false,
  });
  assert.equal(sentAms.length, 1);
  const p = sentAms[0].print;
  assert.deepEqual(p.ams_mapping, [36, 28]);
  assert.deepEqual(p.ams_mapping2, [{ ams_id: 32, slot_id: 8 }, { ams_id: 32, slot_id: 0 }]);
  assert.match(p.url, /^ftp:\/\/[^/]/, "H3C url must use ftp://name (2 slashes)");
  assert.strictEqual(p.timelapse, false, "H3C timelapse must be boolean");
  assert.strictEqual(p.use_ams, true);

  // 2. External dock 1 (255): ams_mapping [-1], ams_mapping2 [{255, 0}]
  const { sent: sentExt255 } = await runPrint(ext2553mf, [fullH3cStatus({ slot0External: true })], {
    useAMS: false,
    amsSlots: [255],
  });
  assert.deepEqual(sentExt255[0].print.ams_mapping, [-1]);
  assert.deepEqual(sentExt255[0].print.ams_mapping2, [{ ams_id: 255, slot_id: 0 }]);

  // 2b. External dock 9 (247) & dock 2 (254): ams_mapping [247, -1], ams_mapping2 [{247, 0}, {254, 0}]
  const { sent: sentExt247_254 } = await runPrint(dual3mf, [fullH3cStatus({ ext247And254: true })], {
    useAMS: false,
    amsSlots: [247, 254],
  });
  assert.deepEqual(sentExt247_254[0].print.ams_mapping, [247, -1]);
  assert.deepEqual(sentExt247_254[0].print.ams_mapping2, [{ ams_id: 247, slot_id: 0 }, { ams_id: 254, slot_id: 0 }]);

  // 3. Empty TPU285 external dock 8 (248): ams_mapping [248], ams_mapping2 [{248, 0}], manualFeedSlots + note
  const { res: resTpu, sent: sentTpu } = await runPrint(tpu3mf, [fullH3cStatus({ dock7Empty: true })], {
    useAMS: true,
    amsSlots: [248],
  });
  assert.deepEqual(sentTpu[0].print.ams_mapping, [248]);
  assert.deepEqual(sentTpu[0].print.ams_mapping2, [{ ams_id: 248, slot_id: 0 }]);
  assert.deepEqual(resTpu.manualFeedSlots, [248]);
  assert.match(resTpu.message, /pause|load/i);
});

test("BambuImplementation.print3mf refuses H3C storage/auth failures and mid-upload spool swaps before dispatch", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-refusal-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const one3mf = await makeH3c3mf(scratch, "one.3mf", ["PLA"], ["#FFFFFF"], "0.4", "Standard", ["GFA00"]);

  const attempt = async (statusQueue, extra = {}) => {
    const impl = new mods.bambu.BambuImplementation();
    let uploaded = 0;
    let mqttSent = 0;
    let call = 0;
    impl.getSafetyStatus = async () => statusQueue[Math.min(call++, statusQueue.length - 1)];
    impl.ftpUpload = async () => { uploaded++; };
    impl.getPrinter = async () => ({ publish: async () => { mqttSent++; } });
    impl.watchDispatch = () => ({ dispose: () => {} });
    impl.settleRecorded = async () => ({ state: "confirmed", status: "RUNNING" });
    await assert.rejects(
      impl.print3mf("192.0.2.10", "32X00A000000001", "12345678", {
        projectName: "test",
        filePath: one3mf,
        plateIndex: 0,
        bambuModel: "h3c",
        bedType: "textured_plate",
        useAMS: true,
        amsSlots: [36],
        ...extra,
      }),
    );
    return { uploaded, mqttSent };
  };

  // Read-only USB refused before upload
  const ro = await attempt([fullH3cStatus({ storage: "read_only" })]);
  assert.equal(ro.uploaded, 0);
  assert.equal(ro.mqttSent, 0);

  // Missing USB refused before upload
  const none = await attempt([fullH3cStatus({ sdcard: false, storage: "none" })]);
  assert.equal(none.uploaded, 0);
  assert.equal(none.mqttSent, 0);

  // Authorization control refused before upload
  const auth = await attempt([fullH3cStatus({ auth: true })]);
  assert.equal(auth.uploaded, 0);
  assert.equal(auth.mqttSent, 0);

  // USB pulled during upload refused before MQTT dispatch
  const pulled = await attempt([fullH3cStatus(), fullH3cStatus({ sdcard: false, storage: "none" })]);
  assert.equal(pulled.mqttSent, 0);

  // Colour swapped mid-upload refused before MQTT dispatch
  const swapColour = await attempt([fullH3cStatus(), fullH3cStatus({ dock8Colour: "FF0000FF" })]);
  assert.equal(swapColour.mqttSent, 0);

  // Product swapped mid-upload refused before MQTT dispatch
  const swapId = await attempt([fullH3cStatus(), fullH3cStatus({ dock8Id: "GFA01" })]);
  assert.equal(swapId.mqttSent, 0);

  // expectedSpools mismatch refused before upload
  const badExpected = await attempt([fullH3cStatus()], {
    expectedSpools: [{ index: 1, slot: 36, colour: "#00FF00", material: "PLA", filamentId: "GFA00" }],
  });
  assert.equal(badExpected.uploaded, 0);
  assert.equal(badExpected.mqttSent, 0);
});

test("H3C raw G-code is refused up front and set_ams_slot refuses active drying zone", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-gcode-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const gcodePath = path.join(scratch, "part.gcode");
  fs.writeFileSync(gcodePath, "G1 X0\n");
  const impl = new mods.bambu.BambuImplementation();
  let mqttSent = 0;
  impl.sendMqttCommand = async () => { mqttSent++; };

  await assert.rejects(
    impl.startJob("192.0.2.10", 8883, "32X00A000000001:12345678", "part.gcode", { bambuModel: "h3c" }),
    /H3C.*3MF|cannot print raw G-code/i,
  );
  await assert.rejects(
    impl.uploadFile("192.0.2.10", 8883, "32X00A000000001:12345678", gcodePath, "part.gcode", true, { bambuModel: "h3c" }),
    /H3C.*3MF|cannot print raw G-code/i,
  );

  // set_ams_slot during active drying (zone 0 drying, trayId 0 -> dock 1)
  impl.getSafetyStatus = async () => fullH3cStatus({ dryingState: 1 });
  const req = mods.amsSlot.buildAmsSlotRequest(
    { ams_id: 32, tray_id: 0, tray_info_idx: "GFA00", tray_type: "PLA", color: "#FFFFFF", nozzle_temp_min: 190, nozzle_temp_max: 230 },
    undefined,
    "H3C",
  );
  await assert.rejects(
    impl.setAmsSlot("192.0.2.10", "32X00A000000001", "12345678", req),
    /drying|zone|busy/i,
  );
  assert.equal(mqttSent, 0);
});

test("H3C spool proposals accept 9 external spools + AMS-3H unit 32, resolve profiles, and block busy docks", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-profiles-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bblDir = path.join(scratch, "BBL", "filament");
  fs.mkdirSync(bblDir, { recursive: true });
  fs.writeFileSync(path.join(bblDir, "Bambu PLA Basic @base.json"), JSON.stringify({
    type: "filament",
    name: "Bambu PLA Basic @base",
    from: "system",
    instantiation: "false",
    filament_id: "GFA00",
    filament_type: ["PLA"],
    compatible_printers: [],
  }));
  fs.writeFileSync(path.join(bblDir, "Bambu PLA Basic @BBL H3C.json"), JSON.stringify({
    type: "filament",
    name: "Bambu PLA Basic @BBL H3C",
    inherits: "Bambu PLA Basic @base",
    from: "system",
    instantiation: "true",
    compatible_printers: ["Bambu Lab H3C 0.4 nozzle"],
  }));

  const status = fullH3cStatus({ dryingState: 1, slot0External: true });
  assert.equal(mods.singleSpool.checkedSpoolModel(status, "h3c"), "h3c");

  const prevRoot = process.env.BAMBU_PROFILES_ROOT;
  process.env.BAMBU_PROFILES_ROOT = scratch;
  t.after(() => {
    if (prevRoot === undefined) delete process.env.BAMBU_PROFILES_ROOT;
    else process.env.BAMBU_PROFILES_ROOT = prevRoot;
    mods.bambuFilaments.clearBambuFilamentProfileCache();
  });
  mods.bambuFilaments.clearBambuFilamentProfileCache();

  const profiles = mods.bambuFilaments.bambuFilamentProfiles({ slicerType: "bambustudio" });
  const inv = mods.bambuFilaments.normalizePrinterFilamentInventory(status, profiles, "h3c", "0.4", "32X00A000000001");
  const tray36 = inv.trays.find((tr) => tr.slot === 36);
  assert.ok(tray36?.resolved_profile_path, "H3C AMS-3H tray 36 should resolve a slicing profile");
  const ext = mods.bambuFilaments.externalSpools(status, profiles, "h3c", "0.4", "32X00A000000001");
  const ext255 = ext.find((tr) => tr.slot === 255);
  assert.ok(ext255?.resolved_profile_path, "H3C external dock 1 (255) should resolve a slicing profile");

  // CounterpartService.bambuFilaments blocks dock 1 AMS-3H slot 28 because zone 0 is drying
  const fakeBambu = Object.assign(Object.create(mods.bambu.BambuImplementation.prototype), {
    getFreshFilamentStatus: async () => status,
    getStatus: async () => status,
  });
  const svc = new mods.service.CounterpartService(
    async () => fakeBambu,
    {},
    { name: "mcp-3d-printer-server", version: "test" },
    undefined,
    () => ({ slicerType: "bambustudio" }),
  );
  const target = { type: "bambu", host: "192.0.2.10", port: 8883, apiKey: "32X00A000000001:12345678", bambuModel: "h3c" };
  const result = await svc.bambuFilaments(target, { freshSpools: true, bambuModel: "h3c", nozzleDiameter: "0.4" });
  assert.equal(result.verifiedModel, "h3c");
  assert.ok(result.h3cDockIssues?.[28], "drying zone slot 28 must have a dock issue");
  assert.equal(result.h3cDockIssues?.[36], undefined, "idle dock 9 slot 36 must remain usable");
});

test("makeCounterpart3mf supports H3C plate layout", () => {
  assert.equal(mods.make3mf.plateLayoutSupported("h3c"), true);
});

test("print_3mf over mocked stdio dispatches exact H3C LAN and bambu_network bridge packets", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-stdio-dispatch-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const dual3mf = await makeH3c3mf(scratch, "dual.3mf", ["PLA", "PLA"], ["#FFFFFF", "#0000FF"], "0.4", "Standard", ["GFA00", "GFA00"]);
  const ext2553mf = await makeH3c3mf(scratch, "ext255.3mf", ["PLA"], ["#FF0000"], "0.4", "Standard", ["GFA00"]);

  const lanLog = path.join(scratch, "lan.jsonl");
  const fuluLog = path.join(scratch, "fulu.jsonl");
  const modeFile = path.join(scratch, "mode.txt");
  fs.writeFileSync(lanLog, "");
  fs.writeFileSync(fuluLog, "");
  fs.writeFileSync(modeFile, "ams");
  fs.mkdirSync(path.join(scratch, "config"), { recursive: true });
  fs.mkdirSync(path.join(scratch, "plugins"), { recursive: true });

  const bambuModUrl = pathToFileURL(path.join(distRoot, "printers/bambu.js")).href;
  const preload = `
    import fs from "node:fs";
    import { BambuImplementation } from ${JSON.stringify(bambuModUrl)};
    const modeFile = ${JSON.stringify(modeFile)};
    const lanLog = ${JSON.stringify(lanLog)};
    const buildStatus = () => {
      const mode = fs.readFileSync(modeFile, "utf8").trim();
      const now = Date.now();
      const slot0External = mode === "ext255";
      const ext247And254 = mode === "ext247_254";
      const virSlot = [];
      for (let d = 0; d < 9; d++) {
        const id = 255 - d;
        if (d === 0 && slot0External) {
          virSlot.push({ id: String(id), tray_type: "PLA", tray_info_idx: "GFA00", tray_color: "FF0000FF", tray_sub_brands: "PLA Basic", nozzle_temp_min: "190", nozzle_temp_max: "230", tray_diameter: "1.75" });
        } else if (ext247And254 && (id === 247 || id === 254)) {
          virSlot.push({ id: String(id), tray_type: "PLA", tray_info_idx: "GFA00", tray_color: id === 247 ? "FFFFFFFF" : "0000FFFF", tray_sub_brands: "PLA Basic", nozzle_temp_min: "190", nozzle_temp_max: "230", tray_diameter: "1.75" });
        } else {
          virSlot.push({ id: String(id), tray_type: "", tray_info_idx: "", tray_color: "00000000" });
        }
      }
      const raw = {
        gcode_state: "IDLE", print_error: 0, mc_print_error_code: 0, queue_total: 0, queue_number: 0,
        hms: [], ams_status: 0, sdcard: true, home_flag: 1 << 8, fun: "0", fun2: "20",
        device: {
          sn: "32X00A000000001",
          holder: { stat: 0, job: 0, info2: 1 | (1 << 1) | (0x1ff << 5) },
          nozzle: {
            state: 0,
            exist: (1 << 24) | (1 << 17) | (1 << 16),
            hc: (1 << 8) | (1 << 1) | (1 << 0),
            info: [
              { id: 16, addr_id: 0, diameter: 0.4, type: "HS01", stat: (2 << 6) | 32, sn: "SN-DOCK-1", snow: slot0External ? (255 << 8) : ((32 << 8) | 0), fila_id: "GFA00", base_type: 0 },
              { id: 17, addr_id: 1, diameter: 0.4, type: "HS01", stat: (2 << 6) | 32, sn: "SN-DOCK-2", snow: ext247And254 ? (254 << 8) : ((32 << 8) | 1), fila_id: "GFA00", base_type: 0 },
              { id: 24, addr_id: 8, diameter: 0.4, type: "HS01", stat: (2 << 6) | 32, sn: "SN-DOCK-9", snow: ext247And254 ? (247 << 8) : ((32 << 8) | 8), fila_id: "GFA00", base_type: 0 },
            ],
          },
        },
        ams: {
          ams_exist_bits: (1n << 13n).toString(16),
          tray_exist_bits: ((1n << 36n) | (1n << 28n)).toString(16),
          tray_reading_bits: "0",
          tray_read_done_bits: ((1n << 36n) | (1n << 28n)).toString(16),
          ams: [{
            id: "32", info: "6",
            zone_info: [
              { zone_id: 0, zone_slots: [0, 1, 2, 3, 4, 5, 6], info: "0", temp: 25, humidity_raw: 20, dry_time: 0, dry_sf_reason: [] },
              { zone_id: 1, zone_slots: [7, 8], info: "0", temp: 25, humidity_raw: 20, dry_time: 0, dry_sf_reason: [] },
            ],
            tray: [
              { id: "0", state: 10, tray_type: "PLA", tray_info_idx: "GFA00", tray_diameter: "1.75", tray_color: "0000FFFF", tray_sub_brands: "PLA Basic", print_status: 0, drying_temp: 55 },
              { id: "8", state: 10, tray_type: "PLA", tray_info_idx: "GFA00", tray_diameter: "1.75", tray_color: "FFFFFFFF", tray_sub_brands: "PLA Basic", print_status: 0, drying_temp: 55 },
            ],
          }],
        },
        vir_slot: virSlot,
      };
      return {
        connected: true, fresh: true, model: "H3C", serial: "32X00A000000001", status: "IDLE",
        nozzleTemp: 25, bedTemp: 25, chamberTemp: 25,
        observation: { source: "mqtt", requestedAt: now - 10, receivedAt: now, model: "h3c", serial: "32X00A000000001" },
        receivedAt: now, raw, ams: raw.ams,
      };
    };
    const P = BambuImplementation.prototype;
    P.getSafetyStatus = async () => buildStatus();
    P.getStatus = async () => buildStatus();
    P.ftpUpload = async (_h, _t, _f, remote) => { fs.appendFileSync(lanLog, JSON.stringify({ upload: remote }) + "\\n"); };
    P.getPrinter = async () => ({ publish: async (pkt) => { fs.appendFileSync(lanLog, JSON.stringify({ publish: pkt }) + "\\n"); } });
    P.watchDispatch = () => ({ dispose: () => {} });
    P.settleRecorded = async () => ({ state: "confirmed", status: "RUNNING" });
  `;
  const preloadPath = path.join(scratch, "preload.mjs");
  fs.writeFileSync(preloadPath, preload);

  const fakeFuluHost = path.join(repoRoot, "tests/fixtures/fake-fulu-host.mjs");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", preloadPath, path.join(distRoot, "index.js")],
    cwd: scratch,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      PRINTER_HOST: "192.0.2.10",
      BAMBU_SERIAL: "32X00A000000001",
      BAMBU_TOKEN: "12345678",
      BAMBU_MODEL: "h3c",
      BAMBU_DISPATCH_CHECK_MS: "0",
      BAMBU_NETWORK_BRIDGE_COMMAND: `'${process.execPath}' '${fakeFuluHost}'`,
      BAMBU_NETWORK_CONFIG_DIR: path.join(scratch, "config"),
      PJARCZAK_BAMBU_PLUGIN_DIR: path.join(scratch, "plugins"),
      FAKE_FULU_LOG: fuluLog,
    },
  });
  let startupLog = "";
  transport.stderr?.on("data", bytes => { startupLog = (startupLog + bytes).slice(-3000); });
  const client = new Client({ name: "h3c-stdio-test", version: "1.0.0" });
  try {
    await client.connect(transport);
  } catch (error) {
    await transport.close().catch(() => {});
    throw new Error("Mocked H3C MCP failed to start. " + startupLog, { cause: error });
  }
  t.after(async () => { await client.close().catch(() => {}); });

  const readLan = () => {
    const lines = fs.readFileSync(lanLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    fs.writeFileSync(lanLog, "");
    return lines;
  };
  const readFulu = () => {
    const lines = fs.readFileSync(fuluLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    fs.writeFileSync(fuluLog, "");
    return lines;
  };

  // 1. LAN stdio print_3mf with AMS-3H slots [36, 28]
  fs.writeFileSync(modeFile, "ams");
  const rAms = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: dual3mf, bambu_model: "h3c", connection_mode: "lan_mqtt_ftps", ams_slots: [36, 28], timelapse: false },
  });
  assert.equal(rAms.isError, undefined, `expected AMS-3H print_3mf to succeed: ${rAms.content?.[0]?.text}`);
  const lanAms = readLan().find((e) => e.publish)?.publish?.print;
  assert.deepEqual(lanAms.ams_mapping, [36, 28]);
  assert.deepEqual(lanAms.ams_mapping2, [{ ams_id: 32, slot_id: 8 }, { ams_id: 32, slot_id: 0 }]);
  assert.match(lanAms.url, /^ftp:\/\/[^/]/);
  assert.strictEqual(lanAms.timelapse, false);

  // 2. LAN stdio print_3mf with external dock 1 (255)
  fs.writeFileSync(modeFile, "ext255");
  const r255 = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: ext2553mf, bambu_model: "h3c", connection_mode: "lan_mqtt_ftps", ams_slots: [255], use_ams: false },
  });
  assert.equal(r255.isError, undefined, `expected external 255 print_3mf to succeed: ${r255.content?.[0]?.text}`);
  const lan255 = readLan().find((e) => e.publish)?.publish?.print;
  assert.deepEqual(lan255.ams_mapping, [-1]);
  assert.deepEqual(lan255.ams_mapping2, [{ ams_id: 255, slot_id: 0 }]);

  // 3. LAN stdio print_3mf with mismatched expected_spools is refused before any upload
  fs.writeFileSync(modeFile, "ams");
  const rMismatch = await client.callTool({
    name: "print_3mf",
    arguments: {
      three_mf_path: dual3mf,
      bambu_model: "h3c",
      connection_mode: "lan_mqtt_ftps",
      ams_slots: [36, 28],
      expected_spools: [{ index: 1, slot: 36, colour: "#00FF00", material: "PLA", filamentId: "GFA00" }],
    },
  });
  assert.equal(rMismatch.isError, true);
  assert.equal(readLan().length, 0, "expected_spools mismatch must refuse before upload/MQTT");

  // 4. bambu_network bridge print_3mf with external dock spools [247, 254] and use_ams:false
  fs.writeFileSync(modeFile, "ext247_254");
  const rBridgeExt = await client.callTool({
    name: "print_3mf",
    arguments: {
      three_mf_path: dual3mf,
      bambu_model: "h3c",
      connection_mode: "bambu_network",
      connection_type: "lan",
      ams_slots: [247, 254],
      use_ams: false,
    },
  });
  assert.equal(rBridgeExt.isError, undefined, `expected bridge ext 247/254 to succeed: ${rBridgeExt.content?.[0]?.text}`);
  const bridgeExtParams = readFulu().find((e) => /start_/.test(e.method ?? ""))?.payload?.params;
  assert.ok(bridgeExtParams, "expected bridge start_local_print payload");
  assert.equal(bridgeExtParams.ams_mapping, "[247,-1]");
  assert.equal(bridgeExtParams.ams_mapping2, JSON.stringify([{ ams_id: 247, slot_id: 0 }, { ams_id: 254, slot_id: 0 }]));
  assert.equal(bridgeExtParams.nozzles_info, "[]");

  // 5. bambu_network bridge print_3mf with AMS-3H slots [36, 28]
  fs.writeFileSync(modeFile, "ams");
  const rBridgeAms = await client.callTool({
    name: "print_3mf",
    arguments: {
      three_mf_path: dual3mf,
      bambu_model: "h3c",
      connection_mode: "bambu_network",
      connection_type: "lan",
      ams_slots: [36, 28],
    },
  });
  assert.equal(rBridgeAms.isError, undefined, `expected bridge AMS-3H [36,28] to succeed: ${rBridgeAms.content?.[0]?.text}`);
  const bridgeAmsParams = readFulu().find((e) => /start_/.test(e.method ?? ""))?.payload?.params;
  assert.ok(bridgeAmsParams, "expected bridge start_local_print payload");
  assert.equal(bridgeAmsParams.ams_mapping, "[36,28]");
  assert.equal(bridgeAmsParams.ams_mapping2, JSON.stringify([{ ams_id: 32, slot_id: 8 }, { ams_id: 32, slot_id: 0 }]));
  assert.equal(bridgeAmsParams.nozzles_info, "[]");
});

test("H3C designContext advertises mixedNozzleDiameters and sameFlowRequired from multi_nozzle_rules.json", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-rack-rules-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const profilesRoot = path.join(scratch, "profiles");
  const infoDir = path.join(scratch, "info");
  fs.mkdirSync(path.join(profilesRoot, "BBL", "filament"), { recursive: true });
  fs.mkdirSync(infoDir, { recursive: true });

  const prevRoot = process.env.BAMBU_PROFILES_ROOT;
  process.env.BAMBU_PROFILES_ROOT = profilesRoot;
  t.after(() => {
    if (prevRoot === undefined) delete process.env.BAMBU_PROFILES_ROOT;
    else process.env.BAMBU_PROFILES_ROOT = prevRoot;
  });

  const svc = new mods.service.CounterpartService(
    async () => ({}),
    {},
    { name: "mcp-3d-printer-server", version: "test" },
    undefined,
    () => ({ slicerType: "bambustudio" }),
  );
  const h3cTarget = { type: "bambu", host: "127.0.0.1", port: 8883, apiKey: "32X00A000000001:token", bambuModel: "h3c" };

  // Without multi_nozzle_rules.json: mixedNozzleDiameters=false, sameFlowRequired=true
  const withoutRules = await svc.designContext(h3cTarget, true);
  assert.deepEqual(withoutRules.slicing, { mixedNozzleDiameters: false, sameFlowRequired: true, mixedAmsAndExternal: true });

  // With valid H3C multi_nozzle_rules.json: mixedNozzleDiameters=true, sameFlowRequired=false
  fs.writeFileSync(path.join(infoDir, "multi_nozzle_rules.json"), JSON.stringify({
    printer_models: {
      "Bambu Lab H3C": { "0.2": {}, "0.4": {}, "0.6": {}, "0.8": {} },
    },
  }));
  const withRules = await svc.designContext(h3cTarget, true);
  assert.deepEqual(withRules.slicing, { mixedNozzleDiameters: true, sameFlowRequired: false, mixedAmsAndExternal: true });
});

test("H3C mocked stdio covers mixed-size sliced proposals, flow mismatch, per_filament_nozzles, bridge try_emmc_print, and hand-feed notes", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-parity-stdio-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  // Build isolated BBL profile tree with H3C 0.4 Standard, 0.6 High Flow, and 0.4 TPU285 + multi_nozzle_rules.json
  const profilesRoot = path.join(scratch, "profiles");
  const filDir = path.join(profilesRoot, "BBL", "filament");
  const infoDir = path.join(scratch, "info");
  fs.mkdirSync(filDir, { recursive: true });
  fs.mkdirSync(infoDir, { recursive: true });
  fs.writeFileSync(path.join(infoDir, "multi_nozzle_rules.json"), JSON.stringify({
    printer_models: { "Bambu Lab H3C": { "0.2": {}, "0.4": {}, "0.6": {}, "0.8": {} } },
  }));
  fs.writeFileSync(path.join(filDir, "Bambu PLA Basic @base.json"), JSON.stringify({
    type: "filament", name: "Bambu PLA Basic @base", from: "system", instantiation: "false",
    filament_id: "GFA00", filament_type: ["PLA"], filament_diameter: ["1.75"],
    filament_extruder_variant: ["Direct Drive Standard", "Direct Drive High Flow"],
    compatible_printers: [],
  }));
  fs.writeFileSync(path.join(filDir, "Bambu PLA Basic @BBL H3C.json"), JSON.stringify({
    type: "filament", name: "Bambu PLA Basic @BBL H3C", inherits: "Bambu PLA Basic @base",
    from: "system", instantiation: "true",
    compatible_printers: ["Bambu Lab H3C 0.4 nozzle", "Bambu Lab H3C 0.6 nozzle"],
  }));
  fs.writeFileSync(path.join(filDir, "Bambu TPU 75A @base.json"), JSON.stringify({
    type: "filament", name: "Bambu TPU 75A @base", from: "system", instantiation: "false",
    filament_id: "GFU06", filament_type: ["TPU"], filament_diameter: ["2.85"],
    filament_extruder_variant: ["Direct Drive TPU285"],
    compatible_printers: [],
  }));
  fs.writeFileSync(path.join(filDir, "Bambu TPU 75A @BBL H3C.json"), JSON.stringify({
    type: "filament", name: "Bambu TPU 75A @BBL H3C", inherits: "Bambu TPU 75A @base",
    from: "system", instantiation: "true",
    compatible_printers: ["Bambu Lab H3C 0.4 nozzle"],
  }));

  // Build mixed-nozzle sliced 3MF: filament 1 = 0.4 Standard PLA (group 0), filament 2 = 0.6 High Flow PLA (group 1)
  const mixedZip = new JSZip();
  mixedZip.file("3D/3dmodel.model", '<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources/><build/></model>');
  mixedZip.file("Metadata/plate_1.gcode", [
    "; printer_model = Bambu Lab H3C",
    "; nozzle_diameter = 0.4",
    "; nozzle_volume_type = Standard",
    "; filament_map_mode = Nozzle Manual",
    "; multi_nozzle_diameter_mode = 1",
    "; extruder_nozzle_count = 2",
    "; extruder_nozzle_diameter = 0.4,0.6",
    "; extruder_nozzle_volume_type = Standard,High Flow",
    "; filament_type = PLA;PLA",
    "; filament_map = 1,1",
    "; physical_extruder_map = 0",
    "; filament_nozzle_map = 0,1",
    "; filament_volume_map = 0,1",
    "; filament_diameter_map = 0.4,0.6",
    "; extruder_type = Direct Drive",
    "; filament_extruder_variant = Direct Drive Standard,Direct Drive High Flow",
    "; filament_self_index = 1,2",
    "; filament_colour = #0000FF;#FFFFFF",
    "; curr_bed_type = Textured PEI Plate",
    "; EXECUTABLE_BLOCK_START",
    "T0", "M104 S220", "M109 S220",
    "T1", "M104 S220", "M109 S220",
    "M140 S55", "G1 X20 Y20 Z0.2 E1",
  ].join("\n") + "\n");
  mixedZip.file("Metadata/plate_1.json", JSON.stringify({ filament_ids: [0, 1] }));
  mixedZip.file("Metadata/project_settings.config", JSON.stringify({
    printer_model: "Bambu Lab H3C",
    nozzle_diameter: ["0.4"],
    nozzle_volume_type: ["Standard"],
    filament_map_mode: "Nozzle Manual",
    multi_nozzle_diameter_mode: "1",
    extruder_nozzle_count: ["2"],
    extruder_nozzle_diameter: ["0.4", "0.6"],
    extruder_nozzle_volume_type: ["Standard", "High Flow"],
    filament_type: ["PLA", "PLA"],
    filament_ids: ["GFA00", "GFA00"],
    filament_colour: ["#0000FF", "#FFFFFF"],
    curr_bed_type: "Textured PEI Plate",
    nozzle_temperature_initial_layer: ["220", "220"],
    filament_extruder_variant: ["Direct Drive Standard", "Direct Drive High Flow"],
    filament_self_index: ["1", "2"],
    filament_diameter_map: ["0.4", "0.6"],
    filament_volume_map: ["0", "1"],
    filament_nozzle_map: ["0", "1"],
  }));
  const mixed3mf = path.join(scratch, "mixed_04std_06hf.3mf");
  fs.writeFileSync(mixed3mf, await mixedZip.generateAsync({ type: "nodebuffer" }));

  // Build TPU285 sliced 3MF (for empty dock 8 hand-feed + bridge try_emmc_print)
  const tpu3mf = await makeH3c3mf(scratch, "tpu285.3mf", ["TPU"], ["#000000"], "0.4", "TPU285", ["GFU06"]);

  const fuluLog = path.join(scratch, "fulu.jsonl");
  const modeFile = path.join(scratch, "mode.txt");
  fs.writeFileSync(fuluLog, "");
  fs.writeFileSync(modeFile, "mixed_normal");
  fs.mkdirSync(path.join(scratch, "config"), { recursive: true });
  fs.mkdirSync(path.join(scratch, "plugins"), { recursive: true });

  const bambuModUrl = pathToFileURL(path.join(distRoot, "printers/bambu.js")).href;
  const preload = `
    import fs from "node:fs";
    import { BambuImplementation } from ${JSON.stringify(bambuModUrl)};
    const modeFile = ${JSON.stringify(modeFile)};
    const buildStatus = () => {
      const mode = fs.readFileSync(modeFile, "utf8").trim();
      const now = Date.now();
      const noUsb = mode === "no_usb";
      const hfOnly04 = mode === "hf_04";
      const virSlot = [];
      for (let d = 0; d < 9; d++) {
        const id = 255 - d;
        if (d === 7) {
          virSlot.push({ id: String(id), tray_type: "TPU", tray_info_idx: "GFU06", tray_color: "000000FF", tray_sub_brands: "TPU 75A", nozzle_temp_min: "210", nozzle_temp_max: "240", tray_diameter: "2.85" });
        } else {
          virSlot.push({ id: String(id), tray_type: "", tray_info_idx: "", tray_color: "00000000" });
        }
      }
      const raw = {
        gcode_state: "IDLE", print_error: 0, mc_print_error_code: 0, queue_total: 0, queue_number: 0,
        hms: [], ams_status: 0,
        sdcard: !noUsb,
        home_flag: noUsb ? 0 : (1 << 8),
        fun: "0",
        fun2: "21",
        device: {
          sn: "32X00A000000001",
          holder: { stat: 0, job: 0, info2: 1 | (1 << 1) | (0x1ff << 5) },
          nozzle: {
            state: 0,
            exist: (1 << 24) | (1 << 23) | (1 << 16),
            hc: (1 << 8) | (1 << 7) | (1 << 0),
            info: [
              // Dock 1 (slot 28): 0.4 Standard (or 0.4 High Flow in hf_04 mode)
              { id: 16, addr_id: 0, diameter: 0.4, type: hfOnly04 ? "HH01" : "HS01", stat: (2 << 6) | 32, sn: "SN-DOCK-1", snow: (32 << 8) | 0, fila_id: "GFA00", base_type: 0 },
              // Dock 8 (slot 248): 0.4 TPU285 empty (requires hand-feed)
              { id: 23, addr_id: 7, diameter: 0.4, type: "HT01", stat: 0, sn: "SN-DOCK-8", snow: (248 << 8) | 0xff, fila_id: "", base_type: 0 },
              // Dock 9 (slot 36): 0.6 High Flow (or 0.4 High Flow in hf_04 mode)
              { id: 24, addr_id: 8, diameter: hfOnly04 ? 0.4 : 0.6, type: "HH01", stat: (2 << 6) | 32, sn: "SN-DOCK-9", snow: (32 << 8) | 8, fila_id: "GFA00", base_type: 0 },
            ],
          },
        },
        ams: {
          ams_exist_bits: (1n << 13n).toString(16),
          tray_exist_bits: ((1n << 36n) | (1n << 28n)).toString(16),
          tray_reading_bits: "0",
          tray_read_done_bits: ((1n << 36n) | (1n << 28n)).toString(16),
          ams: [{
            id: "32", info: "6",
            zone_info: [
              { zone_id: 0, zone_slots: [0, 1, 2, 3, 4, 5, 6], info: "0", temp: 25, humidity_raw: 20, dry_time: 0, dry_sf_reason: [] },
              { zone_id: 1, zone_slots: [7, 8], info: "0", temp: 25, humidity_raw: 20, dry_time: 0, dry_sf_reason: [] },
            ],
            tray: [
              { id: "0", state: 10, tray_type: "PLA", tray_info_idx: "GFA00", tray_diameter: "1.75", tray_color: "0000FFFF", tray_sub_brands: "PLA Basic", print_status: 0, drying_temp: 55 },
              { id: "8", state: 10, tray_type: "PLA", tray_info_idx: "GFA00", tray_diameter: "1.75", tray_color: "FFFFFFFF", tray_sub_brands: "PLA Basic", print_status: 0, drying_temp: 55 },
            ],
          }],
        },
        vir_slot: virSlot,
      };
      return {
        connected: true, fresh: true, model: "H3C", serial: "32X00A000000001", status: "IDLE",
        nozzleTemp: 25, bedTemp: 25, chamberTemp: 25,
        observation: { source: "mqtt", requestedAt: now - 10, receivedAt: now, model: "h3c", serial: "32X00A000000001" },
        receivedAt: now, raw, ams: raw.ams,
      };
    };
    const P = BambuImplementation.prototype;
    P.getSafetyStatus = async () => buildStatus();
    P.getFreshFilamentStatus = async () => buildStatus();
    P.getStatus = async () => buildStatus();
  `;
  const preloadPath = path.join(scratch, "preload.mjs");
  fs.writeFileSync(preloadPath, preload);

  const fakeFuluHost = path.join(repoRoot, "tests/fixtures/fake-fulu-host.mjs");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", preloadPath, path.join(distRoot, "index.js")],
    cwd: scratch,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      PRINTER_HOST: "192.0.2.10",
      BAMBU_SERIAL: "32X00A000000001",
      BAMBU_TOKEN: "12345678",
      BAMBU_MODEL: "h3c",
      BAMBU_PROFILES_ROOT: profilesRoot,
      SLICER_TYPE: "bambustudio",
      BAMBU_DISPATCH_CHECK_MS: "0",
      BAMBU_NETWORK_BRIDGE_COMMAND: `'${process.execPath}' '${fakeFuluHost}'`,
      BAMBU_NETWORK_CONFIG_DIR: path.join(scratch, "config"),
      PJARCZAK_BAMBU_PLUGIN_DIR: path.join(scratch, "plugins"),
      FAKE_FULU_LOG: fuluLog,
    },
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "h3c-parity-test", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => { await client.close().catch(() => {}); });

  const readFulu = () => {
    const lines = fs.readFileSync(fuluLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    fs.writeFileSync(fuluLog, "");
    return lines;
  };

  // #1: Sliced mixed-size plate (0.4 Standard + 0.6 High Flow) proposes [28, 36], accepts explicit 36, and offers TPU285 248 with manualFeedNote
  fs.writeFileSync(modeFile, "mixed_normal");
  const rMixed = await client.callTool({
    name: "counterpart_propose_filaments",
    arguments: {
      bambu_model: "h3c",
      nozzle_diameter: "0.4",
      sliced: true,
      sliced_project: { three_mf_path: mixed3mf, plate_index: 0 },
      filaments: [
        { index: 1, name: "Base", colour: "#0000FF", material: "PLA" },
        { index: 2, name: "Top", colour: "#FFFFFF", material: "PLA" },
      ],
    },
  });
  assert.equal(rMixed.isError, undefined, `mixed sliced proposal failed: ${rMixed.content?.[0]?.text}`);
  const mixedProp = rMixed.structuredContent;
  assert.deepEqual(mixedProp.problems, []);
  assert.deepEqual(mixedProp.mapping, [{ index: 1, slot: 28 }, { index: 2, slot: 36 }]);
  assert.equal(mixedProp.mixedFeeds, true);

  // Explicit choice of slot 36 (0.6 HF) is accepted for filament 2
  const rChosen36 = await client.callTool({
    name: "counterpart_propose_filaments",
    arguments: {
      bambu_model: "h3c",
      nozzle_diameter: "0.4",
      sliced: true,
      sliced_project: { three_mf_path: mixed3mf, plate_index: 0 },
      filaments: [
        { index: 1, name: "Base", colour: "#0000FF", material: "PLA" },
        { index: 2, name: "Top", colour: "#FFFFFF", material: "PLA" },
      ],
      chosen: [
        { index: 1, slot: 28 },
        { index: 2, slot: 36 },
      ],
    },
  });
  assert.equal(rChosen36.isError, undefined);
  assert.deepEqual(rChosen36.structuredContent.problems, []);
  assert.deepEqual(rChosen36.structuredContent.mapping, [{ index: 1, slot: 28 }, { index: 2, slot: 36 }]);

  // #1 + #5: Sliced TPU285 plate offers slot 248 with manualFeedNote
  const rTpuProp = await client.callTool({
    name: "counterpart_propose_filaments",
    arguments: {
      bambu_model: "h3c",
      nozzle_diameter: "0.4",
      sliced: true,
      sliced_project: { three_mf_path: tpu3mf, plate_index: 0 },
      filaments: [{ index: 1, name: "Flex", colour: "#000000", material: "TPU" }],
    },
  });
  assert.equal(rTpuProp.isError, undefined);
  const tpuTray = rTpuProp.structuredContent.trays.find((tr) => tr.slot === 248);
  assert.ok(tpuTray, "TPU285 external slot 248 must be offered");
  assert.match(tpuTray.manualFeedNote ?? "", /pause|load|feed/i);

  // #3: Unsliced proposals compare nozzle flow: High Flow dock blocked under Standard, accepted under nozzle_volume_type:"high_flow"
  fs.writeFileSync(modeFile, "hf_04");
  const rFlowStd = await client.callTool({
    name: "counterpart_propose_filaments",
    arguments: {
      bambu_model: "h3c",
      nozzle_diameter: "0.4",
      filaments: [{ index: 1, name: "Part", colour: "#0000FF", material: "PLA" }],
    },
  });
  assert.equal(rFlowStd.isError, undefined);
  assert.equal(rFlowStd.structuredContent.trays.length, 0, "High Flow docks must be blocked for Standard slice");
  assert.match(rFlowStd.structuredContent.problems[0]?.message ?? "", /flow/i);

  const rFlowHf = await client.callTool({
    name: "counterpart_propose_filaments",
    arguments: {
      bambu_model: "h3c",
      nozzle_diameter: "0.4",
      nozzle_volume_type: "high_flow",
      filaments: [
        { index: 1, name: "A", colour: "#0000FF", material: "PLA" },
        { index: 2, name: "B", colour: "#FFFFFF", material: "PLA" },
      ],
    },
  });
  assert.equal(rFlowHf.isError, undefined);
  assert.deepEqual(rFlowHf.structuredContent.problems, []);
  // #1 (distinct): unsliced H3C assigns two separate docks [28, 36], never [28, 28]
  assert.deepEqual(rFlowHf.structuredContent.mapping, [{ index: 1, slot: 28 }, { index: 2, slot: 36 }]);

  // #4: per_filament_nozzles returns each dock's nozzle (0.4 Standard + 0.6 High Flow + 0.4 TPU285)
  fs.writeFileSync(modeFile, "mixed_normal");
  const rPerNozzle = await client.callTool({
    name: "counterpart_propose_filaments",
    arguments: {
      bambu_model: "h3c",
      nozzle_diameter: "0.4",
      per_filament_nozzles: true,
      filaments: [
        { index: 1, name: "Base", colour: "#0000FF", material: "PLA" },
        { index: 2, name: "Top", colour: "#FFFFFF", material: "PLA" },
      ],
    },
  });
  assert.equal(rPerNozzle.isError, undefined);
  const perTrays = rPerNozzle.structuredContent.trays;
  assert.deepEqual(perTrays.find((tr) => tr.slot === 28)?.nozzle, { diameter: 0.4, flow: "standard" });
  assert.deepEqual(perTrays.find((tr) => tr.slot === 36)?.nozzle, { diameter: 0.6, flow: "high_flow" });
  assert.deepEqual(perTrays.find((tr) => tr.slot === 248)?.nozzle, { diameter: 0.4, flow: "tpu285" });
  assert.match(perTrays.find((tr) => tr.slot === 248)?.manualFeedNote ?? "", /pause|load|feed/i);
  assert.deepEqual(rPerNozzle.structuredContent.mapping, [{ index: 1, slot: 28 }, { index: 2, slot: 36 }]);

  // #2 + #5: bambu_network bridge sets try_emmc_print:true when no USB & internal supported, and returns manualFeedSlots + hand-feed note
  fs.writeFileSync(modeFile, "no_usb");
  const rBridgeNoUsb = await client.callTool({
    name: "print_3mf",
    arguments: {
      three_mf_path: tpu3mf,
      bambu_model: "h3c",
      connection_mode: "bambu_network",
      connection_type: "lan",
      ams_slots: [248],
    },
  });
  assert.equal(rBridgeNoUsb.isError, undefined, `bridge no-USB TPU285 failed: ${rBridgeNoUsb.content?.[0]?.text}`);
  const bridgeNoUsbParams = readFulu().find((e) => /start_/.test(e.method ?? ""))?.payload?.params;
  assert.strictEqual(bridgeNoUsbParams?.try_emmc_print, true, "bridge must set try_emmc_print:true when H3C has no USB and supports internal storage");
  assert.equal(bridgeNoUsbParams.auto_flow_cali, 0, "a TPU-only plate must default to flow calibration off");
  assert.equal(bridgeNoUsbParams.task_flow_cali, false);
  const bridgePayload = JSON.parse(rBridgeNoUsb.content[0].text);
  assert.deepEqual(bridgePayload.manualFeedSlots, [248]);
  assert.match(bridgePayload.message, /pause|load|feed/i);

  // #2: With normal USB, bridge sets try_emmc_print:false by default
  fs.writeFileSync(modeFile, "mixed_normal");
  const rBridgeWithUsb = await client.callTool({
    name: "print_3mf",
    arguments: {
      flow_calibration: true,
      three_mf_path: tpu3mf,
      bambu_model: "h3c",
      connection_mode: "bambu_network",
      connection_type: "lan",
      ams_slots: [248],
    },
  });
  assert.equal(rBridgeWithUsb.isError, undefined);
  const bridgeWithUsbParams = readFulu().find((e) => /start_/.test(e.method ?? ""))?.payload?.params;
  assert.equal(bridgeWithUsbParams.auto_flow_cali, 1, "an explicit send choice takes precedence");
  assert.equal(bridgeWithUsbParams.task_flow_cali, true);
  assert.strictEqual(bridgeWithUsbParams?.try_emmc_print, false, "bridge must keep try_emmc_print:false when USB drive is normal");
});

test("assertLanBridgeStorage refuses only genuinely unwritable LAN bridge storage targets", () => {
  const { assertLanBridgeStorage, reportedInternalPrintingSupported } = mods.printerState;
  assert.equal(reportedInternalPrintingSupported({ fun2: "1" }), true);
  assert.equal(reportedInternalPrintingSupported({ fun2: "20" }), false);
  assert.equal(reportedInternalPrintingSupported({}), undefined);

  // Known unavailable or read-only USB + explicitly unavailable eMMC -> refuse
  assert.throws(() => assertLanBridgeStorage({ sdcard: false, home_flag: 0, fun2: "0" }, false, false), /no ready SD card or USB drive.*eMMC/i);
  assert.throws(() => assertLanBridgeStorage({ sdcard: true, home_flag: 3 << 8, fun2: "0" }, false, false), /read-only or abnormal.*eMMC/i);
  // Explicit try_emmc_print:true when eMMC explicitly unavailable -> refuse
  assert.throws(() => assertLanBridgeStorage({ sdcard: true, home_flag: 1 << 8, fun2: "0" }, true, true), /eMMC.*not available/i);
  // Explicit try_emmc_print:false when USB unavailable/read-only (even if eMMC is available) -> refuse
  assert.throws(() => assertLanBridgeStorage({ sdcard: false, home_flag: 0, fun2: "1" }, false, true), /try_emmc_print is false/i);
  assert.throws(() => assertLanBridgeStorage({ sdcard: true, home_flag: 3 << 8, fun2: "1" }, false, true), /try_emmc_print is false/i);

  // Allowed cases: valid USB, eMMC available with tryEmmcPrint:true, unknown/unreported storage, printer-owned internal media (unreported fun2)
  assert.doesNotThrow(() => assertLanBridgeStorage({ sdcard: true, home_flag: 1 << 8, fun2: "0" }, false, false));
  assert.doesNotThrow(() => assertLanBridgeStorage({ sdcard: false, home_flag: 0, fun2: "1" }, true, false));
  assert.doesNotThrow(() => assertLanBridgeStorage({ sdcard: true, home_flag: 3 << 8, fun2: "1" }, true, false));
  assert.doesNotThrow(() => assertLanBridgeStorage({}, false, false));
  assert.doesNotThrow(() => assertLanBridgeStorage({ sdcard: false, home_flag: 0 }, false, false));
  assert.doesNotThrow(() => assertLanBridgeStorage({ sdcard: false, home_flag: 0 }, false, true));
  assert.doesNotThrow(() => assertLanBridgeStorage({ sdcard: false, home_flag: 0 }, true, true));
});

test("mocked stdio print_3mf enforces H3C & single-nozzle mapping rules, boolean try_emmc_print, and LAN vs cloud storage", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "h3c-r4-matrix-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const oneH3c = await makeH3c3mf(scratch, "one_h3c.3mf", ["PLA"], ["#FFFFFF"], "0.4", "Standard", ["GFA00"]);
  // Build a simple P1S 1-material 3MF
  const p1sZip = new JSZip();
  p1sZip.file("3D/3dmodel.model", '<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources/><build/></model>');
  p1sZip.file("Metadata/plate_1.gcode", [
    "; printer_model = Bambu Lab P1S",
    "; nozzle_diameter = 0.4",
    "; filament_type = PLA",
    "; filament_colour = #FFFFFF",
    "; curr_bed_type = Textured PEI Plate",
    "; EXECUTABLE_BLOCK_START",
    "M104 S220", "M109 S220", "M140 S55", "G1 X20 Y20 Z0.2 E1",
  ].join("\n") + "\n");
  p1sZip.file("Metadata/plate_1.json", JSON.stringify({ filament_ids: [0] }));
  p1sZip.file("Metadata/project_settings.config", JSON.stringify({
    printer_model: "Bambu Lab P1S",
    nozzle_diameter: ["0.4"],
    filament_type: ["PLA"],
    filament_ids: ["GFA00"],
    filament_colour: ["#FFFFFF"],
    curr_bed_type: "Textured PEI Plate",
  }));
  const oneP1s = path.join(scratch, "one_p1s.3mf");
  fs.writeFileSync(oneP1s, await p1sZip.generateAsync({ type: "nodebuffer" }));

  const fuluLog = path.join(scratch, "fulu.jsonl");
  const modeFile = path.join(scratch, "mode.txt");
  fs.writeFileSync(fuluLog, "");
  fs.writeFileSync(modeFile, "h3c_usb");
  fs.mkdirSync(path.join(scratch, "config"), { recursive: true });
  fs.mkdirSync(path.join(scratch, "plugins"), { recursive: true });

  const bambuModUrl = pathToFileURL(path.join(distRoot, "printers/bambu.js")).href;
  const preload = `
    import fs from "node:fs";
    import { BambuImplementation } from ${JSON.stringify(bambuModUrl)};
    const modeFile = ${JSON.stringify(modeFile)};
    const buildStatus = () => {
      const mode = fs.readFileSync(modeFile, "utf8").trim();
      const now = Date.now();
      if (mode === "p1s") {
        const raw = {
          model_id: "C12",
          gcode_state: "IDLE", print_error: 0, mc_print_error_code: 0, hms: [], queue_total: 0, queue_number: 0,
          sdcard: true, home_flag: 1 << 8,
          nozzle_diameter: "0.4", nozzle_type: "stainless_steel",
          ams: { ams_exist_bits: "1", tray_exist_bits: "1", tray_reading_bits: "0", tray_read_done_bits: "1",
            ams: [{ id: "0", tray: [{ id: "0", state: 10, tray_type: "PLA", tray_info_idx: "GFA00", tray_color: "FFFFFFFF", nozzle_temp_min: "190", nozzle_temp_max: "230" }] }] },
          vt_tray: { id: "254", tray_type: "PLA", tray_info_idx: "GFA00", tray_color: "FFFFFFFF", nozzle_temp_min: "190", nozzle_temp_max: "230" },
        };
        return {
          connected: true, fresh: true, model: "P1S", serial: "01P00A000000001", status: "IDLE",
          observation: { source: "mqtt", requestedAt: now - 10, receivedAt: now, model: "p1s", serial: "01P00A000000001" },
          receivedAt: now, raw, ams: raw.ams,
        };
      }
      const ext247 = mode === "h3c_ext247";
      const storageRaw = mode === "h3c_none_noemmc" ? { sdcard: false, home_flag: 0, fun2: "0" }
        : mode === "h3c_ro_noemmc" ? { sdcard: true, home_flag: 3 << 8, fun2: "0" }
        : mode === "h3c_none_emmc" ? { sdcard: false, home_flag: 0, fun2: "1" }
        : mode === "h3c_none_unrep" ? { sdcard: false, home_flag: 0 }
        : { sdcard: true, home_flag: 1 << 8, fun2: "1" };
      const virSlot = Array.from({ length: 9 }, (_, d) => {
        const id = 255 - d;
        return (id === 247 || id === 254)
          ? { id: String(id), tray_type: "PLA", tray_info_idx: "GFA00", tray_color: "FFFFFFFF", tray_diameter: "1.75", nozzle_temp_min: "190", nozzle_temp_max: "230" }
          : { id: String(id), tray_type: "", tray_info_idx: "", tray_color: "00000000" };
      });
      const raw = {
        gcode_state: "IDLE", print_error: 0, mc_print_error_code: 0, hms: [], queue_total: 0, queue_number: 0,
        ams_status: 0, fun: "0", ...storageRaw,
        device: {
          sn: "32X00A000000001",
          holder: { stat: 0, job: 0, info2: 1 | (1 << 1) | (0x1ff << 5) },
          nozzle: {
            state: 0, exist: (1 << 24) | (1 << 17), hc: (1 << 8) | (1 << 1),
            info: [
              { id: 17, addr_id: 1, diameter: 0.4, type: "HS01", stat: (2 << 6) | 32, sn: "SN-D2", snow: 254 << 8, fila_id: "GFA00", base_type: 0 },
              { id: 24, addr_id: 8, diameter: 0.4, type: "HS01", stat: (2 << 6) | 32, sn: "SN-D9", snow: ext247 ? (247 << 8) : ((32 << 8) | 8), fila_id: "GFA00", base_type: 0 },
            ],
          },
        },
        ams: {
          ams_exist_bits: (1n << 13n).toString(16), tray_exist_bits: (1n << 36n).toString(16),
          tray_reading_bits: "0", tray_read_done_bits: (1n << 36n).toString(16),
          ams: [{ id: "32", info: "6",
            zone_info: [
              { zone_id: 0, zone_slots: [0, 1, 2, 3, 4, 5, 6], info: "0", temp: 25, humidity_raw: 20, dry_time: 0, dry_sf_reason: [] },
              { zone_id: 1, zone_slots: [7, 8], info: "0", temp: 25, humidity_raw: 20, dry_time: 0, dry_sf_reason: [] },
            ],
            tray: [{ id: "8", state: 10, tray_type: "PLA", tray_info_idx: "GFA00", tray_diameter: "1.75", tray_color: "FFFFFFFF", print_status: 0, drying_temp: 55 }],
          }],
        },
        vir_slot: virSlot,
      };
      return {
        connected: true, fresh: true, model: "H3C", serial: "32X00A000000001", status: "IDLE",
        observation: { source: "mqtt", requestedAt: now - 10, receivedAt: now, model: "h3c", serial: "32X00A000000001" },
        receivedAt: now, raw, ams: raw.ams,
      };
    };
    const P = BambuImplementation.prototype;
    P.getSafetyStatus = async () => buildStatus();
    P.getStatus = async () => buildStatus();
  `;
  const preloadPath = path.join(scratch, "preload.mjs");
  fs.writeFileSync(preloadPath, preload);

  const fakeFuluHost = path.join(repoRoot, "tests/fixtures/fake-fulu-host.mjs");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", preloadPath, path.join(distRoot, "index.js")],
    cwd: scratch,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH, HOME: scratch, MCP_TRANSPORT: "stdio", PRINTER_TYPE: "bambu",
      PRINTER_HOST: "192.0.2.10", BAMBU_SERIAL: "32X00A000000001", BAMBU_TOKEN: "12345678", BAMBU_MODEL: "h3c",
      BAMBU_DISPATCH_CHECK_MS: "0",
      BAMBU_NETWORK_BRIDGE_COMMAND: `'${process.execPath}' '${fakeFuluHost}'`,
      BAMBU_NETWORK_CONFIG_DIR: path.join(scratch, "config"),
      PJARCZAK_BAMBU_PLUGIN_DIR: path.join(scratch, "plugins"),
      FAKE_FULU_LOG: fuluLog,
      FAKE_FULU_LOGGED_IN: "1",
    },
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "h3c-r4-test", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => { await client.close().catch(() => {}); });

  const lastStart = () => {
    const lines = fs.readFileSync(fuluLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    fs.writeFileSync(fuluLog, "");
    return lines.filter((e) => /start_/.test(e.method ?? "")).at(-1);
  };

  // 1. One-material H3C with NO mapping must be refused for omitted, use_ams:false, and use_ams:true on BOTH lan & cloud
  fs.writeFileSync(modeFile, "h3c_ext247");
  for (const ct of ["lan", "cloud"]) {
    for (const extra of [{}, { use_ams: false }, { use_ams: true }]) {
      const r = await client.callTool({
        name: "print_3mf",
        arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: ct, ...extra },
      });
      assert.equal(r.isError, true, `H3C ${ct} ${JSON.stringify(extra)} without mapping must be refused`);
      assert.equal(lastStart(), undefined, "refused H3C print must not dispatch to bridge");
    }
    // Explicit external 247 works on both lan & cloud
    const r247 = await client.callTool({
      name: "print_3mf",
      arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: ct, ams_slots: [247] },
    });
    assert.equal(r247.isError, undefined, `H3C ${ct} explicit 247 should succeed: ${r247.content?.[0]?.text}`);
    assert.equal(lastStart()?.payload?.params?.ams_mapping, "[247]");
  }

  // 2. Non-boolean try_emmc_print refused before any bridge call
  fs.writeFileSync(modeFile, "h3c_usb");
  const rNonBool = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: "lan", ams_slots: [36], try_emmc_print: "false" },
  });
  assert.equal(rNonBool.isError, true);
  assert.match(rNonBool.content[0].text, /try_emmc_print must be true or false/);
  assert.equal(lastStart(), undefined);

  // 3. Explicit AMS-3H slot 36 with use_ams:false refused; omitted succeeds
  const rAmsFalse = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: "lan", ams_slots: [36], use_ams: false },
  });
  assert.equal(rAmsFalse.isError, true);
  assert.equal(lastStart(), undefined);

  // 4. LAN bridge storage refusals vs cloud fallback
  fs.writeFileSync(modeFile, "h3c_none_noemmc");
  const rLanNone = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: "lan", ams_slots: [36] },
  });
  assert.equal(rLanNone.isError, true);
  assert.match(rLanNone.content[0].text, /no ready SD card or USB drive/i);
  assert.equal(lastStart(), undefined);

  // Same state on cloud succeeds via cloud fallback (no new refusal on cloud)
  const rCloudNone = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: "cloud", ams_slots: [36] },
  });
  assert.equal(rCloudNone.isError, undefined, `cloud should not be refused when USB/eMMC unavailable: ${rCloudNone.content?.[0]?.text}`);
  assert.equal(lastStart()?.method, "net.start_print");

  // Read-only USB + eMMC unavailable refused on LAN bridge
  fs.writeFileSync(modeFile, "h3c_ro_noemmc");
  const rLanRo = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: "lan", ams_slots: [36] },
  });
  assert.equal(rLanRo.isError, true);
  assert.match(rLanRo.content[0].text, /read-only or abnormal/i);
  assert.equal(lastStart(), undefined);

  // No USB + eMMC available: omitted try_emmc_print sends true; explicit false refused
  fs.writeFileSync(modeFile, "h3c_none_emmc");
  const rLanEmmcAuto = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: "lan", ams_slots: [36] },
  });
  assert.equal(rLanEmmcAuto.isError, undefined);
  assert.strictEqual(lastStart()?.payload?.params?.try_emmc_print, true);

  const rLanEmmcFalse = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: "lan", ams_slots: [36], try_emmc_print: false },
  });
  assert.equal(rLanEmmcFalse.isError, true);
  assert.equal(lastStart(), undefined);

  // Printer-owned internal media (fun2 unreported, sdcard:false) is NOT refused
  fs.writeFileSync(modeFile, "h3c_none_unrep");
  const rLanUnrep = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneH3c, bambu_model: "h3c", connection_mode: "bambu_network", connection_type: "lan", ams_slots: [36] },
  });
  assert.equal(rLanUnrep.isError, undefined, `unreported fun2 should not be refused: ${rLanUnrep.content?.[0]?.text}`);
  assert.ok(lastStart());

  // 5. Single-nozzle non-rack (P1S): use_ams:true with no slot refused; omitted/false uses 254; explicit ams_slots:[0] uses AMS 0
  fs.writeFileSync(modeFile, "p1s");
  const rP1sAmsNoSlot = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneP1s, bambu_model: "p1s", bambu_serial: "01P00A000000001", connection_mode: "bambu_network", connection_type: "lan", use_ams: true },
  });
  assert.equal(rP1sAmsNoSlot.isError, true, "single-nozzle use_ams:true with no slot must not assume 254");
  assert.equal(lastStart(), undefined);

  const rP1sExt = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneP1s, bambu_model: "p1s", bambu_serial: "01P00A000000001", connection_mode: "bambu_network", connection_type: "lan" },
  });
  assert.equal(rP1sExt.isError, undefined, `P1S default external should succeed: ${rP1sExt.content?.[0]?.text}`);
  assert.equal(lastStart()?.payload?.params?.ams_mapping, "[254]");

  const rP1sAms0 = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: oneP1s, bambu_model: "p1s", bambu_serial: "01P00A000000001", connection_mode: "bambu_network", connection_type: "lan", ams_slots: [0] },
  });
  assert.equal(rP1sAms0.isError, undefined, `P1S explicit AMS 0 should succeed: ${rP1sAms0.content?.[0]?.text}`);
  assert.equal(lastStart()?.payload?.params?.ams_mapping, "[0]");
});
