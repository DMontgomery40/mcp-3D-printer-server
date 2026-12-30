import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { trackedMkdtempSync } from "./support/temp.mjs";
import { loadColourNames } from "../dist/counterpart/filaments.js";
import { activeSpool } from "../dist/counterpart/active-filament.js";
import { mapBambu } from "../dist/counterpart/progress.js";

const pink = {fila_id:"GFG01", color_code:"P1", fila_color:["#F9C1BD80"], fila_color_name:{en:"Translucent Pink"}};
const tagged = {id:"6", tray_type:"PETG", tray_sub_brands:"PETG Translucent", tray_info_idx:"GFG01", tray_id_name:"G01-P1",
  tray_color:"F9C1BD80", cols:["F9C1BD80"], state:11, tag_uid:"0102030405060708"};
const raw = (tray={}, ams={}) => ({gcode_state:"RUNNING", device:{extruder:{state:2, info:[{id:0, snow:0x2006}]}},
  ams:{tray_now:"8", tray_exist_bits:"1ff0000000", tray_reading_bits:"0", tray_read_done_bits:"1ff0000000",
    ams:[{id:"32",tray:[{id:"8",tray_type:"PLA",tray_color:"3F231CFF"},{...tagged,...tray}]}],...ams}});
const report = (data, names) => mapBambu(data,new Date(0).toISOString(),{connected:true,serial:"32XTEST",model:"h3c",names}).activeFilament;
function studio(t, entries=[pink]) {
  const dir=trackedMkdtempSync(path.join(os.tmpdir(),"spool-words-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,"filaments_color_codes.json"),JSON.stringify({data:entries}));
  return loadColourNames(dir);
}

test("print progress follows the H3C tool change and reads Translucent Pink from tagged SKU G01-P1", t => {
  const names=studio(t);
  assert.deepEqual(report(raw(),names), {slot:"34", label:"AMS-3H 7", material:"PETG", color:"#F9C1BD", name:"Translucent Pink PETG", nameSource:"rfid"});
  const next=raw();
  next.device.extruder.info[0].snow=0x2008;
  assert.deepEqual(report(next,names), {slot:"36", label:"AMS-3H 9", material:"PLA", color:"#3F231C"});
  next.device.extruder.info[0].snow=0xffff;
  assert.equal(report(next,names),undefined);
});

test("RGB alone, an untagged spool, a conflicting SKU and an ambiguous product never supply a colour name", t => {
  const names=studio(t);
  for (const change of [{tag_uid:undefined},{tag_uid:"00000000"},{tray_id_name:"G01-P2"},{tray_info_idx:"GFG02"},
    {cols:["F9C1BD80","FF0000FF"]},{tray_color:"F9C1BDFF",cols:[]},{tray_color:"F9C1BD",cols:[]}]) {
    const spool=report(raw(change),names);
    assert.equal(spool.name,undefined,JSON.stringify(change));
    assert.equal(spool.nameSource,undefined);
    assert.equal(spool.material,"PETG");
  }
  assert.equal(report(raw(),studio(t,[pink,{...pink,fila_color_name:{en:"Different"}}])).name,undefined);
  assert.equal(report(raw(),undefined).name,undefined);
});

test("a missing, duplicate, vacant or still-reading tray cannot show a previous spool", t => {
  const names=studio(t);
  for (const change of [{tray_exist_bits:"0"},{tray_reading_bits:"400000000"},{tray_read_done_bits:"0"},
    {ams:[]},{ams:[{id:"32",tray:[tagged,tagged]}]}]) assert.deepEqual(report(raw({},change),names),{slot:"34"});
  const dual={device:{extruder:{state:0,info:[{id:0,snow:0xff00},{id:1,snow:0xfe00}]}},
    vir_slot:[{id:"254",tray_type:"TPU",tray_color:"00FF00FF"}],vt_tray:tagged};
  assert.deepEqual(activeSpool(dual,"h2d"),{slot:"255"});
  const partial={ams:{tray_now:"254"},vir_slot:[{...tagged,id:"254"}]};
  for (const extruder of [{state:0,info:[{id:1,snow:0xfe00}]}, {info:[{id:0,snow:0xfe00}]},
      {state:0,info:[{id:0,snow:0xfe00},{id:0,snow:0xff00}]}]) {
    assert.equal(activeSpool({...partial,device:{extruder}},"h2d",undefined,names),undefined);
  }
  assert.deepEqual(activeSpool({ams:{tray_now:"254"},vt_tray:{tray_type:"",tray_color:"FFFFFF00"}},"p1s"),{slot:"ext"});
});

test("a stable tagged product is independent of palette labels, the previous RFID during a change is not used", async () => {
  const {spoolIdentity, taggedProfile, NO_COLOUR_NAMES} = await import("../dist/counterpart/spool-identity.js");
  const {cadMaterials} = await import("../dist/cad/materials.js");
  for (const swatch of [{tray_color:"FF0011FF"}, {cols:["F9C1BD80","002211FF"]}, {tray_color:undefined}]) {
    const {ams} = raw({...swatch, tray_info_idx:"GFA01", tray_type:"PLA", tray_sub_brands:undefined});
    const tray=ams.ams[0].tray.find(item=>item.id==="6");
    const o={ams,unit:32,local:6,slot:34};
    assert.equal(spoolIdentity(tray,o,NO_COLOUR_NAMES),undefined);
    assert.equal(taggedProfile(tray,o),"rfid");
    assert.equal(taggedProfile(tray,{...o,ams:{...ams,tray_reading_bits:"1ff0000000"}}),undefined);
    assert.equal(taggedProfile(tray,{...o,ams:{...ams,tray_exist_bits:"0"}}),undefined);
    for(const tag_uid of ["","0000000000000000","FFFFFFFFFFFFFFFF","112"])assert.equal(taggedProfile({...tray,tag_uid},o),undefined);
    const result=await cadMaterials({inventory:{loaded:[{material:"PLA",filamentId:tray.tray_info_idx,profileSource:taggedProfile(tray,o)}]}});
    assert.match(JSON.stringify(result),/Bambu PLA Matte/);
  }
});
