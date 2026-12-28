import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  colourWithOpacity,
  compileCustomFilamentProfile,
  discoverFilamentPresets,
  extractFilamentSettings,
  filamentOpacity,
  normalizeFilamentColour,
  validateCustomFilamentSpec,
} from "../dist/slicer/filament-presets.js";
import { colourDistance, proposeFilaments } from "../dist/counterpart/filaments.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUDIO_APP = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio";

function writeCubeStl(filePath, size = 12) {
  const s = size;
  const tris = [
    [[0, 0, 0], [s, s, 0], [s, 0, 0]], [[0, 0, 0], [0, s, 0], [s, s, 0]],
    [[0, 0, s], [s, 0, s], [s, s, s]], [[0, 0, s], [s, s, s], [0, s, s]],
    [[0, 0, 0], [s, 0, 0], [s, 0, s]], [[0, 0, 0], [s, 0, s], [0, 0, s]],
    [[0, s, 0], [s, s, s], [s, s, 0]], [[0, s, 0], [0, s, s], [s, s, s]],
    [[0, 0, 0], [0, 0, s], [0, s, s]], [[0, 0, 0], [0, s, s], [0, s, 0]],
    [[s, 0, 0], [s, s, 0], [s, s, s]], [[s, 0, 0], [s, s, s], [s, 0, s]],
  ];
  const lines = ["solid cube"];
  for (const [a, b, c] of tris) {
    lines.push("  facet normal 0 0 0", "    outer loop");
    for (const v of [a, b, c]) lines.push(`      vertex ${v[0]} ${v[1]} ${v[2]}`);
    lines.push("    endloop", "  endfacet");
  }
  lines.push("endsolid cube\n");
  fs.writeFileSync(filePath, lines.join("\n"));
}

test("normalizeFilamentColour, opacity, and Clear colourDistance work consistently", () => {
  assert.equal(normalizeFilamentColour("77EDD780"), "#77EDD780");
  assert.equal(normalizeFilamentColour("FFFFFF00"), "#00000000");
  assert.equal(normalizeFilamentColour("112233FF"), "#112233");
  assert.equal(filamentOpacity("77EDD780", "PETG Translucent"), "translucent");
  assert.equal(filamentOpacity("00000000", "PETG Clear"), "clear");
  assert.equal(colourWithOpacity("#77EDD7", "translucent"), "#77EDD780");
  assert.equal(colourWithOpacity("#77EDD7", "clear"), "#00000000");
  assert.equal(colourDistance("#00000000", "#00000000"), 0);
  assert.ok(colourDistance("#00000000", "#000000") > 0.5);

  const swapped = proposeFilaments({
    trays: [{ slot: 0, label: "A1", name: "Black PETG", colour: "#000000", material: "PETG", filamentId: "GFG01", feed: "ams", sliceable: true, profile: "/tmp/p.json" }],
    filaments: [],
    single: {},
    chosen: [{ index: 1, slot: 0, colour: "#00000000", material: "PETG", filamentId: "GFG01" }],
  });
  assert.equal(swapped.problems[0]?.code, "spool-changed");
});

test("validateCustomFilamentSpec enforces Bambu and generic ceilings", () => {
  assert.throws(() => validateCustomFilamentSpec({
    name: "Hot PETG", material: "PETG", settings: { bedTempTextured: 95 },
  }, "a1mini"), /bedTempTextured/);
  assert.throws(() => validateCustomFilamentSpec({
    name: "Too Hot Generic", material: "PC", settings: { nozzleTemp: 350 },
  }), /nozzleTemp/);
});

