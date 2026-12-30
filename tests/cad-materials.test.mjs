import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { cadMaterials as run } from "../dist/cad/materials.js";
import { buildAmsSlotRequest, buildAmsSlotPayload } from "../dist/ams-slot.js";
import { extractFilamentSettings } from "../dist/slicer/filament-presets.js";
import { normalizeMaterial, validateTemperature, validateStartupPurgeTemperature } from "../dist/safety/limits.js";

const rows = JSON.parse(await fs.readFile(new URL("../src/cad/materials.json", import.meta.url)));
const basic = { grade:"Bambu ASA", axis:"xy", span_mm:50, thickness_mm:1.6, width_mm:12, force_n:0.1 };
const sample = {grade:"Third party",source:"weight",conditions:"flat X at 23 C and 5 s",mass_g:10,span_mm:50,thickness_mm:1.6,width_mm:12};
const close = (a,b) => assert.ok(Math.abs(a-b) < 1e-9, a+" != "+b);

test("cad_materials is a read-only MCP tool with structured answers, no CAD runtime and no printer", async t=>{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"materials-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const client = new Client({name:"materials-test",version:"1"});
  const tr = new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL("../dist/index.js",import.meta.url))],
    cwd:dir,env:{PATH:process.env.PATH,HOME:dir,MCP_TRANSPORT:"stdio",BAMBU_MODEL:"",TEMP_DIR:dir,CAD_DATA_DIR:path.join(dir,"no-cad")},stderr:"pipe"});
  tr.stderr?.on("data",()=>{});
  t.after(()=>client.close());
  await client.connect(tr);
  const spec=(await client.listTools()).tools.find(t=>t.name==="cad_materials");
  assert.equal(spec.annotations.readOnlyHint,true);
  const call = async args => (await client.callTool({name:spec.name,arguments:args})).structuredContent;
  assert.equal((await call({})).status,"unknown");
  assert.equal((await call({lookup:{grade:"Bambu ASA"}})).reference.z.impact_kj_m2.value,4.9);
  const lab=await call({lab:{action:"catalog"}});
  assert.equal(lab.tests.length,15);
  assert.equal(lab.tests.find(t=>t.id==="section").model,"section.stl");
  assert.equal((await call({lab:{action:"model",test:"bend"}})).model.name,"reference.stl");
  assert.equal((await call({inventory:{sparesOnHand:[{material:"PE-CF"}]}})).candidates.length,1);
  assert.equal((await call({estimate:{grade:"Other brand",family:"PCTG"}})).basis,"family");
});

