import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { trackedMkdtemp } from "./support/temp.mjs";

test("single-colour MCP calls use a new printer report and never ignore a malformed choice", async t => {
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "single-filament-"));
  const client = new Client({name:"single-colour-client", version:"1"});
  t.after(async () => {
    try { await client.close(); } finally { await fs.rm(home, {recursive:true, force:true}); }
  });
  const profiles = path.join(home, "profiles");
  const filament = path.join(profiles, "BBL", "filament");
  await fs.mkdir(filament, {recursive:true});
  await fs.mkdir(path.join(profiles, "BBL", "machine"), {recursive:true});
  for (const [material, id] of [["PLA","GFA00"], ["PETG","GFG01"]]) {
    const base = "Generic " + material + " @base";
    const name = "Generic " + material + " @BBL P1S";
    await fs.writeFile(path.join(filament, base + ".json"), JSON.stringify({name:base, filament_id:id}));
    await fs.writeFile(path.join(filament, name + ".json"), JSON.stringify({name, inherits:base}));
    for (const model of ["X1C", "H2D"]) {
      const other = name.replace("P1S", model);
      await fs.writeFile(path.join(filament, other + ".json"), JSON.stringify({name:other, inherits:base}));
    }
  }
  for (const [name, profile] of [
    ["Enclosed ABS @base", {filament_id:"EXTRA", instantiation:"false"}],
    ["Enclosed ABS @BBL P1S", {inherits:"Enclosed ABS @base", compatible_printers:["Bambu Lab P1S 0.6 nozzle"]}],
  ]) await fs.writeFile(path.join(filament, name + ".json"), JSON.stringify({name, ...profile}));
  // Substitute only the hardware read. Exercise the real tools/call parser and profile resolution.
  const printer = new URL("../dist/printers/bambu.js", import.meta.url).href;
  const countFile = path.join(home, "reads");
  const preload = `
    import { BambuImplementation } from ${JSON.stringify(printer)};
    import { appendFileSync } from "node:fs";
    let reads = 0;
    const proto = BambuImplementation.prototype;
    proto.getStatus = async () => { throw new Error("display cache must not supply the selected spool"); };
    proto.getSafetyStatus = async () => {
      appendFileSync(${JSON.stringify(countFile)}, "x");
      reads++;
      if (reads === 4) return {connected:true, model:"P1S", raw:{vt_tray:{tray_type:""}}};
      if (reads === 8) return {connected:true, model:"H3C", raw:{model_id:"N10"}};
      const ams = {tray_now:reads === 6 ? "254" : "0", ams:[{id:"0", tray:[
        {id:"0", state:11, tray_info_idx:"GFA00", tray_type:"PLA", tray_color:"000000FF"},
        {id:"2", state:11, tray_info_idx:"GFG01", tray_type:"PETG", tray_color:reads > 2 ? "FFFFFF80" : "77EDD780"}
      ]}]};
      if (reads === 7) ams.ams[0].tray = [
        {id:"0",state:11,tray_info_idx:"EXTRA",tray_type:"ABS",tray_color:"313131FF"}
      ];
      if (reads >= 25) {
        ams.ams[0].tray = [{id:"0", state:11, tray_type:"PLA", tray_color:"FEC600FF"}];
        return {connected:true, model:"P1S", status:"IDLE", ams, raw:{ams}};
      }
      if (reads === 24) {
        const partial = {id:"0", state:0, tray_info_idx:"GFG01", tray_sub_brands:"PETG Basic", tray_color:"FFFFFF00"};
        ams.ams[0].tray = [partial, ams.ams[0].tray[1]];
        ams.tray_exist_bits = "5";
        return {connected:true, model:"P1S", status:"IDLE", ams, raw:{ams}};
      }
      if (reads >= 18) {
        const left = {id:"254", state:11, tray_type:"PLA", ...(reads !== 20 && {tray_color:"00000000"})};
        const right = {id:"255", state:11, tray_type:"PLA", tray_color:"FEC600FF", tray_info_idx:"GFA00"};
        const vir_slot = reads === 21 ? [left] : reads === 22 ? [right] : reads === 23 ? [{id:"254", tray_type:""}, right] : [left, right];
        const raw = reads === 18 ? {vt_tray:left} : {vir_slot};
        ams.ams[0].tray = [{id:"0", state:0}];
        ams.tray_exist_bits = "0";
        return {connected:true, model:reads === 18 ? "P1S" : "H2D", status:"IDLE", ams, raw:{...raw, ams}};
      }
      if (reads >= 16) {
        // A1 retains a stale product. A2 has filament but no identity, A3 has a product but no colour.
        ams.tray_exist_bits = reads === 16 ? "6" : "4";
        ams.ams[0].tray.push({id:"1",state:0});
        if (reads === 16) delete ams.ams[0].tray[1].tray_color;
        return {connected:true, model:"P1S", status:"IDLE", ams, raw:{ams}};
      }
      if (reads >= 13) {
        ams.ams[0].id = reads === 13 ? "4" : reads === 14 ? "3" : "128";
        ams.ams[0].tray = [{...ams.ams[0].tray[0], id:reads === 14 ? "3" : "0"}];
        return {connected:true, model:"P1S", status:"IDLE", ams, raw:{ams}};
      }
      if (reads >= 9) {
        ams.tray_now = "254";
        const spool = {...ams.ams[0].tray[0], id:"255", tray_color:"BB2200FF"};
        const vir_slot = reads === 12 ? [spool, {id:255, tray_type:""}] : reads === 10 ? [spool, {...spool,id:"254"}] : [spool];
        return {connected:true, model:reads >= 11 ? "H2D" : "X1C", status:"IDLE", ams, raw:{ams, vir_slot, vt_tray:spool}};
      }
      const vt_tray = reads === 6 ? {...ams.ams[0].tray[0], id:"254", tray_color:"BB2200FF"} : undefined;
      return {connected:true, model:"P1S", status:"IDLE", ams, raw:{ams,vt_tray}};
    };
  `;
  const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const transport = new StdioClientTransport({command:process.execPath,
    args:["--import", "data:text/javascript;base64," + Buffer.from(preload).toString("base64"), server],
    cwd:home, stderr:"pipe", env:{
      HOME:home, USERPROFILE:home, MCP_TRANSPORT:"stdio", PRINTER_TYPE:"bambu", PRINTER_HOST:"127.0.0.1",
      BAMBU_PRINTER_HOST:"127.0.0.1", BAMBU_SERIAL:"01PTEST", BAMBU_PRINTER_SERIAL:"01PTEST",
      BAMBU_TOKEN:"TEST", BAMBU_PRINTER_ACCESS_TOKEN:"TEST", BAMBU_MODEL:"p1s", BAMBU_PRINTER_MODEL:"p1s",
      SLICER_TYPE:"bambustudio", BAMBU_PROFILES_ROOT:profiles,
    }});
  await client.connect(transport);
  const call = args => client.callTool({name:"counterpart_propose_filaments",
    arguments:{single:{preferredMaterial:"PLA"}, filaments:[], ...args}});
  for (const args of [{chosen:"2"}, {chosen:null}, {filaments:null}, {painted:2}, {sliced:"true"}, {single:{slot:-1}}]) {
    const invalid = await call(args);
    assert.equal(invalid.isError, true, JSON.stringify(args));
  }
  const configuredMonitor = await call({bambu_serial:"32XTEST", bambu_token:"test", bambu_model:"p1s"});
  assert.equal(configuredMonitor.isError, true);
  assert.match(configuredMonitor.content[0].text, /H3C feeds are unavailable/);
  await assert.rejects(fs.access(countFile), {code:"ENOENT"});
  const first = await call({});
  assert.notEqual(first.isError, true, first.content?.[0]?.text);
  const { single, trays } = first.structuredContent;
  assert.equal(single.proposedSlot, 0);
  assert.equal(single.selectedSlot, 0);
  const {slot, colour, material, filamentId} = trays.find(tray => tray.slot === 2);
  const chosen = [{index:1, slot, colour, material, filamentId}];
  const second = (await call({chosen})).structuredContent;
  assert.equal(second.single.proposedSlot, 0);
  assert.equal(second.single.selectedSlot, 2);
  assert.equal(second.single.selection.material, "PETG");
  assert.equal(path.basename(second.single.profile), "Generic PETG @BBL P1S.json");
  const changed = (await call({chosen})).structuredContent;
  assert.equal(changed.problems[0].code, "spool-changed");
  assert.equal(changed.mapping, undefined);
  assert.equal(changed.single.selection, undefined);
  assert.equal(await fs.readFile(countFile, "utf8"), "xxx");
  const sparse = (await call({})).structuredContent;
  assert.equal(sparse.single.selectedSlot, 0, "an empty vt_tray is not the AMS report");
  assert.equal(await fs.readFile(countFile, "utf8"), "xxxxx");
  const external = (await call({})).structuredContent;
  assert.equal(external.single.selectedSlot, 254);
  assert.equal(external.single.reason, "current");
  assert.equal(external.single.selection.useAms, false);
  assert.equal(external.single.colour, "#BB2200");
  const incompatible = (await call({nozzle_diameter:"0.4"})).structuredContent;
  assert.equal(incompatible.single.needsChoice, true);
  assert.equal(incompatible.problems[0].code, "no-profile");
  assert.equal(incompatible.single.profile, undefined);
  const monitor = await call({});
  assert.equal(monitor.isError, true);
  assert.match(monitor.content[0].text, /H3C/);
  const badModel = await call({bambu_model:123});
  assert.equal(badModel.isError, true);
  assert.match(badModel.content[0].text, /[Mm]odel/);
  assert.equal(await fs.readFile(countFile, "utf8"), "xxxxxxxx");
  // X1C reports virtual id 255 with tray_now 254, even with an AMS attached.
  const x1 = (await call({bambu_model:"x1c", bambu_serial:"00MTEST", bambu_token:"test"})).structuredContent;
  assert.equal(x1.single.selectedSlot, 254);
  assert.equal(x1.single.reason, "current");
  assert.deepEqual(x1.single.selection.amsSlots, [254]);
  assert.equal(x1.trays.find(t => t.feed === "external").label, "External");
  const ambiguous = await call({bambu_model:"x1c", bambu_serial:"00MTEST", bambu_token:"test", single:{feed:"external"}});
  assert.ok(ambiguous.isError || ambiguous.structuredContent.single.needsChoice);
  const dual = (await call({bambu_model:"h2d", bambu_serial:"094TEST", bambu_token:"test", single:{feed:"external", slot:255}})).structuredContent;
  assert.equal(dual.single.selectedSlot, 255);
  assert.equal(dual.trays.find(t => t.feed === "external").label, "Right external");
  const duplicate = await call({bambu_model:"h2d", bambu_serial:"094TEST", bambu_token:"test", single:{feed:"external", slot:255}});
  assert.equal(duplicate.isError, true);
  assert.match(duplicate.content[0].text, /ambiguous/);
  const outside = await call({});
  assert.equal(outside.isError, true);
  assert.match(outside.content[0].text, /ambiguous AMS/);
  for (const slot of [15, 128]) {
    const valid = await call({});
    assert.deepEqual(valid.structuredContent?.single.selection?.amsSlots, [slot], valid.content[0].text);
  }
  const unknown = (await call({})).structuredContent;
  assert.deepEqual(unknown.trays, []);
  assert.equal(unknown.single.needsChoice, true);
  assert.equal(unknown.single.selection, undefined);
  assert.deepEqual(unknown.unavailable.map(t => t.slot).sort(), [1, 2]);
  const minimal = unknown.unavailable.find(t => t.slot === 1);
  assert.deepEqual(Object.keys(minimal).sort(), ["feed", "label", "reason", "slot"]);
  assert.match(minimal.reason, /material/);
  assert.match(unknown.unavailable.find(t => t.slot === 2).reason, /colour/);
  const recovered = (await call({})).structuredContent;
  assert.deepEqual(recovered.trays.map(t => t.slot), [2]);
  assert.equal(recovered.unavailable, undefined);
  assert.equal(recovered.single.selectedSlot, 2);
  const sliced = async (dual = false) => {
    const answer = await client.callTool({name:"counterpart_propose_filaments", arguments:{
      ...(dual && {bambu_model:"h2d", bambu_serial:"094TEST", bambu_token:"test"}),
      sliced:true, filaments:[{index:1, material:"PLA", colour:"#FEC600"}]}});
    assert.notEqual(answer.isError, true, answer.content?.[0]?.text);
    return answer.structuredContent;
  };
  const transparent = await sliced();
  assert.deepEqual(transparent.mapping, [{index:1, slot:254}]);
  assert.equal(transparent.trays[0].colour, "#00000000");
  assert.equal(transparent.trays[0].opacity, "clear");
  for (const count of [2, 1, 1, 1, 1]) {
    const both = await sliced(true);
    assert.deepEqual(both.trays, []);
    assert.equal(both.unavailable.filter(spool => spool.colour).length, count);
    assert.equal(both.problems[0].code, "external-nozzle-unverified");
    assert.equal(both.mapping, undefined);
  }
  const partial = await sliced();
  assert.equal(partial.unavailable[0].name, "PETG Basic");
  assert.equal(partial.unavailable[0].colour, undefined);
  assert.match(partial.problems[0].message, /set the filament/);
  assert.equal(partial.mapping, undefined);
  const missingId = await sliced();
  assert.equal(missingId.mapping, undefined);
  assert.deepEqual(missingId.trays, []);
  assert.equal(missingId.unavailable[0].material, "PLA");
  assert.equal(missingId.unavailable[0].colour, "#FEC600");
  assert.match(missingId.unavailable[0].reason, /filament ID/);
});