test("PrusaSlicer INI presets discover and compile cleanly", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "prusa-presets-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const dir = path.join(scratch, "filament");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "Inland Clear PETG.ini"), [
    "filament_type = PETG",
    "filament_vendor = Inland",
    "filament_colour = #77EDD7",
    "first_layer_temperature = 248",
    "temperature = 244",
    "first_layer_bed_temperature = 75",
    "bed_temperature = 70",
    "extrusion_multiplier = 0.96",
    "filament_max_volumetric_speed = 9.5",
    "min_fan_speed = 15",
    "max_fan_speed = 45",
  ].join("\n"));

  const discovered = discoverFilamentPresets({
    slicerType: "prusaslicer",
    userFilamentDirs: [dir],
  });
  assert.equal(discovered.presets.length, 1);
  assert.equal(discovered.presets[0].settings.nozzleTemp, 244);
  assert.equal(discovered.presets[0].settings.flowRatio, 0.96);

  const compiled = await compileCustomFilamentProfile({
    name: "Inland Clear PETG Tuned",
    basePreset: "Inland Clear PETG",
    vendor: "Inland",
    material: "PETG",
    colour: "#00000000",
    opacity: "clear",
    settings: {
      nozzleTempInitial: 252,
      nozzleTemp: 247,
      bedTempTextured: 72,
      flowRatio: 0.94,
      maxVolumetricSpeed: 6,
      fanMaxSpeed: 35,
    },
  }, {
    slicerType: "prusaslicer",
    tempDir: path.join(scratch, "out"),
    userFilamentDirs: [dir],
  });
  assert.ok(compiled.filePath.endsWith(".ini"));
  const iniText = fs.readFileSync(compiled.filePath, "utf8");
  assert.match(iniText, /^temperature = 247$/m);
  assert.match(iniText, /^first_layer_temperature = 252$/m);
  assert.match(iniText, /^extrusion_multiplier = 0\.94$/m);
  assert.match(iniText, /^filament_max_volumetric_speed = 6$/m);
  assert.match(iniText, /^max_fan_speed = 35$/m);
});

