import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cadMaterials as run } from "../dist/cad/materials.js";
import { declarations } from "../dist/safety/material-declarations.js";
import { normalizeMaterial } from "../dist/safety/limits.js";
import { spoolTag } from "../dist/counterpart/tray-presence.js";

test("ordered model/support, joint tension, cylinder shear and opening energy stay separate",async()=>{
  const get=(base,next,mode)=>run({interface:{base,next,...(mode?{mode}:{})}});
  const {groups}=await get("Bambu ASA","Bambu PETG HF");
  assert.deepEqual(groups.map(g=>g.mode),["support","tension"]);
  assert.deepEqual(groups[0].measurements.map(r=>[r.order,r.mean,r.sd,r.n]),[["as requested",9.15,4.78,3],["reversed",18.99,.82,3]]);
  assert.deepEqual(groups[1].measurements.map(r=>r.mean),[8.9,27.1,23.6]);
  assert.equal((await get("ASA","PETG","shear")).status,"no_matching_test");
  const results=await get("Bambu PETG Translucent","Bambu TPU for AMS","opening");
  assert.equal(results.groups[0].measurements.length,5);
  assert.equal(results.groups[0].measurements[3].mean,375.5);
  assert.equal(results.groups[0].units,"N/m");
  const flex=await get("TPU 90A","PETG","opening");
  assert.equal(flex.groups[0].measurements[0].scope,"related grade only");
  const order=await get("TPU 95A","PA-CF","opening");
  assert.equal(order.groups[0].measurements[0].mean,18.08);
  assert.equal(order.groups[0].units,"kJ/m²");
  assert.equal(order.groups[0].measurements.length,8);
  const soft=await get("PLA","TPU 98A","shear");
  assert.equal(soft.groups[0].measurements[0].mean,.37);
  assert.equal((await get("ABS","PAHT-CF","support")).groups[0].measurements[0].mean,.94);
  assert.equal((await get("PCTG","PETG")).groups.length,0);
  await assert.rejects(get("PLA","ABS","elastic"));
});
test("manufacturer comparators preserve treatment, properties and directions",async()=>{
  const get=(grade,extra)=>run({estimate:{grade,...extra}});
  assert.equal((await get("BASF Ultrafuse HiPS")).representative,1635);
  assert.equal((await get("BASF Ultrafuse PET",{property:"tensile_strength_mpa"})).representative,33.4);
  const pp=await get("Essentium PP-CF");
  assert.deepEqual(pp.range,[4390,5870]);
  assert.deepEqual(pp.extra_data[0].other_flexure,{axis:"45/45",range_mpa:[1890,2050]});
  assert.deepEqual((await get("Essentium PP-CF",{axis:"z"})).range,[1020,1100]);
  const blend=await get("Stratasys PC-ABS");
  assert.equal(blend.range,undefined);
  assert.equal(blend.extra_data[0].other_flexure.axis,"XZ");
  assert.equal((await get("Polymaker HT-PLA Pro")).representative,2210);
  assert.equal((await get("Polymaker HT-PLA Pro",{treatment:"annealed"})).representative,2420);
});
const environment={nozzleMm:"0.4",layerMm:"0.2",axis:"X",ambientC:"23",process:"Standard, dry",walls:"2",infillPct:"100"};
const setup={...environment,thicknessMm:"2.4",widthMm:"12"};
const trace="0 1 0.5\n60 1.2 0.5\n3600 1.9 0.5";
test("each protocol provides a machine-readable scope, with geometry and controlled inputs",async()=>{
  const {tests}=await run({lab:{action:"catalog"}});
  for(const item of tests){
    assert.ok(item.setupFields.every(f=>f.id&&f.label));
    assert.ok(item.setupFields.some(f=>f.id==="nozzleMm"));
  }
  const observe=async(test,readings,setup)=> (await run({lab:{action:"observe",test,readings,setup}})).observation;
  const creep=await observe("creep",trace,setup);
  assert.equal(creep.reusable,true);
  assert.deepEqual(creep.trace,[[0,1],[60,1.2],[3600,1.9]]);
  assert.equal(creep.referenceInput,.5);
  assert.match(creep.geometry,/2\.4.*50 mm span/);
  assert.equal((await observe("creep",trace,environment)).reusable,false);
  assert.notEqual(creep.regime,(await observe("creep",trace.replaceAll("0.5","0.8"),setup)).regime);
  await assert.rejects(observe("creep","0 1 1\n5 2 2\n6 3 1",setup),/same positive/);
  await assert.rejects(observe("relaxation","0 9\n5 8\n60 7",setup));
  await assert.rejects(observe("creep",trace,{...setup,walls:"0.4"}),/Perimeters/);
  await assert.rejects(observe("creep",trace,{...setup,foo:"42"}),/setup/);
  const force=await observe("force","5 1.2\n5 1.3",{...setup,speedMmS:"0.5",dwellS:"5"});
  assert.equal(force.reusable,true);
  assert.match(force.geometry,/50 mm span/);
  assert.equal((await observe("shore_d","45\n46\n44\n45\n46",{...environment,thicknessMm:"5.8",dwellS:"1"})).reusable,false);
  assert.equal((await observe("density","3 40 40 6.4\n3 40 40 6.4",{...environment,infillPct:"20"})).reusable,true);
});

