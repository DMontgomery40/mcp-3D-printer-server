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
  }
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
      const ams = {tray_now:"0", ams:[{id:"0", tray:[
        {id:"0", state:11, tray_info_idx:"GFA00", tray_type:"PLA", tray_color:"000000FF"},
        {id:"2", state:11, tray_info_idx:"GFG01", tray_type:"PETG", tray_color:++reads > 2 ? "FFFFFF80" : "77EDD780"}
      ]}]};
      return {connected:true, model:"P1S", status:"IDLE", ams, raw:{ams}};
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
});