test("MCP counterpart_filament_presets and slice_stl custom_filaments slice cleanly on Bambu P1S", {
  skip: !fs.existsSync(STUDIO_APP),
}, async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mcp3d-custom-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, "dist/index.js")],
    env: {
      ...process.env,
      PRINTER_TYPE: "bambu",
      BAMBU_MODEL: "p1s",
      SLICER_TYPE: "bambustudio",
      SLICER_PATH: STUDIO_APP,
      TEMP_DIR: path.join(scratch, "temp"),
      PRINTER_HOST: "127.0.0.1",
      BAMBU_SERIAL: "01P00A000000000",
      BAMBU_TOKEN: "12345678",
    },
  });
  const client = new Client({ name: "mcp3d-preset-test", version: "1.0.0" });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));

  const listed = await client.listTools();
  const presetTool = listed.tools.find(tool => tool.name === "counterpart_filament_presets");
  assert.ok(presetTool?.inputSchema?.properties?.match, "counterpart_filament_presets must advertise match");

  const presetsReply = await client.callTool({
    name: "counterpart_filament_presets",
    arguments: { bambu_model: "p1s", material: "PETG", query: "Translucent" },
  });
  assert.ok(!presetsReply.isError);
  const structured = presetsReply.structuredContent;
  assert.ok(structured?.presets?.length >= 1);

  const matchReply = await client.callTool({
    name: "counterpart_filament_presets",
    arguments: { bambu_model: "p1s", match: { material: "PLA", finish: "Silk", vendor: "Inland" } },
  });
  assert.ok(!matchReply.isError);
  assert.equal(matchReply.structuredContent?.matchedMaterial, "PLA");
  assert.match(matchReply.structuredContent?.matchedPreset?.displayName ?? "", /silk/i);

  const badMatch = await client.callTool({
    name: "counterpart_filament_presets",
    arguments: { bambu_model: "p1s", match: { material: "", extra: true } },
  }).catch(err => ({ isError: true, error: err }));
  assert.ok(badMatch.isError, "invalid match must fail");

  const stlPath = path.join(scratch, "cube.stl");
  writeCubeStl(stlPath, 12);
  const sliceReply = await client.callTool({
    name: "slice_stl",
    arguments: {
      stl_path: stlPath,
      bambu_model: "p1s",
      bed_type: "textured_plate",
      custom_filaments: [{
        name: "P1S Translucent Pink PETG",
        basePreset: structured.presets[0].id,
        vendor: "Inland",
        material: "PETG",
        colour: "#F9C1BD",
        opacity: "translucent",
        settings: {
          nozzleTempInitial: 254,
          nozzleTemp: 248,
          bedTempTexturedInitial: 75,
          bedTempTextured: 72,
          flowRatio: 0.95,
          maxVolumetricSpeed: 6.5,
        },
      }],
    },
  });
  assert.ok(!sliceReply.isError, `slice_stl failed: ${JSON.stringify(sliceReply.content)}`);
  const text = sliceReply.content.map(c => c.text ?? "").join("\n");
  const match = text.match(/(\/[^\s"'`]+\.3mf)/);
  assert.ok(match, `Expected sliced .3mf path in output: ${text}`);
  const zip = await JSZip.loadAsync(fs.readFileSync(match[1]));
  const settings = JSON.parse(await zip.file("Metadata/project_settings.config").async("string"));
  assert.equal(settings.nozzle_temperature?.[0], "248");
  assert.equal(settings.nozzle_temperature_initial_layer?.[0], "254");
  assert.equal(settings.textured_plate_temp?.[0], "72");
  assert.equal(settings.filament_max_volumetric_speed?.[0], "6.5");
  assert.equal(settings.filament_flow_ratio?.[0], "0.95");
  const roundTrip = extractFilamentSettings(settings);
  assert.equal(roundTrip.nozzleTemp, 248);
});

test("PrusaSlicer custom filament compiler rejects INI injection and basePreset path traversal", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mcp3d-prusa-sec-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const presetDir = path.join(scratch, "filament");
  const outsideDir = path.join(scratch, "outside");
  fs.mkdirSync(presetDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "secret.ini"), "temperature = 310\nstart_filament_gcode = M104 S310\n", "utf8");
  fs.symlinkSync(path.join(outsideDir, "secret.ini"), path.join(presetDir, "escaped.ini"));

  const baseSpec = {
    name: "Safe PETG",
    material: "PETG",
    colour: "#336699",
    settings: { nozzleTemp: 240 },
  };
  const opts = { slicerType: "prusaslicer", tempDir: path.join(scratch, "out"), userFilamentDirs: [presetDir] };

  // Finding 2: INI injection via newlines / control chars in material, vendor, name
  for (const bad of [
    { ...baseSpec, material: "PLA\nstart_filament_gcode = M104 S350" },
    { ...baseSpec, material: "PLA\rtemperature = 350" },
    { ...baseSpec, vendor: "Brand\nbed_temperature = 140" },
    { ...baseSpec, name: "Bad\x00Name" },
  ]) {
    await assert.rejects(() => compileCustomFilamentProfile(bad, opts), /newlines or control characters/i);
  }

  // Finding 3: basePreset traversal via ../ or path separators or symlink escaping presetDir
  for (const badPreset of ["../outside/secret", "outside/secret", "..\\outside\\secret"]) {
    await assert.rejects(
      () => compileCustomFilamentProfile({ ...baseSpec, basePreset: badPreset }, opts),
      /path traversal is not allowed/i
    );
  }
  await assert.rejects(
    () => compileCustomFilamentProfile({ ...baseSpec, basePreset: "escaped" }, opts),
    /outside the configured filament preset directory/i
  );
});