test("saved observations require the actual protocol and a compatible nozzle before values or traces are disclosed",async t=>{
  const root=mkdtempSync(join(tmpdir(),"conditioned-")),file=join(root,"pass-stock.json");
  const old=process.env.COUNTERPART_PASS_STOCK, pass=process.env.COUNTERPART_DESIGN_PASS;
  t.after(()=>{
    if(old)process.env.COUNTERPART_PASS_STOCK=old;else delete process.env.COUNTERPART_PASS_STOCK;
    if(pass)process.env.COUNTERPART_DESIGN_PASS=pass;else delete process.env.COUNTERPART_DESIGN_PASS;
    rmSync(root,{force:true,recursive:true});
  });
  process.env.COUNTERPART_PASS_STOCK=file;
  process.env.COUNTERPART_DESIGN_PASS="question";
  const {observation}=await run({lab:{action:"observe",test:"creep",readings:trace,setup}});
  const save=(diameterMm)=>writeFileSync(file,JSON.stringify({version:1,printer:{tools:[{slot:5,diameterMm},{slot:6,diameterMm:.4}],
    loaded:[{slot:5,name:"Bambu ASA",material:"ASA",observations:[{...observation,recordId:"actual",conditions:"shop"}]}]}}));
  save(.4);
  const search=async extra=>(await run({stock:{location:"loaded",detail:true,...extra}})).candidates[0];
  const list=await search({});
  assert.equal(list.observations.length,0);
  assert.equal(list.setups[0].test,"creep");
  assert.doesNotMatch(JSON.stringify(list),/1\.9 mm|referenceInput/);
  const filter={test:"creep",setup,conditions:"shop"};
  assert.deepEqual((await search(filter)).observations[0].trace[1],[60,1.2]);
  assert.equal(await search({...filter,conditions:"outside"}),undefined);
  assert.equal(await search({...filter,setup:{...setup,ambientC:"24"}}),undefined);
  assert.equal((await search({setup})).observations.length,0);
  save(.6);
  assert.equal((await search(filter)).excluded.reason,"Different nozzle");
  const saveMachine=(printer,availableTools=[])=>writeFileSync(file,JSON.stringify({version:1,availableTools,
    printer:{configuredNozzleMm:.4,...printer,loaded:[{slot:5,material:"ASA",observations:[{...observation,
    source:"bench",recordId:"actual",conditions:"shop"}]}]}}));
  for(const [p,library] of [
      [{nozzleReport:{diameterMm:.6}},[{diameterMm:.4,availability:"installed"}]],
      [{},[{diameterMm:.6,availability:"installed"},{diameterMm:.4,availability:"spare"}]],
      [{profileTools:{nozzleDiametersMm:[.6]}}]]){
    saveMachine(p,library);
    const selected=await search(filter);
    assert.deepEqual(selected.observations,[]);
    assert.equal(selected.excluded.reason,"Different nozzle");
    assert.doesNotMatch(JSON.stringify(selected),/referenceInput|actual|1\\.9 mm/);
  }
  saveMachine({configuredNozzleMm:.6,profileTools:{nozzleDiametersMm:[.4,.6]}});
  assert.equal((await search({...filter,hold_s:60})).observations[0].hold.samples[0].response,1.2);
  observation.trace=[[10,1],[60,1.2],[80,1.18],[3600,2]];
  saveMachine({nozzleReport:{diameterMm:.4}});
  const at=async hold_s=>(await search({...filter,hold_s})).observations[0].hold;
  assert.equal((await at(60)).samples[0].response,1.2);
  assert.equal((await at(5)).status,"unavailable");
  assert.equal((await at(4000)).status,"unavailable");
  assert.equal((await at(Math.sqrt(60*80))).samples[0].response,1.19);
  const choice=await run({decision:{question:"Change?",options:["Keep","Change"],consequence:"Stiffness"}});
  assert.equal(choice.status,"follow_up");
  assert.equal(choice.next.includes("needs_closeup"),false);
});

