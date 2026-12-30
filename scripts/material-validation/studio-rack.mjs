/**
 * Offline regression against Studio's own H3C grouping and startup code.
 * Builds temporary project inputs and inspects Studio's output unchanged.
 * No printer connection, AMS credentials, or external downloads.
 */
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {makeCounterpart3mf} from "../../dist/counterpart/make-3mf.js";
import {inspectPrintFile} from "../../dist/safety/print-file.js";
import {detectProfilesRoot, flattenForCli} from "../../dist/slicer/profile-flatten.js";
import {resolveStudioPrintOptions} from "../../dist/studio-print-options.js";

const binary = process.env.BAMBU_STUDIO_PATH;
assert(binary, "Set BAMBU_STUDIO_PATH to Studio's command-line executable");
const profilesRoot = process.env.BAMBU_PROFILES_ROOT || detectProfilesRoot(binary);
const cube = fileURLToPath(new URL("../../test/sample_cube.stl", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "studio-h3c-"));
const names = {PLA: "PLA Basic", PETG: "PETG HF", TPU: "TPU 75A(2.85mm)", ASA: "ASA", ABS: "ABS"};
const bedType = "Textured PEI Plate";

// A nine-position rack like the H3C in maziggy/bambuddy#3987. Slot 7 is
// TPU285, slot 8 is a different diameter, and slot 3 may be empty.
// Studio indexes the physical slots even after a head is removed.
function rack(hybrid, gap) {
  const slots = Array.from({length:9}, (_,i) => String(i)).filter(i => !gap || i !== "3");
  const flow = slot => hybrid && slot === "7" ? "TPU285" : "Standard";
  const standard = slots.length - (hybrid ? 2 : 0);
  return {
    nozzle_volume_type: [hybrid ? "Hybrid" : "Standard"],
    multi_nozzle_diameter_mode: "0", filament_map_mode: "Auto For Flush",
    extruder_nozzle_count: [String(slots.length)], extruder_nozzle_slot: slots,
    extruder_nozzle_diameter: slots.map(i => hybrid && i === "8" ? "0.2" : "0.4"),
    extruder_nozzle_volume_type: slots.map(flow),
    default_nozzle_volume_type: Array.from({length:9}, (_,i) => flow(String(i))),
    extruder_nozzle_stats: ["Standard#" + (slots.length - Number(hybrid))],
    extruder_nozzle_stats_new: ["Standard#" + standard + (hybrid ? "|TPU285#1" : "")],
    enable_filament_dynamic_map: "0", physical_extruder_map: ["0"],
  };
}

const run = promisify(execFile);
const presets = new Map();
async function profile(material) {
  if (!presets.has(material)) {
    const settings = await flattenForCli({
      profilesRoot, tempDir:root, machineLeaf:"Bambu Lab H3C 0.4 nozzle",
      processLeaf:"0.20mm Standard @BBL H3C", filamentLeaves:[`Bambu ${names[material]} @BBL H3C`],
      nozzleVolumeType: material === "TPU" ? "TPU285" : "Standard", bedType,
    });
    presets.set(material, settings);
  }
  return presets.get(material);
}

async function check({id, inventory, active = 1, hybrid = true, gap = false}) {
  const dir = join(root, id);
  await mkdir(dir);
  const {machinePath,processPath} = await profile("PLA");
  const machine = {...JSON.parse(await readFile(machinePath)), ...rack(hybrid, gap)};
  const localMachine = join(dir, "rack.json");
  await writeFile(localMachine, JSON.stringify(machine));
  const filamentPaths = [];
  for (const material of inventory) filamentPaths.push((await profile(material)).filamentPaths[0]);
  let input = cube;
  if (active > 1) {
    input = join(dir, "pair.3mf");
    await makeCounterpart3mf({layout:"plate",out_path:input,parts:inventory.slice(0,active).map((material, i) =>
      ({name:material, stl_path:cube, filament:i+1}))}, "h3c");
  }
  const args = ["--slice","1","--outputdir",dir,"--export-3mf","out.3mf",
    "--load-settings",localMachine + ";" + processPath,"--curr-bed-type",bedType,
    "--ensure-on-bed","--orient","0","--arrange","1","--load-filaments",filamentPaths.join(";"), input];
  const {stdout,stderr} = await run(resolve(binary), args, {cwd:dir,timeout:120000,maxBuffer:8*1024*1024});
  const target = join(dir,"out.3mf");
  const plate = await inspectPrintFile(target, {model:"h3c",bedType:"textured_plate"});
  const hash = createHash("sha256").update(await readFile(target)).digest("hex");
  assert.equal(plate.sha256, hash, id);
  assert.deepEqual(plate.materials,inventory,id);
  const used = inventory.slice(0,active);
  assert.deepEqual(plate.usedFilamentPositions,used.map((_,i) => i), id);
  for (const [i,material] of used.entries()) {
    const expected = material === "TPU" ? "tpu285" : "standard";
    assert.equal(plate.filamentNozzles?.[i]?.flow ?? plate.nozzleFlows[0], expected, id);
    if (expected === "tpu285") assert.equal(plate.filamentNozzleGroups[i], 7, id);
  }
  const flow = resolveStudioPrintOptions("h3c", {}, {plate,configPath:undefined}).values.flow_cali;
  assert.equal(flow, used.every(m => m === "TPU") ? "off" : "auto", id);
  const diagnostics = [...new Set((stdout+"\n"+stderr).split(/\r?\n/).filter(line => /\[(error|warning)\]/i.test(line))
    .map(line => line.replace(/^.*?\[(?:error|warning)\]\s*/i,"")))];
  const report = plate.manufacturing_report;
  assert.equal(report?.coverage, "complete", id);
  assert.ok(["pass", "advisory"].includes(report.verdict), id + " " + report.summary);
  const deposited = report.resolved_process.depositing_tools?.map(t => t.material);
  assert.deepEqual(deposited, used, id + " depositing materials");
  const codes = report.findings.map(f => f.code);
  if (!used.includes("PETG")) assert.ok(!codes.includes("petg_crossing_infill"), id);
  console.log(JSON.stringify({id,inventory,used,flow,hash,groups:plate.filamentNozzleGroups,
    verdict:report.verdict,coverage:report.coverage,deposited,codes,diagnostics}));
}

try {
  for (const control of [
    {id:"soft", inventory:["TPU"]},
    {id:"gap", gap:true, inventory:["TPU","PLA"]},
    {id:"purge", gap:true, inventory:["PETG","PLA"]},
    {id:"inactive-soft", inventory:["PETG","TPU"]},
    {id:"same-heads", hybrid:false, inventory:["PETG","TPU"]},
    {id:"same-heads-gap", hybrid:false, gap:true, inventory:["PETG","TPU"]},
    {id:"many", gap:true, inventory:["ASA","TPU","PLA","PETG","ABS","PLA","PLA","PETG","TPU","ABS","PLA"]},
    {id:"pair", active:2, inventory:["PETG","TPU"]},
    {id:"reverse", active:2, gap:true, inventory:["TPU","PETG"]},
  ]) await check(control);
} finally {
  await rm(root, {recursive:true, force:true});
}