test("matchFilamentPreset and parseFilamentPresetMatch handle variants, fibers, opacity, hardness, and invalid input", async () => {
  const { matchFilamentPreset, parseFilamentPresetMatch, FILAMENT_PRESETS_OUTPUT_SCHEMA } = await import("../dist/slicer/filament-presets.js");
  const { normalizeMaterial } = await import("../dist/safety/limits.js");
  const presets = [
    { id: "Generic PLA @BBL H3C", displayName: "Generic PLA", vendor: "Generic", material: "PLA", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 220 } },
    { id: "Generic PLA Silk @BBL H3C", displayName: "Generic PLA Silk", vendor: "Generic", material: "PLA", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 230 } },
    { id: "Bambu PLA Wood @BBL H3C", displayName: "Bambu PLA Wood", vendor: "Bambu Lab", material: "PLA", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 220 } },
    { id: "Bambu PLA-CF @BBL H3C", displayName: "Bambu PLA-CF", vendor: "Bambu Lab", material: "PLA-CF", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 230 } },
    { id: "Generic PA @BBL H3C", displayName: "Generic PA", vendor: "Generic", material: "PA", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 270 } },
    { id: "Generic PA-CF @BBL H3C", displayName: "Generic PA-CF", vendor: "Generic", material: "PA-CF", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 280 } },
    { id: "Bambu PETG Translucent @BBL H3C", displayName: "Bambu PETG Translucent", vendor: "Bambu Lab", material: "PETG", source: "system", defaultOpacity: "translucent", settings: { nozzleTemp: 255 } },
    { id: "Bambu PETG HF @BBL H3C", displayName: "Bambu PETG HF", vendor: "Bambu Lab", material: "PETG", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 245 } },
    { id: "Bambu TPU 85A @BBL H3C", displayName: "Bambu TPU 85A", vendor: "Bambu Lab", material: "TPU", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 225 } },
    { id: "Bambu TPU 95A HF @BBL H3C", displayName: "Bambu TPU 95A HF", vendor: "Bambu Lab", material: "TPU", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 240 } },
  ];

  const silk = matchFilamentPreset(presets, { material: "PLA", finish: "Silk", vendor: "Inland" });
  assert.equal(silk.matchedMaterial, "PLA");
  assert.equal(silk.matchedPreset?.id, "Generic PLA Silk @BBL H3C");

  const cf = matchFilamentPreset(presets, { material: "Carbon Fiber PLA" });
  assert.equal(cf.matchedMaterial, "PLA-CF");
  assert.equal(cf.matchedPreset?.id, "Bambu PLA-CF @BBL H3C");

  const nylon = matchFilamentPreset(presets, { material: "Nylon" });
  assert.equal(nylon.matchedMaterial, "PA");
  assert.equal(normalizeMaterial(nylon.matchedMaterial), "PA");
  assert.equal(nylon.matchedPreset?.id, "Generic PA @BBL H3C");

  const nylonCf = matchFilamentPreset(presets, { material: "Nylon", finish: "Carbon Fiber" });
  assert.equal(nylonCf.matchedMaterial, "PA-CF");
  assert.equal(normalizeMaterial(nylonCf.matchedMaterial), "PA");
  assert.equal(nylonCf.matchedPreset?.id, "Generic PA-CF @BBL H3C");

  const silkPrefix = matchFilamentPreset(presets, { material: "Silk PLA" });
  assert.equal(silkPrefix.matchedMaterial, "PLA");
  assert.equal(silkPrefix.matchedPreset?.id, "Generic PLA Silk @BBL H3C");

  assert.deepEqual(matchFilamentPreset(presets, { material: "Carbon Fiber" }), {});

  const clearPetg = matchFilamentPreset(presets, { material: "PETG", opacity: "clear" });
  assert.equal(clearPetg.matchedMaterial, "PETG");
  assert.equal(clearPetg.matchedPreset?.id, "Bambu PETG Translucent @BBL H3C");

  // Hyphenated PET-G spellings (such as Inland PET-G) normalize to PETG without swallowing PET-CF/PET-GF
  const hyphenPetg = matchFilamentPreset(presets, { material: "PET-G Translucent", vendor: "Inland", opacity: "translucent" });
  assert.equal(hyphenPetg.matchedMaterial, "PETG");
  assert.equal(hyphenPetg.matchedPreset?.id, "Bambu PETG Translucent @BBL H3C");
  assert.equal(matchFilamentPreset(presets, { material: "PET-G", finish: "Carbon Fiber" }).matchedMaterial, "PETG-CF");
  assert.equal(matchFilamentPreset(presets, { material: "PET-GF" }).matchedMaterial, "PET-GF");
  assert.equal(normalizeMaterial("PET-G"), "PETG");
  assert.equal(normalizeMaterial("PET-G Translucent"), "PETG");
  assert.equal(normalizeMaterial("PET-G-CF"), "PETG");
  assert.equal(normalizeMaterial("PET-G+"), "PETG");
  assert.equal(normalizeMaterial("PET-GF"), "PET");
  assert.equal(normalizeMaterial("PET-CF"), "PET");

  const plainPetg = matchFilamentPreset(presets, { material: "PETG" });
  assert.equal(plainPetg.matchedMaterial, "PETG");
  assert.equal(plainPetg.matchedPreset, undefined);

  const tpu = matchFilamentPreset(presets, { material: "TPU", finish: "95A High Flow" });
  assert.equal(tpu.matchedMaterial, "TPU");
  assert.equal(tpu.matchedPreset?.id, "Bambu TPU 95A HF @BBL H3C");

  // Clear preset beats opaque Generic PETG when matching opacity: "clear"
  const clearCatalog = [
    { id: "Generic PETG @BBL H3C", displayName: "Generic PETG", vendor: "Generic", material: "PETG", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 255 } },
    { id: "Inland Clear PETG", displayName: "Inland Clear PETG", vendor: "Inland", material: "PETG", source: "user", defaultOpacity: "clear", settings: { nozzleTemp: 250 } },
  ];
  assert.equal(matchFilamentPreset(clearCatalog, { material: "PETG", opacity: "clear" }).matchedPreset?.id, "Inland Clear PETG");
  assert.equal(matchFilamentPreset(clearCatalog, { material: "PETG", opacity: "opaque" }).matchedPreset?.id, "Generic PETG @BBL H3C");

  // TPU for AMS is Shore 68D: soft 95A TPU must not fall back to it, while 68D / TPU for AMS matches it
  const amsTpuOnly = [
    { id: "Bambu TPU for AMS @BBL H3C", displayName: "Bambu TPU for AMS", vendor: "Bambu Lab", material: "TPU-AMS", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 230 } },
  ];
  assert.equal(matchFilamentPreset(amsTpuOnly, { material: "TPU", finish: "95A" }).matchedPreset, undefined);
  assert.equal(matchFilamentPreset(amsTpuOnly, { material: "TPU", finish: "68D" }).matchedPreset?.id, "Bambu TPU for AMS @BBL H3C");
  assert.equal(matchFilamentPreset(amsTpuOnly, { material: "TPU for AMS" }).matchedPreset?.id, "Bambu TPU for AMS @BBL H3C");

  // Support materials stay distinct from regular PLA/PA/ABS presets (even when filament_type is PLA/PA/ABS)
  const supportCatalog = [
    ...presets,
    { id: "Bambu Support For PLA @BBL H3C", displayName: "Bambu Support For PLA", vendor: "Bambu Lab", material: "PLA", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 220 } },
    { id: "Bambu Support For PLA/PETG @BBL H3C", displayName: "Bambu Support For PLA/PETG", vendor: "Bambu Lab", material: "PLA", source: "system", defaultOpacity: "clear", settings: { nozzleTemp: 230 } },
    { id: "Bambu Support For PA/PET @BBL H3C", displayName: "Bambu Support For PA/PET", vendor: "Bambu Lab", material: "PA", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 280 } },
    { id: "Bambu Support for ABS @BBL H3C", displayName: "Bambu Support for ABS", vendor: "Bambu Lab", material: "ABS", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 260 } },
    { id: "Bambu ABS @BBL H3C", displayName: "Bambu ABS", vendor: "Bambu Lab", material: "ABS", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 270 } },
    { id: "Bambu PA6-CF @BBL H3C", displayName: "Bambu PA6-CF", vendor: "Bambu Lab", material: "PA6-CF", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 290 } },
    { id: "Bambu PAHT-CF @BBL H3C", displayName: "Bambu PAHT-CF", vendor: "Bambu Lab", material: "PA-CF", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 290 } },
  ];
  const supPlaPetg = matchFilamentPreset(supportCatalog, { material: "Support for PLA/PETG" });
  assert.equal(supPlaPetg.matchedMaterial, "SUPPORT-PLA");
  assert.equal(normalizeMaterial(supPlaPetg.matchedMaterial), "SUPPORT-PLA");
  assert.equal(supPlaPetg.matchedPreset?.id, "Bambu Support For PLA/PETG @BBL H3C");
  const supPla = matchFilamentPreset(supportCatalog, { material: "Support for PLA" });
  assert.equal(supPla.matchedMaterial, "SUPPORT-PLA");
  assert.equal(supPla.matchedPreset?.id, "Bambu Support For PLA @BBL H3C");
  const supPa = matchFilamentPreset(supportCatalog, { material: "Support for PA/PET" });
  assert.equal(supPa.matchedMaterial, "SUPPORT-PA");
  assert.equal(normalizeMaterial(supPa.matchedMaterial), "SUPPORT-PA");
  assert.equal(supPa.matchedPreset?.id, "Bambu Support For PA/PET @BBL H3C");
  const supAbs = matchFilamentPreset(supportCatalog, { material: "Support for ABS" });
  assert.equal(supAbs.matchedMaterial, "ABS");
  assert.equal(supAbs.matchedPreset?.id, "Bambu Support for ABS @BBL H3C");
  assert.equal(matchFilamentPreset(supportCatalog, { material: "PA6-CF", vendor: "Bambu Lab" }).matchedPreset?.id, "Bambu PA6-CF @BBL H3C");
  assert.equal(matchFilamentPreset(supportCatalog, { material: "PAHT-CF", vendor: "Bambu Lab" }).matchedPreset?.id, "Bambu PAHT-CF @BBL H3C");

  // Compound polymers (PC-ABS, PLA-PETG) never satisfy unblended single-polymer requests
  const compoundCatalog = [
    { id: "Generic PC-ABS @BBL H3C", displayName: "Generic PC-ABS", vendor: "Generic", material: "PC-ABS", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 275 } },
    { id: "Generic PLA-PETG @BBL H3C", displayName: "Generic PLA-PETG", vendor: "Generic", material: "PLA-PETG", source: "system", defaultOpacity: "opaque", settings: { nozzleTemp: 235 } },
  ];
  assert.equal(matchFilamentPreset(compoundCatalog, { material: "PC" }).matchedPreset, undefined);
  assert.equal(matchFilamentPreset(compoundCatalog, { material: "ABS" }).matchedPreset, undefined);
  assert.equal(matchFilamentPreset(compoundCatalog, { material: "PLA" }).matchedPreset, undefined);
  const pcAbs = matchFilamentPreset(compoundCatalog, { material: "PC-ABS" });
  assert.equal(pcAbs.matchedMaterial, "PC-ABS");
  assert.equal(pcAbs.matchedPreset?.id, "Generic PC-ABS @BBL H3C");
  assert.equal(matchFilamentPreset(compoundCatalog, { material: "ABS-PC" }).matchedPreset?.id, "Generic PC-ABS @BBL H3C");

  assert.deepEqual(parseFilamentPresetMatch({ material: " PLA ", finish: " Silk ", opacity: "opaque" }), { material: "PLA", finish: "Silk", opacity: "opaque" });
  assert.throws(() => parseFilamentPresetMatch({ material: "" }), /non-empty/);
  assert.throws(() => parseFilamentPresetMatch({ material: "PLA", extra: true }), /Unknown match property/);
  assert.throws(() => parseFilamentPresetMatch({ material: "PLA\nBAD" }), /control characters/);
  assert.throws(() => parseFilamentPresetMatch({ material: "PLA", opacity: "frosted" }), /opacity/);

  assert.ok(FILAMENT_PRESETS_OUTPUT_SCHEMA.properties.matchedMaterial);
  assert.ok(FILAMENT_PRESETS_OUTPUT_SCHEMA.properties.matchedPreset);
});
