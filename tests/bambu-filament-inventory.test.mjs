import {trackedMkdtemp} from './support/temp.mjs';
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";

// Ported from bambu-printer-mcp tests/filament-inventory.test.mjs. The printer
// report is a fixture (BambuImplementation.getStatus and getSafetyStatus are replaced before the
// server starts); profiles come from a fixture slicer tree. No printer is contacted.
const serverEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const printerModule = new URL("../dist/printers/bambu.js", import.meta.url).href;

const ONE_TRAY = {
  connected: true, model: "P1S", status: "IDLE",
  ams: { tray_now: "255", ams: [{ id: "0", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "FFFFFFFF", remain: -1 }] }] },
};

async function inventoryFixture(t, { binary, profiles, slicerType = "bambustudio", override = false, missing = false, invalidDirectory = false, status = ONE_TRAY, colourCodes, tool = "get_printer_filaments", args = {}, extraFiles, bambuModel = "p1s" }) {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "bambu-filament-inventory-"));
  const client = new Client({ name: "filament-inventory-test", version: "1" });
  t.after(async () => {
    await client.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const executable = path.join(root, binary);
  const profilesRoot = path.join(root, profiles);
  const filamentDir = path.join(profilesRoot, "BBL", "filament");
  await fs.mkdir(path.dirname(executable), { recursive: true });
  await fs.writeFile(executable, "fixture executable; must never be launched");
  await fs.mkdir(path.join(profilesRoot, "BBL", "machine"), { recursive: true });
  await fs.mkdir(filamentDir, { recursive: true });
  if (colourCodes) await fs.writeFile(path.join(filamentDir, "filaments_color_codes.json"), JSON.stringify({ data: colourCodes }));
  if (extraFiles) {
    for (const [relativePath, content] of Object.entries(extraFiles)) {
      const target = path.join(filamentDir, relativePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, JSON.stringify(content));
    }
  } else {
    await fs.writeFile(path.join(filamentDir, "Generic PLA @base.json"), JSON.stringify({ name: "Generic PLA @base", filament_id: "GFL99" }));
    await fs.writeFile(path.join(filamentDir, "Generic PETG @base.json"), JSON.stringify({ name: "Generic PETG @base", filament_id: "GFG99" }));
    await fs.writeFile(path.join(filamentDir, "Generic PETG.json"), JSON.stringify({ name: "Generic PETG", inherits: "Generic PETG @base" }));
    const expectedProfile = path.join(filamentDir, "Generic PLA @BBL P1S.json");
    await fs.writeFile(expectedProfile, JSON.stringify({ name: "Generic PLA @BBL P1S", inherits: "Generic PLA @base" }));
  }
  const expectedProfile = path.join(filamentDir, "Generic PLA @BBL P1S.json");
  if (invalidDirectory) {
    await fs.rm(filamentDir, { recursive: true });
    await fs.writeFile(filamentDir, "not a profile directory");
  }
  // Proposals and design passes must read a fresh report: the cached display report throws for them.
  const report = JSON.stringify({ ...status, raw: { ...status.raw, ...(status.ams ? { ams: status.ams } : {}) } });
  const preload = `
    import { BambuImplementation } from ${JSON.stringify(printerModule)};
    BambuImplementation.prototype.getSafetyStatus = async () => (${report});
    BambuImplementation.prototype.getStatus = ${tool === "counterpart_propose_filaments" || tool === "counterpart_design_context"
      ? 'async () => { throw new Error("display reports are stale"); }'
      : "BambuImplementation.prototype.getSafetyStatus"};
  `;
  const selectedRoot = missing ? path.join(root, "missing-profiles") : profilesRoot;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`, serverEntry],
    cwd: root,
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio", PRINTER_TYPE: "bambu", PRINTER_HOST: "127.0.0.1",
      BAMBU_SERIAL: "TEST_SERIAL", BAMBU_TOKEN: "TEST_TOKEN", BAMBU_MODEL: bambuModel,
      SLICER_TYPE: slicerType, SLICER_PATH: executable,
      BAMBU_PROFILES_ROOT: missing || override ? selectedRoot : "",
    },
    stderr: "pipe",
  });
  await client.connect(transport);
  const read = async () => {
    const result = await client.callTool({ name: tool, arguments: args });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return result;
  };
  const result = await read();
  return { inventory: result.structuredContent, text: JSON.parse(result.content[0].text), expectedProfile,
    read: async () => (await read()).structuredContent, client, filamentDir, profilesRoot, selectedRoot };
}

for (const [name, options] of [
  ["Windows installation", { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles" }],
  ["macOS bundle", { binary: "BambuStudio.app/Contents/MacOS/BambuStudio", profiles: "BambuStudio.app/Contents/Resources/profiles" }],
  ["Linux installation", { binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles" }],
  ["selected Orca installation", { binary: "OrcaSlicer/OrcaSlicer.exe", profiles: "OrcaSlicer/resources/profiles", slicerType: "orcaslicer" }],
  ["explicit profile root", { binary: "selected/bambu-studio.exe", profiles: "custom profiles", override: true }],
]) {
  test(`Bambu filament inventory resolves profiles from the ${name}`, async t => {
    const { inventory, text, expectedProfile } = await inventoryFixture(t, options);
    assert.deepEqual(inventory, text, "structuredContent and the text are the same result");
    assert.equal(inventory.summary.loaded_slots, 1);
    assert.equal(inventory.summary.resolved_profile_slots, 1);
    assert.equal(await fs.realpath(inventory.trays[0].resolved_profile_path), await fs.realpath(expectedProfile));
    assert.equal(inventory.trays[0].profile_resolution, "model");
    assert.equal(inventory.trays[0].slot, 0);
    assert.equal(inventory.trays[0].tray_color, "FFFFFFFF");
    assert.equal(inventory.recommended.load_filaments, inventory.trays[0].resolved_profile_path);
    assert.deepEqual(inventory.slots, [{ id: "0", material: "PLA", color: "#FFFFFF", name: "PLA", label: "A1", filamentId: "GFL99", source: "printer", profile: inventory.trays[0].resolved_profile_path }]);
  });
}

test("Bambu filament inventory does not borrow profiles when its explicit root is missing", async t => {
  const { inventory } = await inventoryFixture(t, { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", missing: true });
  assert.equal(inventory.summary.loaded_slots, 1);
  assert.equal(inventory.summary.resolved_profile_slots, 0);
  assert.equal(inventory.trays[0].resolved_profile_path, null);
  assert.equal(inventory.recommended, null);
  assert.equal(inventory.slots[0].profile, undefined, "slots never carry null");
});

test("Bambu filament inventory remains available when the profile directory cannot be read", async t => {
  const { inventory } = await inventoryFixture(t, { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", invalidDirectory: true });
  assert.equal(inventory.summary.loaded_slots, 1);
  assert.equal(inventory.trays[0].resolved_profile_path, null);
});

test("Bambu filament inventory reports every AMS unit, empty trays, and the external spool", async t => {
  const status = {
    connected: true, model: "P1S", status: "IDLE",
    ams: {
      tray_now: "5",
      ams: [
        { id: "0", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "000000FF" }, { id: "1", state: 0 }] },
        { id: "1", tray: [{ id: "1", state: 11, tray_info_idx: "GFG99", tray_type: "PETG", tray_sub_brands: "PETG HF", tray_color: "FF0000FF", remain: 80 }] },
      ],
    },
    raw: { vt_tray: { id: "254", tray_type: "TPU", tray_info_idx: "GFU99", tray_color: "00FF00FF" } },
  };
  const { inventory } = await inventoryFixture(t, { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", status });
  assert.deepEqual(inventory.trays.map(tray => [tray.slot, tray.loaded]), [[0, true], [1, false], [5, true]], "trays are bambu-printer-mcp's AMS list");
  assert.equal(inventory.current_slot, 5);
  assert.equal(inventory.current_source, "ams");
  assert.equal(inventory.summary.empty_slots, 1);
  assert.equal(inventory.trays[2].display_name, "PETG HF PETG #ff0000");
  assert.equal(inventory.trays[2].remain_percent, 80);
  assert.equal(inventory.trays[2].profile_resolution, "generic");
  assert.deepEqual(inventory.slots.map(slot => [slot.id, slot.material, slot.color]), [["0", "PLA", "#000000"], ["5", "PETG", "#FF0000"], ["254", "TPU", "#00FF00"]]);
  assert.deepEqual(inventory.slots.map(slot => [slot.label, slot.name]), [["A1", "PLA"], ["B2", "PETG HF"], ["External", "TPU"]], "labels and names a person reads");
});

test("an AMS-HT slot is the unit id print_3mf takes (128), not ams_id × 4 + tray", async t => {
  const status = { connected: true, model: "H2D", status: "IDLE", ams: { ams: [{ id: "128", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "FFFFFFFF" }] }] } };
  const { inventory } = await inventoryFixture(t, { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", status });
  assert.deepEqual(inventory.slots.map(slot => [slot.id, slot.label]), [["128", "AMS HT A"]]);
});

test("Bambu filament inventory reports both external spools of a dual-nozzle printer", async t => {
  const status = {
    connected: true, model: "H2D", status: "IDLE", ams: { ams: [{ id: "0", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "FFFFFFFF" }] }] },
    raw: { vir_slot: [{ id: "255", tray_type: "PLA", tray_info_idx: "GFL99", tray_color: "FFFFFFFF" }, { id: "254", tray_type: "" }] },
  };
  const { inventory } = await inventoryFixture(t, { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", status });
  assert.deepEqual(inventory.slots.map(slot => slot.id), ["0", "255"], "an external spool of unknown type is not loaded");
  assert.deepEqual(inventory.slots.map(slot => slot.label), ["A1", "Right external"], "255 feeds the right nozzle");
});

test("one HT feeder cannot borrow a name from an invalid local tray or recommend a duplicate", async t => {
  const zero = {id:"0",state:11,tray_type:"PLA",tray_info_idx:"GFL99",tray_color:"000000FF"};
  const other = {id:"1",state:11,tray_type:"PETG",tray_info_idx:"GFG01",tray_id_name:"G01-P1",tray_color:"F9C1BD80",tag_uid:"10203040"};
  const colourCodes = [{fila_id:"GFG01",color_code:"P1",fila_color:["#F9C1BD80"],fila_color_name:{en:"Translucent Pink"}}];
  for (const [tray,wanted] of [[[other, zero],"PLA"], [[{...other,id:"0"},zero],null]]) {
    const ams = {tray_now:"129",ams:[{id:"129",tray}]};
    const status = {connected:true,model:"P1S",status:"IDLE",ams,raw:{ams}};
    const {inventory} = await inventoryFixture(t,{status,colourCodes,binary:"Bambu Studio/bambu-studio.exe",profiles:"Bambu Studio/resources/profiles"});
    assert.deepEqual(inventory.trays.map(row=>[row.slot,row.spool_name]),[[129,wanted]]);
    if (!wanted) {
      assert.equal(inventory.trays[0].loaded,false);
      assert.equal(inventory.recommended,null);
    }
  }
});

test("dual inventory and proposals use the active extruder, never the parked nozzle", async t => {
  const tray = id => ({id, state:11, tray_type:"PLA", tray_info_idx:"GFL99", tray_color:"000000FF"});
  for (const [info,current,both] of [
    [undefined,null,true],
    [[{id:1,snow:0xfe00}],null,true],
    [[{id:1,snow:0xfe00},{id:0,snow:0}],0,true],
    [[{id:1,snow:0xfe00},{id:0,snow:0xff00}],255,true],
    [[{id:1,snow:0xfe00},{id:0,snow:0xff00}],255,false],
  ]) {
    const raw = {device:info ? {extruder:{state:0,info}} : {chamber:{state:0}}, ams:{tray_now:"254",ams:[{id:"0",tray:[tray("0")]}]},vir_slot:both ? [tray("254"),tray("255")] : [tray("255")]};
    const opts = {binary:"Bambu Studio/bambu-studio.exe", profiles:"Bambu Studio/resources/profiles", bambuModel:"h2d",
      status:{connected:true,model:"H2D",status:"IDLE",raw},extraFiles:{"Generic PLA @BBL H2D.json":{name:"Generic PLA @BBL H2D",filament_id:"GFL99"}}};
    const {inventory}=await inventoryFixture(t,opts);
    assert.equal(inventory.current_slot,current);
    const {inventory:proposal}=await inventoryFixture(t,{...opts,tool:"counterpart_propose_filaments",args:{filaments:[],single:{}}});
    if (current === 255 && both) {
      assert.equal(proposal.problems[0].code, "choose-external", "both external holders still need a choice");
      assert.equal(proposal.single.selectedSlot, undefined);
      continue;
    }
    assert.equal(proposal.single.reason === "current", current !== null, proposal.single.note);
    assert.equal(proposal.single.selectedSlot,current ?? 0,proposal.single.note);
  }
});

test("an RFID reread keeps the tray visible without recommending the previous spool", async t => {
  const ams={tray_now:"0", tray_reading_bits:"1", tray_exist_bits:"1", ams:[{id:"0",tray:[
    {id:"0", state:11, tray_info_idx:"GFL99", tray_type:"PLA", tray_color:"000000FF", tag_uid:"0123456789AB"}
  ]}]};
  const opts={binary:"Bambu Studio/bambu-studio.exe",profiles:"Bambu Studio/resources/profiles",
    status:{connected:true,model:"P1S",status:"IDLE",ams,raw:{ams}}};
  const {inventory}=await inventoryFixture(t,opts);
  assert.equal(inventory.recommended,null);
  assert.equal(inventory.trays[0].loaded,false);
  assert.equal(inventory.trays[0].tray_color,null);
  const {inventory:proposal}=await inventoryFixture(t,{...opts,tool:"counterpart_propose_filaments",args:{filaments:[],single:{slot:0}}});
  assert.deepEqual(proposal.trays,[]);
  assert.equal(proposal.unavailable?.[0]?.label, "A1");
  assert.equal(proposal.unavailable[0].colour,undefined);
  assert.equal(proposal.unavailable[0].name,undefined);
});

test("counterpart_propose_filaments: Bambu spools with Studio's colour names, the AMS and the external spool as separate feeds", async t => {
  const status = {
    connected: true, model: "P1S", status: "IDLE",
    ams: { ams: [{ id: "0", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tag_uid: "0123456789AF", tray_color: "000000FF" }, { id: "1", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tag_uid: "0123456789AD", tray_color: "FEC600FF" }] }] },
    raw: { vt_tray: { tray_type: "PLA", tray_info_idx: "GFL99", tray_color: "FFFFFFFF" } },
  };
  const colourCodes = [
    { fila_id: "GFL99", fila_color: ["#000000FF"], fila_color_name: { en: "Black" } },
    { fila_id: "GFL99", fila_color: ["#FEC600FF"], fila_color_name: { en: "Sunflower Yellow" } },
    { fila_id: "GFL99", fila_color: ["#FFFFFFFF"], fila_color_name: { en: "White" } },
  ];
  const { inventory: proposal } = await inventoryFixture(t, { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", status, colourCodes,
    tool: "counterpart_propose_filaments", args: { filaments: [{ index: 1, name: "body", colour: "#000000", material: "PLA" }, { index: 2, name: "markings", colour: "#FFFFFF", material: "PLA" }] } });
  assert.deepEqual(proposal.trays.map(tray => [tray.slot, tray.label, tray.name, tray.feed]),
    [[0, "A1", "Black PLA", "ams"], [1, "A2", "Sunflower Yellow PLA", "ams"], [254, "External", "PLA", "external"]]);
  assert.ok(proposal.trays.every(tray => tray.sliceable && tray.profile), "each spool carries the profile slice_stl takes");
  assert.deepEqual(proposal.proposal.map(row => [row.slot, row.verdict]), [[0, "same-colour"], [1, "closest"]]);
  assert.equal(proposal.proposal[1].note, "PLA is loaded on External, but one print feeds from one source. Closest here: A2 Sunflower Yellow PLA.");
  assert.deepEqual(proposal.mapping, [{ index: 1, slot: 0 }, { index: 2, slot: 1 }]);
});

test("counterpart_propose_filaments never offers a sliced file's colours on a dual-nozzle printer's two external spools as printable", async t => {
  const status = {
    connected: true, model: "H2D", status: "IDLE", ams: { ams: [] },
    raw: { vir_slot: [{ id: "255", tray_type: "PLA", tray_info_idx: "GFL99", tray_color: "FFFFFFFF" }, { id: "254", tray_type: "PLA", tray_info_idx: "GFL99", tray_color: "000000FF" }] },
  };
  const { inventory: proposal } = await inventoryFixture(t, { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", status, bambuModel: "h2d",
    tool: "counterpart_propose_filaments", args: { sliced: true, filaments: [{ index: 1, colour: "#FFFFFF", material: "PLA" }] } });
  assert.deepEqual(proposal.trays, []);
  assert.deepEqual(proposal.unavailable.map(tray => [tray.slot, tray.label]), [[255, "Right external"], [254, "Left external"]]);
  assert.equal(proposal.mapping, undefined);
  assert.deepEqual(proposal.problems.map(problem => problem.code), ["external-nozzle-unverified"]);

  // White is an exact match on the external holder, but only the loaded AMS spool can be verified.
  status.ams.ams = [{id: "0", tray: [{id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "000000FF"}]}];
  for (const chosen of [undefined, [{index: 1, slot: 255}]]) {
    const {inventory} = await inventoryFixture(t, {binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", status, bambuModel: "h2d",
      tool: "counterpart_propose_filaments", args: {sliced: true, filaments: [{index: 1, colour: "#FFFFFF", material: "PLA"}], chosen}});
    assert.deepEqual(inventory.trays.map(t => t.slot), [0]);
    assert.deepEqual(inventory.mapping, chosen ? undefined : [{index: 1, slot: 0}]);
    assert.deepEqual(inventory.problems.map(t => t.code), chosen ? ["external-nozzle-unverified"] : []);
  }
});

test("a multi-colour proposal reads a fresh report and names the printer that needs slicer profiles", async t => {
  const status = {
    connected: true, model: "P1S", status: "IDLE",
    ams: { ams: [{ id: "0", tray: [{ id: "0", state: 11, tray_info_idx: "GFA16", tray_type: "PLA", tray_sub_brands: "PLA Wood", tag_uid: "0123456789AC", tray_color: "995F11FF" },
      { id: "1", state: 11, tray_info_idx: "GFA16", tray_type: "PLA", tray_sub_brands: "PLA Wood", tray_color: "3F231CFF" }] }] },
  };
  const filaments = [{ index: 1, colour: "#995F11", material: "PLA" }, { index: 2, colour: "#3F231C", material: "PLA" }];
  const extraFiles = {
    "Bambu PLA Wood @base.json": { name: "Bambu PLA Wood @base", filament_id: "GFA16", instantiation: "false" },
    "Bambu PLA Wood @BBL X1C.json": { name: "Bambu PLA Wood @BBL X1C", inherits: "Bambu PLA Wood @base", compatible_printers: ["Bambu Lab P1S 0.4 nozzle"] },
  };
  const { inventory, read, profilesRoot, selectedRoot } = await inventoryFixture(t, {
    binary: "bin/bambu-studio", profiles: "staged", missing: true, status, extraFiles,
    colourCodes: [{ fila_id: "GFA16", fila_color: ["#995F11FF"], fila_color_name: { en: "Clay Brown" } }],
    tool: "counterpart_propose_filaments", args: { filaments },
  });
  assert.equal(inventory.problems[0].code, "no-profile");
  assert.match(inventory.problems[0].message, /loaded spools.*profiles for P1S/);
  assert.equal(inventory.mapping, undefined);
  // The same running server finds the profiles once Studio is installed at the selected path.
  await fs.rename(profilesRoot, selectedRoot);
  const installed = await read();
  assert.deepEqual(installed.problems, []);
  assert.deepEqual(installed.mapping, [{ index: 1, slot: 0 }, { index: 2, slot: 1 }]);
  assert.equal(installed.trays[0].name, "Clay Brown PLA Wood");
  assert.equal(await fs.realpath(installed.trays[0].profile), await fs.realpath(path.join(selectedRoot, "BBL", "filament", "Bambu PLA Wood @BBL X1C.json")));
});

test("a single-spool proposal with loaded spools but no matching preset names the printer that needs slicer profiles", async t => {
  const { inventory } = await inventoryFixture(t, {
    binary: "bin/bambu-studio", profiles: "staged", missing: true,
    tool: "counterpart_propose_filaments", args: { filaments: [], single: {} },
  });
  assert.equal(inventory.problems[0].code, "no-profile");
  assert.match(inventory.problems[0].message, /loaded spools.*profiles for P1S/);
  assert.equal(inventory.single.note, inventory.problems[0].message);
});

test("direct inventory uses the same tagged identity as live progress, including dock 7 of an AMS-3H", async t => {
  const colourCodes = [{fila_id:"GFG01", color_code:"P1", fila_color:["#F9C1BD80"], fila_color_name:{en:"Translucent Pink"}}];
  const base = {state:11,tray_type:"PETG",tray_sub_brands:"PETG Translucent",tray_info_idx:"GFG01",tray_color:"F9C1BD80",tray_id_name:"G01-P1"};
  const ams = {tray_now:"6",tray_exist_bits:"c00000000",tray_read_done_bits:"1ff0000000",tray_reading_bits:"0",ams:[{id:"32",tray:[
    {...base,id:"6",tag_uid:"01234567890ABC"},{...base,id:"7"},{...base,id:"8",tag_uid:"01234567890ABD"}]}]};
  const status = {connected:true,model:"H3C",status:"RUNNING",raw:{ams}};
  const {inventory} = await inventoryFixture(t, {binary:"bin/studio", profiles:"profiles", override:true,
    status, colourCodes, bambuModel:"h3c"});
  assert.equal(inventory.current_slot,34);
  assert.equal(inventory.recommended,null);
  assert.ok(inventory.slots.every(slot => !slot.profile));
  assert.deepEqual(inventory.trays.map(row=>[row.slot,row.label,row.loaded,row.spool_name]),[
    [34,"AMS-3H 7",true,"Translucent Pink PETG"],[35,"AMS-3H 8",true,"PETG Translucent"],[36,"AMS-3H 9",false,null],
  ]);
});

test("a running MCP drops stale profile matches and colour names when Studio replaces its tree", async t => {
  const tagged = structuredClone(ONE_TRAY);
  tagged.ams.ams[0].tray[0].tag_uid = "0123456789AB";
  const colours = en => [{ fila_id: "GFL99", fila_color: ["#FFFFFFFF"], fila_color_name: { en } }];
  const { inventory, read, filamentDir } = await inventoryFixture(t, {
    binary: "BambuStudio.app/Contents/MacOS/BambuStudio", profiles: "BambuStudio.app/Contents/Resources/profiles",
    status: tagged, colourCodes: colours("White"),
  });
  assert.equal(inventory.summary.resolved_profile_slots, 1);
  assert.equal(inventory.trays[0].spool_name, "White PLA");
  // A bundle replacement: the old tree moves aside and a new one appears at the same path.
  await fs.rename(filamentDir, filamentDir + ".old");
  await fs.mkdir(path.join(filamentDir, "Vendor"), { recursive: true });
  await fs.writeFile(path.join(filamentDir, "filaments_color_codes.json"), JSON.stringify({ data: colours("Jade White") }));
  const leaf = path.join(filamentDir, "Vendor", "PLA.json");
  const preset = printer => JSON.stringify({ name: "Vendor PLA", filament_id: "GFL99", compatible_printers: [printer] });
  await fs.writeFile(leaf, preset("Bambu Lab X1 Carbon 0.4 nozzle"));
  const replaced = await read();
  assert.equal(replaced.trays[0].resolved_profile_path, null);
  assert.equal(replaced.trays[0].spool_name, "Jade White PLA");
  // An in-place edit to one profile, then its removal.
  await fs.writeFile(leaf, preset("Bambu Lab P1S 0.4 nozzle") + "\n");
  assert.equal(await fs.realpath((await read()).trays[0].resolved_profile_path), await fs.realpath(leaf));
  await fs.unlink(leaf);
  assert.equal((await read()).trays[0].resolved_profile_path, null);
});

test("Bambu filament inventory resolves P1S shared X1C/nozzle profiles via compatible_printers instead of uninstantiable @base (bambu-printer-mcp#198)", async t => {
  const status = {
    connected: true, model: "P1S", status: "IDLE",
    ams: {
      tray_now: "0",
      ams: [{
        id: "0",
        tray: [
          { id: "0", state: 11, tray_info_idx: "GFG60", tray_type: "PETG", tray_sub_brands: "PolyLite PETG", tray_color: "FFFFFFFF" },
          { id: "1", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "000000FF" },
          { id: "2", state: 11, tray_info_idx: "GFL00", tray_type: "PLA", tray_sub_brands: "PolyLite PLA", tray_color: "FF0000FF" },
          { id: "3", state: 11, tray_info_idx: "GFB61", tray_type: "ASA", tray_sub_brands: "PolyLite ASA", tray_color: "0000FFFF" },
        ],
      }],
    },
  };
  const extraFiles = {
    "PolyLite PETG @base.json": { name: "PolyLite PETG @base", filament_id: "GFG60", instantiation: "false" },
    "PolyLite PETG @BBL X1C.json": {
      name: "PolyLite PETG @BBL X1C", inherits: "PolyLite PETG @base", instantiation: "true",
      filament_max_volumetric_speed: ["11.5"],
      compatible_printers: ["Bambu Lab X1 Carbon 0.4 nozzle", "Bambu Lab P1S 0.4 nozzle", "Bambu Lab P1S 0.6 nozzle", "Bambu Lab P1S 0.8 nozzle"],
    },
    "PolyLite PETG @BBL X1C 0.2 nozzle.json": {
      name: "PolyLite PETG @BBL X1C 0.2 nozzle", inherits: "PolyLite PETG @BBL X1C", instantiation: "true",
      compatible_printers: ["Bambu Lab X1 Carbon 0.2 nozzle", "Bambu Lab P1S 0.2 nozzle"],
    },
    "PolyLite PETG @BBL P1P.json": {
      name: "PolyLite PETG @BBL P1P", inherits: "PolyLite PETG @base", instantiation: "true",
      compatible_printers: ["Bambu Lab P1P 0.4 nozzle", "Bambu Lab P1P 0.6 nozzle"],
    },
    "Generic PLA @base.json": { name: "Generic PLA @base", filament_id: "GFL99", instantiation: "false" },
    "Generic PLA.json": {
      name: "Generic PLA", inherits: "Generic PLA @base", instantiation: "true",
      compatible_printers: ["Bambu Lab X1 Carbon 0.4 nozzle", "Bambu Lab P1S 0.4 nozzle", "Bambu Lab P1S 0.6 nozzle"],
    },
    "Generic PLA @0.2 nozzle.json": {
      name: "Generic PLA @0.2 nozzle", inherits: "Generic PLA @base", instantiation: "true",
      compatible_printers: ["Bambu Lab X1 Carbon 0.2 nozzle", "Bambu Lab P1S 0.2 nozzle"],
    },
    "PolyLite PLA @base.json": { name: "PolyLite PLA @base", filament_id: "GFL00", instantiation: "false" },
    "PolyLite PLA @BBL X1C.json": {
      name: "PolyLite PLA @BBL X1C", inherits: "PolyLite PLA @base", instantiation: "true",
      compatible_printers: ["Bambu Lab X1 Carbon 0.4 nozzle", "Bambu Lab P1S 0.4 nozzle", "Bambu Lab P1S 0.6 nozzle"],
    },
    "PolyLite ASA @base.json": { name: "PolyLite ASA @base", filament_id: "GFB61", instantiation: "false" },
    "PolyLite ASA @BBL X1C.json": {
      name: "PolyLite ASA @BBL X1C", inherits: "PolyLite ASA @base", instantiation: "true",
      compatible_printers: ["Bambu Lab X1 Carbon 0.4 nozzle", "Bambu Lab P1S 0.4 nozzle", "Bambu Lab P1S 0.6 nozzle"],
    },
  };

  const { inventory } = await inventoryFixture(t, {
    binary: "Bambu Studio/bambu-studio.exe",
    profiles: "Bambu Studio/resources/profiles",
    bambuModel: "p1s",
    status,
    extraFiles,
    args: { bambu_model: "p1s", nozzle_diameter: "0.6" },
  });

  assert.deepEqual(
    inventory.trays.map(tray => path.basename(tray.resolved_profile_path)),
    [
      "PolyLite PETG @BBL X1C.json",
      "Generic PLA.json",
      "PolyLite PLA @BBL X1C.json",
      "PolyLite ASA @BBL X1C.json",
    ]
  );
  assert.deepEqual(
    inventory.slots.map(slot => path.basename(slot.profile)),
    [
      "PolyLite PETG @BBL X1C.json",
      "Generic PLA.json",
      "PolyLite PLA @BBL X1C.json",
      "PolyLite ASA @BBL X1C.json",
    ]
  );
  for (const tray of inventory.trays) {
    assert.equal(tray.profile_resolution, "exact-model-nozzle");
    assert.equal(tray.match_confidence, "high");
    assert.ok(tray.profile_candidates.every(p => !p.endsWith("@base.json")), `no @base candidate for ${tray.tray_info_idx}`);
  }
  assert.equal(path.basename(inventory.recommended.load_filaments), "PolyLite PETG @BBL X1C.json");

  const { inventory: inventory02 } = await inventoryFixture(t, {
    binary: "Bambu Studio/bambu-studio.exe",
    profiles: "Bambu Studio/resources/profiles",
    bambuModel: "p1s",
    status,
    extraFiles,
    args: { bambu_model: "p1s", nozzle_diameter: "0.2" },
  });
  assert.equal(path.basename(inventory02.trays[0].resolved_profile_path), "PolyLite PETG @BBL X1C 0.2 nozzle.json");
  assert.equal(path.basename(inventory02.trays[1].resolved_profile_path), "Generic PLA @0.2 nozzle.json");
});

test("Bambu filament inventory ranks multiple compatible_printers matches by model code, nozzle, and shortest name, including subdirectories", async t => {
  const status = {
    connected: true, model: "P1S", status: "IDLE",
    ams: {
      tray_now: "0",
      ams: [{
        id: "0",
        tray: [
          { id: "0", state: 11, tray_info_idx: "GFM01", tray_type: "PLA", tray_color: "FFFFFFFF" },
          { id: "1", state: 11, tray_info_idx: "GFP01", tray_type: "PA", tray_color: "000000FF" },
          { id: "2", state: 11, tray_info_idx: "GFS01", tray_type: "PLA", tray_color: "FF0000FF" },
        ],
      }],
    },
  };
  const extraFiles = {
    "Test Brand PLA @base.json": { name: "Test Brand PLA @base", filament_id: "GFM01", instantiation: "false" },
    "Test Brand PLA @BBL X1C.json": {
      name: "Test Brand PLA @BBL X1C", inherits: "Test Brand PLA @base", instantiation: "true",
      compatible_printers: ["Bambu Lab P1S 0.6 nozzle"],
    },
    "Test Brand PLA @BBL P1S.json": {
      name: "Test Brand PLA @BBL P1S", inherits: "Test Brand PLA @base", instantiation: "true",
      compatible_printers: ["Bambu Lab P1S 0.6 nozzle"],
    },
    "Polymaker/Fiberon PA6-GF @base.json": { name: "Fiberon PA6-GF @base", filament_id: "GFP01", instantiation: "false" },
    "Polymaker/Fiberon PA6-GF @BBL X1C.json": {
      name: "Fiberon PA6-GF @BBL X1C", inherits: "Fiberon PA6-GF @base", instantiation: "true",
      compatible_printers: ["Bambu Lab P1S 0.6 nozzle"],
    },
    "Short Name PLA @base.json": { name: "Short Name PLA @base", filament_id: "GFS01", instantiation: "false" },
    "Short Name PLA Silk @BBL X1C.json": {
      name: "Short Name PLA Silk @BBL X1C", inherits: "Short Name PLA @base", instantiation: "true",
      compatible_printers: ["Bambu Lab P1S 0.6 nozzle"],
    },
    "Short Name PLA @BBL X1C.json": {
      name: "Short Name PLA @BBL X1C", inherits: "Short Name PLA @base", instantiation: "true",
      compatible_printers: ["Bambu Lab P1S 0.6 nozzle"],
    },
  };

  const { inventory } = await inventoryFixture(t, {
    binary: "Bambu Studio/bambu-studio.exe",
    profiles: "Bambu Studio/resources/profiles",
    bambuModel: "p1s",
    status,
    extraFiles,
    args: { bambu_model: "p1s", nozzle_diameter: "0.60" },
  });

  assert.deepEqual(
    inventory.trays.map(tray => path.basename(tray.resolved_profile_path)),
    [
      "Test Brand PLA @BBL P1S.json",
      "Fiberon PA6-GF @BBL X1C.json",
      "Short Name PLA @BBL X1C.json",
    ]
  );
});

test("an unaddressed row cannot borrow the next spool's sensor or shadow its HT slot", async t => {
  const tray = {id: "0", state: 0, tray_type: "PLA", tray_info_idx: "GFL99", tray_color: "FFFFFFFF"};
  const ams = {tray_exist_bits: "10001", ams: [{id: "0", tray: [{}, tray]}, {id: "128", tray: [{}, tray]}]};
  const status = {connected: true, model: "P1S", status: "IDLE", ams, raw: {ams}};
  const fixture = {binary: "bin/studio", profiles: "profiles", status, bambuModel: "p1s"};
  const {inventory} = await inventoryFixture(t, fixture);
  assert.deepEqual(inventory.trays.map(t => t.slot), [0, 128]);
  const {inventory: proposal} = await inventoryFixture(t, {...fixture, tool: "counterpart_propose_filaments",
    args: {filaments: [{index: 1, material: "PLA"}], sliced: true, chosen: [{index: 1, slot: 128}]}});
  assert.deepEqual(proposal.trays.map(t => t.slot), [0, 128]);
  assert.equal(proposal.unavailable, undefined);
  assert.deepEqual(proposal.mapping, [{index: 1, slot: 128}]);
});