test("logical spool identity survives different chips and ignores pending reports",()=>{
  const id="A".repeat(32);
  for (const tag_uid of ["11111111","1234abcd"])assert.equal(spoolTag({tray_uuid:id,tag_uid}),"spool-"+id.toLowerCase());
  assert.equal(spoolTag({tray_uuid:"0".repeat(32),tag_uid:"0A3FE323"}),"chip-0a3fe323");
  for(const tag_uid of ["PREPARING","00","00000000","FFFFFFFF",null,"1",false])assert.equal(spoolTag({tag_uid}),undefined);
});
test("shop declarations apply only to additional exact grades and cannot weaken machine or known material limits", async t=>{
  const example={material:"Grade X-42",source:"Workshop qualification 642",max_nozzle_c:318};
  const raw=JSON.stringify([example]);
  const lookup=declarations(raw,normalizeMaterial);
  assert.equal(lookup("grade x-42").max_nozzle_c,318);
  assert.equal(lookup("Grade X-42W"),undefined);
  for(const invalid of [{material:"PLA+"},{material:"PETG"},{material:"Bambu Lab PCTG"},{material:"unknown"},
    {material:"*"}, {source:" "},{max_nozzle_c:0},{max_nozzle_c:"300"},{nested:{}},{material:"grade x-42"}])
    assert.throws(()=>declarations(JSON.stringify([example,{...example,...invalid}]),normalizeMaterial));
  const before=process.env.COUNTERPART_MATERIAL_LIMITS;
  t.after(()=>{if(before)process.env.COUNTERPART_MATERIAL_LIMITS=before;else delete process.env.COUNTERPART_MATERIAL_LIMITS;});
  process.env.COUNTERPART_MATERIAL_LIMITS=raw;
  const limits=await import("../dist/safety/limits.js?shopExample");
  process.env.COUNTERPART_MATERIAL_LIMITS="[]";
  assert.equal(limits.validateTemperature("nozzle",280,"x1c",[example.material]),280);
  assert.throws(()=>limits.validateTemperature("nozzle",310,"x1c",[example.material]),/300/);
  assert.throws(()=>limits.validateTemperature("nozzle",320,"x1e",[example.material]),/318/);
  assert.throws(()=>limits.validateTemperature("nozzle",280,"x1c",[example.material+"W"]));
  assert.throws(()=>limits.validateTemperature("nozzle",280,"x1c",[example.material,"PLA"]));
  assert.equal(limits.validateTemperature("nozzle",0,"unknown"),0);
});