test("snapshot integrity, exact lookup and distinct grade, direction, conditioning and revision",async()=>{
  const cat=await run({catalog:true});
  assert.equal(rows.length,75);
  assert.equal(new Set(rows.map(r=>r.id)).size,75);
  assert.equal(rows.reduce((n,r)=>n+r.nozzles_mm.length,0),252);
  assert.equal(rows.filter(r=>r.reference).length,45);
  assert.equal(rows.filter(r=>r.alternate_reference).length,4);
  for(const r of cat.grades){
    const grade=await run({lookup:{grade:r.id}});
    assert.equal(grade.grade,r.grade);
    assert.equal((await run({lookup:{grade:r.grade}})).id,r.id);
    assert.ok(normalizeMaterial(r.grade),r.grade);
    if(r.grade.startsWith("Generic "))assert.equal(grade.reference,undefined);
    else {
      assert.match(grade.reference.url,/^https:\/\//);
      assert.match(grade.reference.sha256,/^[\da-f]{64}$/);
      assert.ok(grade.reference.conditioning);
    }
  }
  const by = grade=>rows.find(r=>r.grade===grade);
  assert.equal(by("Bambu PC").reference.hdt_1_8_mpa_c,undefined);
  assert.equal(by("Bambu PLA Sparkle").reference.water_25c_55rh_pct,0.44);
  assert.equal(by("Bambu PETG Translucent").alternate_reference.z.tensile_modulus_mpa,undefined);
  assert.equal(by("Bambu ASA").reference.xy.flexural_modulus_mpa.value,1920);
  assert.equal(by("Bambu ASA").reference.z.flexural_modulus_mpa.value,1650);
  assert.equal(by("Bambu ASA").reference.xy.tensile_modulus_mpa.value,2450);
  assert.equal((await run({lookup:{grade:"Bambu TPU 75A (2.85mm)"}})).diameter_mm,2.85);
  assert.equal((await run({lookup:{grade:"Bambu Support For PA-PET"}})).role,"support");
  assert.equal((await run({lookup:{grade:"New ABS"}})).status,"unknown");
});

test("engineering polymers stay eligible, no prefix collisions or higher-temperature aliases",()=>{
  for(const [material,cap] of [["PCTG",280],["EVA",250],["PE",230],["PE-CF",220],["PHA",240]]){
    const s="Generic "+material;
    assert.equal(normalizeMaterial(s),material);
    assert.equal(validateTemperature("nozzle",cap,"p1s",[s]),cap);
    assert.equal(validateStartupPurgeTemperature(cap,"p1s",[s]),cap);
    assert.throws(()=>validateTemperature("nozzle",cap+1,"p1s",[s]));
    assert.throws(()=>validateStartupPurgeTemperature(cap+1,"p1s",[s]));
  }
  for (const [name, type, limit] of [
    ["PA612-CF15","PA",350],["PA11-CF","PA",350],["PA66","PA",350],["NYLON","PA",350],
    ["PCTG-CF10","PCTG",280],["PCTG+GF","PCTG",280],["PE-GF","PE",230],["HDPE","HDPE",290],
    ["LDPE","PE",230],["PE CF20","PE-CF",220],["HDPE-CF10","HDPE-CF",260],["TPE","TPE",260],["PEBA 90A","PEBA",245],["PVB","PVB",225],
  ]) {
    assert.equal(normalizeMaterial(name),type,name);
    assert.equal(validateTemperature("nozzle",limit,"H2D",[name]),limit);
    assert.throws(()=>validateTemperature("nozzle",limit+1,"H2D",[name]));
  }
  for(const bad of ["PEEK","PEI","PCTG?","EVA+PE","PHA-B","PE-CFnylon"]) assert.equal(normalizeMaterial(bad),undefined);
  assert.throws(()=>validateTemperature("nozzle",230,"p1s",["PCTG","PE-CF"]));
  assert.equal(normalizeMaterial("PETG-CF"),"PETG");
  assert.equal(normalizeMaterial("PET-CF"),"PET");
});

test("high-temperature slot metadata must fit the actual printer, and unset drying does not invalidate the shelf",()=>{
  const args={ams_id:0,tray_id:0,tray_type:"PPS-CF",tray_info_idx:"GFS01",color:"#121212",nozzle_temp_min:310,nozzle_temp_max:340};
  const high=buildAmsSlotRequest(args,undefined,"H2D");
  assert.equal(high.filament.tempMax,340);
  assert.equal(buildAmsSlotPayload(high,"H2D","1").print.nozzle_temp_max,340);
  assert.throws(()=>buildAmsSlotPayload(high,"p1s","1"));
  assert.throws(()=>buildAmsSlotRequest(args,undefined,"p1s"));
  assert.throws(()=>buildAmsSlotRequest({...args,tray_type:"PLA"},undefined,"H2D"));
  assert.throws(()=>buildAmsSlotRequest({...args,nozzle_temp_max:351},undefined,"H2D"));
  const empty=extractFilamentSettings({filament_dev_ams_drying_temperature:["0"],filament_dev_ams_drying_time:["0"]});
  assert.equal(empty.dryingTemp,null);assert.equal(empty.dryingHours,null);
});

test("the decision set is exactly the supplied inventory, even for unknown or conflicting grades",async()=>{
  assert.deepEqual((await run({inventory:{loaded:[],sparesOnHand:[]}})).candidates,[]);
  const saved={material:"PLA",vendor:"Bambu Lab",source:"preset",filamentId:"GFA00",basePreset:"Bambu PLA Basic @BBL H3C"};
  const info=await run({inventory:{loaded:[{material:"PLA",name:"Bambu PLA Basic",slot:254,feed:"external",filamentId:"GFA00"}],
    sparesOnHand:[{...saved,name:"PLA Basic Black"},{...saved,name:"PLA Matte"},{...saved,vendor:"Another",name:"PLA Basic"},
      {material:"PCTG"},{material:"PE-CF"},{material:"New polymer"},{...saved,name:"PLA Basic",material:"PPA-CF"}]}});
  assert.deepEqual(info.candidates.map(c=>c.status),["unverified","reference","conflict","unverified","unverified","unverified","unverified","conflict"]);
  assert.equal(info.candidates[4].estimate.basis,"family");
  assert.equal(info.candidates[3].id,undefined);
  assert.equal(info.candidates[6].estimate.basis,"unspecified");
  assert.equal((await run({inventory:{}})).loaded_reported,false);
  assert.equal((await run({estimate:{grade:"Unlisted",family:"ASA"}})).basis,"family");
  assert.equal((await run({estimate:{grade:"Unlisted",family:"PE-CF"}})).flexural_mpa,undefined);
  for(const grade of ["Generic PE-CF","PE-CF20","HDPE-CF10","HDPE CF 14%"]){
    const trial=await run({estimate:{grade,axis:"z",property:"tensile_modulus_mpa"}});
    assert.equal(trial.range,undefined);
    assert.equal(trial.experimental_comparison.axis,"unreported");
    assert.deepEqual(trial.experimental_comparison.rows[3],[10,9.23,.28,220,5,89,5]);
  }
  assert.ok(!(await run({estimate:{grade:"PET-CF"}})).experimental_comparison);
  assert.equal((await run({estimate:{grade:"Essentium PCTG"}})).basis,"grade");
});

test("beam distinguishes flexural and tensile modulus, alternating skins, sheet differences and large motion",async()=>{
  const single=await run({beam:basic});
  close(single.bending_only_mm,4*0.1*50**3/(1920*12*1.6**3));
  close(single.nominal_skin_stress_mpa,6*0.1*50/(12*1.6**2));
  const two=await run({beam:{...basic,core:{grade:"Bambu ABS",thickness_mm:0.8,axis:"z"}}});
  close(two.core_inertia_fraction,1/8);
  close(two.rigidity_n_mm2,((7*1920+1590)/8)*1.6**3);
  const cf=rows.find(r=>r.grade==="Bambu ASA-CF");
  assert.equal((await run({beam:{...basic,grade:cf.grade}})).status,"estimate");
  assert.equal((await run({beam:{...basic,grade:cf.grade,sheet_sha256:cf.alternate_reference.sha256}})).evidence[0].modulus_mpa,3740);
  for(const grade of ["Bambu TPU 90A","Bambu TPU for AMS","Bambu ASA-Aero","Bambu Support For PLA","Unknown"])
    assert.equal((await run({beam:{...basic,grade}})).status,"unknown");
  assert.equal((await run({beam:{...basic,grade:"Generic PCTG"}})).status,"estimate");
  assert.equal((await run({beam:{...basic,force_n:20}})).status,"unknown");
  const short=await run({beam:{...basic,span_mm:8}});
  assert.equal(short.status,"estimate");
  assert.ok(short.shear_mm[0]>0);
  assert.match(short.limits,/indentation/);
  assert.equal((await run({beam:{...basic,span_mm:6}})).status,"unknown");
  for(const force_n of [0,-1,Infinity,NaN,"3"])await assert.rejects(run({beam:{...basic,force_n}}));
  await assert.rejects(run({catalog:true,beam:basic}));
  await assert.rejects(run({lookup:{grade:"ASA"},unknown:true}));
});

test("fit uses signed full-dimension errors and temperature, and static evidence never substitutes for sliding",async()=>{
  const fit={opening_mm:10.2,insert_mm:10,opening_error_mm:[-0.1,0.1],insert_error_mm:[-0.05,0.05],source:"pins"};
  const r=await run({fit});close(r.clearance_mm[0],.05);close(r.clearance_mm[1],.35);
  const cold=await run({fit:{...fit,thermal:{source:"test",delta_c:-100,opening_ppm_per_c:[100,200],insert_ppm_per_c:[0,0]}}});
  close(cold.clearance_mm[0],10.1*.98-10.05);
  assert.equal(cold.regime,"indeterminate");
  const f={grade:"EVA",source:"fixture",conditions:"dry",counterface:"aluminum",normal_n:[0,0]};
  assert.deepEqual((await run({friction:{...f,static_tilt_deg:[20,30]}})).friction_n,[0,0]);
  const g=await run({friction:{...f,normal_n:[2,2],kinetic_pull_n:[0.2,0.3],test_normal_n:1}});
  assert.deepEqual(g.friction_n,[.4,.6]);
  await assert.rejects(run({friction:{...f,kinetic_pull_n:[.2,.3],test_normal_n:1,demand_n:1}}));
  await assert.rejects(run({friction:{...f,static_tilt_deg:[45,90]}}));
  await assert.rejects(run({fit:{...fit,opening_error_mm:[.1,0]}}));
});

test("matched coupon, reversed pair, creep and relaxation preserve the measurement envelope",async()=>{
  const c=await run({coupon:{...sample,deflection_mm:[.8,1]}});
  close(c.apparent_ei_n_mm2[0],.0980665*50**3/3);
  assert.equal((await run({coupon:{...sample,deflection_mm:[3,4]}})).apparent_ei_n_mm2,undefined);
  const {grade,...data}=sample;
  const t=await run({transfer:{...data,grade_a:"A",grade_b:"B",a_mm:[.4,.4],b_mm:[.8,.8],c_mm:[1,1.1],d_mm:[.4,.49]}});
  close(t.c_b_skins.predicted_mm[0],8/(7/.8+1/.4));
  assert.equal(t.c_b_skins.comparison,"softer");assert.equal(t.d_a_skins.comparison,"overlap");
  const curve={grade,source:"rig",conditions:"2 mm travel",kind:"relaxation",points:[{x:0,y:8},{x:10,y:6}],at:5};
  assert.equal((await run({curve})).y,7);assert.equal((await run({curve:{...curve,at:0}})).status,"observed");
  assert.equal((await run({curve:{...curve,at:12}})).status,"unknown");
  await assert.rejects(run({curve:{...curve,points:curve.points.reverse()}}));
});

test("optional manual lab covers every specimen, and paired projects are always unsliced",async()=>{
  const readings={gauge:"12 32 52 6 16 26\n12 32 52 6 16 26",dimensions:"70 12 1.6 6\n70,12,1.6,6",bend:"20 .4\n20 .5",force:"1 0.2\n1 0.3",shore_a:"89\n90\n91\n90\n90",
    section:"96 1 0.24\n96 1 0.25",tension:"10 24 12 2\n10 24 12 2",shore_d:"68\n69\n68\n67\n68",density:"10.24 40 40 6.4\n10.24 40 40 6.4",tilt:"45\n45\n45",slide:"10 5\n10 5\n10 5",
    creep:"0 0 0.5\n1 0.1 0.5\n10 .5 0.5",relaxation:"0 10 3\n1 8 3\n10 5 3",engineering:"5 1 1 1 1\n5 1 1 1 1",flex:"5 1 1 1 1\n5 1 1 1 1"};
  const set=await run({lab:{action:"catalog"}});
  for(const {id:test,paired} of set.tests){
    const args={action:"model",test,...(paired?{materials:["PETG","PETG-CF"]}:{})};
    const {model,process:specimenProcess}=await run({lab:args});
    assert.equal(specimenProcess.sparseInfillDensity,["density","section"].includes(test)?undefined:"100%");
    assert.equal(specimenProcess.layerHeightMm,model.name.endsWith(".3mf") ? .2 : undefined);
    const b=Buffer.from(model.base64,"base64");
    assert.equal(createHash("sha256").update(b).digest("hex"),model.sha256);
    if(paired){
      const z=await JSZip.loadAsync(b);
      assert.ok(!Object.keys(z.files).some(n=>/gcode/i.test(n)));
      assert.deepEqual(JSON.parse(await z.file("Metadata/project_settings.config").async("string")).filament_type,args.materials);
    } else assert.equal(b.length,84+b.readUInt32LE(80)*50);
    const {observation}=await run({lab:{action:"observe",test,readings:readings[test]}});
    assert.equal(observation.test,test);
    if(paired) close(observation.metrics[0].mean,0);
    if(test==="density"||test==="tilt"||test==="tension") close(observation.metrics[0].mean,1);
    if(test==="shore_a") close(observation.metrics[0].mean,90);
  }
  for(const [test,raw] of [["shore_a","999\n9\n9\n9\n9"],["slide","0 4\n0 4\n0 4"],["bend","4 2\n5 2"],["creep","2 1\n1 1\n0 1"],["tilt","0\n1"]])
    await assert.rejects(run({lab:{action:"observe",test,readings:raw}}));
  await assert.rejects(run({lab:{action:"model",test:"../../private"}}));
});

test("mass basis resolves exact names and refuses guesses for unknown, support or expanded stock",()=>{
  const script = [
    "import sys,types,json", "sys.modules['numpy']=types.ModuleType('numpy')", "sys.path.insert(0,sys.argv[1])",
    "import purpose as p",
    "assert p._material_density('Bambu ASA')==1.05 and p._material_density('GFB01')==1.05",
    "assert p._material_density('Unknown grade') is None and p._material_density('TPU 92A') is None",
    "assert p._material_density('Bambu ASA-Aero') is None and p._material_density('Bambu Support for ABS') is None",
    "assert not p._material_matches('pla', {'bambu-support-for-pla'})",
    "assert p._material_matches('asa', {'bambu-asa'}) and not p._material_matches('bambu-asa',{'asa'})",
    "d=p._measurements({'material_densities':[{'name':'Custom','g_cm3':0.512,'source':'scale'}]})",
    "assert p._mass_basis('custom',d)['g_cm3']==.512 and p._mass_basis('other',d)['basis']=='unknown'",
    "for k,r in p.GRADES.items():",
    " assert p._material_density(r['grade'])==p._material_density(r['id'])",
    " assert r['role'] not in ('foam','support') or r['polymer']=='HIPS' or p._material_density(r['grade']) is None",
    "assert p._material_density('PLA Metal')==1.25 and p._material_density('Polymaker PC-Max')==1.2",
    "assert p._material_density('Generic HIPS')==1.06 and p._material_density('PETG HF')==1.28",
    "assert p._identity('GFA11')==p._identity('PLA Aero') and p._identity('TPU 68D')==p._identity('TPU for AMS')",
    "assert p._mass_basis('Bambu PVA',{})['feedstock_g_cm3']==1.27",
    "assert p._mass_basis('PA12',{})['g_cm3']==1.01",
    "assert p._mass_basis('PLA Lite',{})['basis']=='family_estimate' and 'sheet_sha256' not in p._mass_basis('PLA Lite',{})",
    "assert p._mass_basis('Bambu PLA Lite',{})['basis']=='sheet_solid'",
    "assert p._mass_basis('Generic BVOH',{})['feedstock_g_cm3']==1.13",
    "assert p._material_matches('tpu',{'bambu-tpu-for-ams'}) and p._material_matches('pa6-gf',{'bambu-pa6-gf'})",
  ].join("\n");
  const r=spawnSync("python3",["-I","-B","-c",script,fileURLToPath(new URL("../src/cad",import.meta.url))],{encoding:"utf-8"});
  assert.equal(r.status,0,r.stderr);
});

test("product labels require the same maker, family and grade, even with a working profile",async()=>{
  const {candidates}=await run({inventory:{loaded:[{material:"TPU",nameSource:"rfid",filamentId:"GFU02"}],sparesOnHand:[
    {name:"Prusament ASA",vendor:"Other",material:"ASA"},
    {name:"FilaFlex 82A",vendor:"Fenner Drives",material:"TPU"},
    {name:"Essentium PCTG",material:"PCTG",filamentId:"GFA00"},
    {name:"Prusament ASA",vendor:"Prusa Research",material:"ASA"},
    {name:"FilaFlex 82A",vendor:"Recreus",material:"TPU"}]}});
  assert.equal(candidates[0].grade,"Bambu TPU for AMS");
  assert.deepEqual(candidates.slice(1).map(c=>c.status),["conflict","conflict","conflict","reference","reference"]);
  for(const row of candidates.slice(1,4))assert.notEqual(row.estimate.basis,"grade");
  assert.equal((await run({estimate:{grade:"Fenner Drives FilaFlex 82A"}})).basis,"unspecified");
  assert.equal((await run({estimate:{grade:"Bambu TPU for AMS",family:"TPU"}})).polymer,"TPU-AMS");
});

test("split vendor and product in real library fields retain the exact grade, separate recipe from identity and do not promote unknown variants",async()=>{
  const sparesOnHand=[
    {vendor:"Bambu Lab",name:"ASA",material:"ASA",source:"manual"},
    {vendor:"Bambu",name:"TPU 90A",material:"TPU",source:"manual"},
    {name:"Bambu Lab ASA",material:"ASA"},
    {name:"ASA",vendor:"Different",material:"ASA"},
    {name:"ASA",vendor:"Bambu",material:"ABS"},
    {name:"ASA experimental",vendor:"Bambu Lab",material:"ASA"},
    {name:"ASA-CF",vendor:"Bambu Lab",material:"ASA-CF"},
    {name:"Pro PCTG",vendor:"3D-Fuel",material:"PCTG"},
    {name:"TPU 90A",vendor:"Bambu Lab",material:"TPU",filamentId:"GFU02"},
    {name:"ASA",vendor:"Bambu Lab",material:"ASA",basePreset:"Generic ASA @BBL H3C"},
    {name:"Branded ASA",vendor:"Other",material:"ASA",basePreset:"Bambu ASA @BBL H3C"},
  ];
  const {candidates:c}=await run({inventory:{sparesOnHand}});
  assert.deepEqual(c.map(i=>i.status),["reference","reference","reference","unverified","conflict","unverified",
    "reference","reference","conflict","reference","unverified"]);
  assert.equal(c[0].estimate.basis,"grade");assert.deepEqual(c[0].estimate.flexural_mpa,[1790,2050]);
  assert.equal(c[1].grade,"Bambu TPU 90A");
  assert.match(c[1].estimate.summary,/tensile|strip/i);
  assert.equal(c[6].grade,"Bambu ASA-CF");
  assert.equal(c[7].grade,"3D-Fuel Pro PCTG");
  assert.equal(c[7].estimate.basis,"family");
  assert.equal(c[9].grade,"Bambu ASA");
  const info=await run({estimate:{grade:"3D-Fuel Pro PCTG"}});
  assert.ok(info.witnesses.every(v=>v.grade!=="3D-Fuel Pro PCTG"));
  assert.equal(info.extra_data[0].undirected.iso.flexural_modulus_mpa,1600);
  assert.equal(info.extra_data[0].undirected.astm.flexural_modulus_kgf_cm2,18300);
  for(const i of [3,4,5,8,10])assert.notEqual(c[i].estimate.basis,"grade");
});
