import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {trackedMkdtempSync} from "./support/temp.mjs";
import {cadMaterials} from "../dist/cad/materials.js";
import {lab} from "../dist/cad/palette.js";
import JSZip from "jszip";
import {includeMixedSlots,materialPlan,mixtures} from "../dist/slicer/optical.js";
import {mixedWalls} from "../dist/slicer/mixed-walls.js";

test("stocked color recipes use product identity, one physical pair for both endpoints, and no synthetic matches",async t=>{
  const root=trackedMkdtempSync(path.join(os.tmpdir(),"studio-recipes-"));
  const before=process.env.BAMBU_PROFILES_ROOT;
  process.env.BAMBU_PROFILES_ROOT=path.join(root,"profiles");
  t.after(()=>{
    if(before===undefined)delete process.env.BAMBU_PROFILES_ROOT;
    else process.env.BAMBU_PROFILES_ROOT=before;
    fs.rmSync(root,{recursive:true,force:true});
  });
  const spools=[{name:"PLA Palette Cyan",vendor:"Bambu Lab",material:"PLA",filamentId:"GFA20",colours:["#00FFFF"]},
    {name:"PLA Palette Magenta",vendor:"Bambu Lab",material:"PLA",filamentId:"GFA20",colours:["#EE4488"]}];
  const req={target:"#424286",top:"#722799",spools};
  assert.equal((await cadMaterials({palette:req})).status,"missing_recipe_table");
  assert.ok(Math.abs(lab("#FFFFFF")[0]-100)<.001);
  assert.ok(Math.abs(lab("#FF0000")[1]-80.092)<.01);
  const components=[{key:"Cyan",rgb:"#00FFFF"},{key:"Magenta",rgb:"#FF00FF"}];
  const row=(ratios,rgb)=>({mode:"CMYKW",material:"PLA Palette",components,ratios,measured_rgb:rgb,measured_lab:lab(rgb),source:"measured"});
  const entries=[row([25,75],req.target),row([75,25],req.top)];
  fs.mkdirSync(path.join(root,"filament_mixing"));
  fs.writeFileSync(path.join(root,"filament_mixing","standard_color_recipes.json"),JSON.stringify({entries}));
  const match=await cadMaterials({palette:req});
  assert.equal(match.status,"palette");
  assert.equal(match.virtual_slot,3);
  const group=await cadMaterials({palette:{...req,spools:[{material:"PLA",filamentId:"GFA20",colours:["#00FFFF","#FF00FF"]}]}});
  assert.equal(group.status,"palette");
  assert.equal(group.components[1].index,0);
  assert.equal(group.components[1].display_rgb,"#FF00FF");
  assert.deepEqual(match.palette.gradient_pct,[25,75]);
  assert.deepEqual(match.palette.components,["#00FFFF","#EE4488"]);
  assert.equal(match.endpoints[1].delta_e76,0);
  assert.match(match.limits.join(" " ),/different display hex/);
  for(const override of [{vendor:"Other"},{material:"ABS"},{filamentId:"GFA00"},{colours:["#00FFFF"]}]){
    const value=await cadMaterials({palette:{...req,spools:[spools[0],{...spools[1],...override}]}});
    assert.equal(value.status,"no_stocked_mix");
  }
  assert.equal((await cadMaterials({palette:{target:"#FF00FF"}})).status,"unknown");
});

const input={components:["#111111","#AAAAAA"],ratios_pct:[35,65],preview:"#777777"};
test("only typed color fields can cross the Studio profile boundary",()=>{
  const config={...materialPlan(input),nozzle_temperature:["350"],start_gcode:"bad"};
  const {fields,mixes}=mixtures(config,3);
  assert.equal(fields.nozzle_temperature,undefined);
  assert.equal(fields.start_gcode,undefined);
  assert.deepEqual(mixes,[{slot:3,tools:[1,2],fractions:[.35,.65]}]);
  for (const bad of ["1,1","1,3","1,4","1,2\nM105","1,", "01,1"])
    assert.throws(()=>mixtures({...config,filament_mixed_components:["","",bad]},3));
  assert.throws(()=>materialPlan({...input,ratios_pct:[35,99]}));
  assert.throws(()=>materialPlan({...input,gradient_pct:[0,90]}));
  assert.throws(()=>mixtures({...config,filament_mixed_sublayer_ratios:["","","0.20,0.79"]},3));
  assert.throws(()=>mixtures(config,2));
});

function wall(z,a,other=42) {
  const stroke=(i,h,object)=>["T"+i,"; OBJECT_ID: "+object,"; FEATURE: Inner wall","; LAYER_HEIGHT: "+h,
    "; FEATURE: Outer wall","G1 X10 Y12 E.11","; FEATURE: Prime tower","G1 X10 Y13 E.5"].join("\n");
  return ["M83","; Z_HEIGHT: "+z,"; LAYER_HEIGHT: 0.2",stroke(0,a,42),stroke(1,.2-a,other),""].join("\n");
}
test("only deposited outer wall moves at matching shares in the same object count",()=>{
  const {mixes}=mixtures(materialPlan(input),3);
  assert.equal(mixedWalls(wall(.4,.07),mixes)[0].nominal_layers,1);
  for(const code of [wall(.4,.10),wall(.4,.07,15),wall(.4,.07).replaceAll("E.11","E-.11"),
    wall(.4,.07).replaceAll("Outer wall","Prime tower"),"T0\nT1\n"])
    assert.throws(()=>mixedWalls(code,mixes),/deposited/);
  const grade=mixtures(materialPlan({...input,gradient_pct:[20,80]}),3).mixes;
  assert.throws(()=>mixedWalls(wall(.4,.16)+wall(.6,.04),grade),/deposited/);
  assert.throws(()=>mixedWalls(wall(.4,.1)+wall(.6,.1),grade),/deposited/);
  const rows=mixedWalls(wall(.4,.04)+wall(.6,.16),grade);
  assert.deepEqual(rows[0].first.fraction,[.2,.8]);
  assert.deepEqual(rows[0].last.fraction,[.8,.2]);
});


test("a file with virtual slots preserves the declared intent and never imports arbitrary process or machine fields",async t=>{
  const root=trackedMkdtempSync(path.join(os.tmpdir(),"implicit-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,"mix.3mf");
  async function write(flags) {
    const zip=new JSZip();
    zip.file("Metadata/project_settings.config",JSON.stringify({filament_is_mixed:flags,nozzle_temperature:["350"],machine_start_gcode:"bad"}));
    zip.file("3D/3dmodel.model","<model/>");
    fs.writeFileSync(file,await zip.generateAsync({type:"nodebuffer"}));
  }
  const req={stl_path:file};
  assert.equal(await includeMixedSlots({stl_path:"something.stl"}).then(v=>v.process_intent),undefined);
  await write(["0","0"]);
  assert.equal(await includeMixedSlots(req),req);
  await write(["0","0","1"]);
  assert.deepEqual(await includeMixedSlots(req),{...req,process_intent:{goals:["optical-mix"]}});
  const explicit=await includeMixedSlots({...req,process_intent:{goals:["smooth-top"],direction_deg:17}});
  assert.deepEqual(explicit.process_intent,{goals:["smooth-top","optical-mix"],direction_deg:17});
  assert.equal(await includeMixedSlots(explicit),explicit);
});