test("thermal drift uses the printed orientation and temperature span, independent of recipe shrinkage",async()=>{
  const part={grade:"Generic PA-CF",length_mm:100,direction:"along"};
  const insert={...part,direction:"across",length_mm:99.95};
  const base={part,insert,from_c:25,to_c:40};
  const {clearance,part:a,insert:b}=await run({expansion:base});
  assert.deepEqual(a.ppm_k,[13,15]);assert.deepEqual(b.ppm_k,[83,89]);
  assert.equal(clearance.before.regime,"gap");assert.equal(clearance.after.regime,"interference");
  assert.ok(Math.abs(clearance.after.clearance_mm[0]-(100*(1+13e-6*15)-99.95*(1+89e-6*15)))<1e-10);
  const cold=await run({expansion:{...base,from_c:40,to_c:25}});
  assert.ok(cold.part.change_mm[1]<0);
  for(const bad of [{to_c:41},{part:{...part,direction:"z"}},{from_c:15}]){
    const value=await run({expansion:{...base,...bad}});
    assert.equal(value.status,"unknown");assert.equal(value.clearance,undefined);
  }
  await assert.rejects(run({expansion:{...base,shared_coefficient:true}}),/Sharing/);
  const matched=await run({expansion:{...base,insert:{...insert,direction:"along"},shared_coefficient:true}});
  assert.ok(matched.clearance.after.clearance_mm[0]>.05);
  assert.equal((await run({expansion:{...base,part:{...part,grade:"Bambu ASA",direction:"xy"}}})).part.basis,"family");
  assert.deepEqual((await run({expansion:{...base,part:{...part,grade:"Stratasys ASA",direction:"z"}}})).part.ppm_k,[63.55,63.55]);
  await assert.rejects(run({expansion:{...base,part:{...part,error_mm:[-.1,.1]}}}),/source/);
});

test("directional ASTM HDT and XY EVA tension retain the measured quantity and catalog identity",async()=>{
  const estimate=(grade,axis,property)=>run({estimate:{grade,axis,property}});
  const xy=await estimate("Stratasys ASA","xy","hdt_0_45_mpa_c");
  assert.equal(xy.representative,103);
  assert.match(xy.summary,/ASTM D648/);
  assert.equal((await estimate("Stratasys ASA","z","hdt_0_45_mpa_c")).representative,102);
  assert.deepEqual((await estimate("Braskem FL600EVA-BIO","xy","tensile_modulus_mpa")).range,[78,78]);
  assert.equal((await estimate("Braskem FL600EVA-BIO","xy","tensile_strength_mpa")).representative,undefined);
  assert.equal((await estimate("Braskem FL600EVA-BIO","z","tensile_modulus_mpa")).representative,undefined);
  assert.equal((await estimate("Generic EVA","xy","tensile_modulus_mpa")).representative,undefined);
});

test("glass-filled PP and PPA retain build direction and cannot cross into PE or carbon grades",async()=>{
  const lookup=(grade,axis="xy",property="flexural_modulus_mpa",extras={})=>run({estimate:{grade,axis,property,...extras}});
  for(const [grade,axis,property,value] of [
    ["Ultrafuse PP GF30","xy",undefined,[3507,3507]],
    ["BASF Ultrafuse PP-GF30","edge",undefined,[4026,4026]],
    ["Forward AM Ultrafuse PP GF 30","z",undefined,[1671,1671]],
    ["Flashforge PPA-GF","xy",undefined,[4710,5010]],
    ["Flashforge PPA-GF","z",undefined,[2600,2700]],
    ["Flashforge PPA-GF","z","flexural_strength_mpa",[68.5,71]],
    ["Ultrafuse PP GF30","edge","flexural_strength_mpa",[95.3,95.3]],
    ["Ultrafuse PP GF30","z","tensile_strength_mpa",[15.9,15.9]],
    ["Ultrafuse PP GF30","edge","impact_kj_m2",[25.8,25.8]],
  ]){
    const x=await lookup(grade,axis,property);
    assert.equal(x.basis,"grade",grade);
    assert.deepEqual(x.range,value,grade);
    assert.match(x.witnesses[0].sha256,/^(bd7cbd47|863e1063)/);
  }
  for(const [grade,axis,value]of [["PP-GF","z",1671],["PP-GF","edge",4026],["PPA-GF","z",2650]]){
    const x=await lookup("Generic "+grade,axis);
    assert.equal(x.basis,"family");
    assert.equal(x.representative,value);
    assert.equal((await lookup("Generic "+grade)).coverage,"multiple_formulations");
  }
  assert.equal((await lookup("Flashforge PPA-GF","z",undefined,{exposure:"wet"})).representative,undefined);
  for(const g of ["Generic PE-CF","HDPE-CF"]){
    const x=await lookup(g);
    assert.equal(x.representative,undefined);
    assert.deepEqual(x.experimental_comparison.dynamic.storage_mpa,[149.36,157.1,183.03,207.85,313.36]);
  }
});
