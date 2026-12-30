import test from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {readFile,writeFile,rm} from "node:fs/promises";
import {trackedMkdtemp} from "./support/temp.mjs";
import {viewingParts} from "./support/viewing-parts.mjs";
import {writeCadProject3mf} from "../dist/counterpart/make-3mf.js";
import {runProcessSlice} from "../dist/slicer/process-slice.js";
import {globalControls,readSlotProfiles,throughProfile,transparentProfileSlots,transparentSlots,opticalBase,opticalParts} from "../dist/slicer/clarity.js";
import {intent,processSpeedCaps} from "../dist/slicer/process-plan.js";
import {checkProcess} from "../dist/slicer/verify-process.js";
import {sliceCacheKey} from "../dist/slicer/slice-cache.js";
import {passGuidance} from "../dist/cad/design-pass.js";
import {checkedInsertProject,writeInserts} from "../dist/slicer/insert-project.js";

const optics={process_intent:JSON.stringify({goals:["clear-through"]})};
const settings="Metadata/model_settings.config";
const project="Metadata/project_settings.config";
async function temp(t){
  const dir=await trackedMkdtemp(join(tmpdir(),"light-path-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}
test("custom and adjacent stock preserve their profile, exact PETG changes only selected fields",()=>{
  const stock={filament_settings_id:["Bambu PETG Translucent @BBL H3C"],name:"Bambu PETG Translucent @BBL H3C",filament_id:"GFG01",
    filament_type:["PETG"],filament_diameter:["1.75"],nozzle_temperature_range_high:["270"],nozzle_temperature_range_low:["230"],
    nozzle_temperature:["245","245"],nozzle_temperature_initial_layer:["250","250"],fan_min_speed:["10"],fan_max_speed:["30"],
    additional_cooling_fan_speed:["10"],filament_flow_ratio:["0.95","0.95"],filament_max_volumetric_speed:["6","6"],
    filament_bridge_speed:["25","25"],overhang_fan_speed:["90"],filament_enable_overhang_speed:["1","1"],
    override_process_overhang_speed:["0","0"],filament_overhang_2_4_speed:["50","50"],filament_overhang_3_4_speed:["30","30"]};
  const before=structuredClone(stock),x=throughProfile(stock);
  assert.deepEqual(stock,before);
  assert.deepEqual(x.nozzle_temperature,["260","260"]);
  assert.deepEqual(x.filament_flow_ratio,["1","1"]);
  assert.deepEqual(x.override_process_overhang_speed,["1","1"]);
  assert.deepEqual(x.filament_overhang_3_4_speed,["20","20"]);
  for(const field of ["overhang_fan_speed","filament_bridge_speed","nozzle_temperature_initial_layer","filament_max_volumetric_speed"])
    assert.deepEqual(x[field],stock[field]);
  for(const row of [{filament_id:"OTHER"},{name:stock.name+" 0.6 nozzle"},{filament_type:["TPU"]},{name:"Shop preset"},
    {filament_flow_ratio:["0.97","0.95"]},{nozzle_temperature_range_high:["255"]},{nozzle_temperature:["250","245"]},{fan_min_speed:["3"]}])
    assert.equal(throughProfile({...stock,...row}),undefined);
  const first={initial_layer_speed:["12","0","35"],initial_layer_infill_speed:"60",sparse_infill_pattern:"grid"};
  assert.equal(opticalBase(first),first);
  assert.deepEqual(opticalBase(first,[2]),{...first,initial_layer_speed:["12","0","20"],initial_layer_infill_speed:"20",sparse_infill_pattern:"zig-zag"});
  assert.deepEqual(transparentSlots({filament_type:["PLA","PC","TPU"],filament_settings_id:["A","Clear PC","B"]}),[2]);
  assert.deepEqual(transparentSlots({filament_colour:["#FFFFFF","#AAEEFF"]}),[]);
});
test("only named optical volumes change, including inherited slot and nested tool metadata",()=>{
  const region='<part id="90"><metadata key="name" value="untouched 🧩"/><metadata key="extruder" value="1"/></part>';
  const xml='<config><object id="1"><metadata key="extruder" value="2"/><part id="13"><metadata key="outer_wall_speed" value="11"/></part>'+region+'</object></config>';
  const x=opticalParts(xml,[2]);
  assert.equal(x.parts,1);
  assert.ok(x.xml.includes(region));
  assert.match(x.xml,/outer_wall_speed" value="11"/);
  assert.equal(opticalParts(x.xml,[2],true).xml,x.xml);
  assert.throws(()=>opticalParts(x.xml.replace('100%','17%'),[2],true),/sparse_infill_density/);
  assert.throws(()=>opticalParts(xml,[5]),/Cannot map/);
  assert.throws(()=>opticalParts('<!DOCTYPE config><config/>',[1]),/declaration/);
});
for(const swapped of [false,true]){
  test("whole pipeline selects viewing areas with transparent slot "+(swapped?2:1)+" and verifies actual emitted roads",async t=>{
    const dir=await temp(t),file=join(dir,"assembly.3mf"),result=join(dir,"result.3mf");
    const {manifest,buffers}=viewingParts(swapped);
    await writeCadProject3mf(manifest,dir,{},file,buffers);
    const original=await readFile(file);
    const emit=async(staged,keys,slots)=>{
      assert.deepEqual(slots,[swapped?2:1]);
      assert.deepEqual(keys,{});
      const zip=await JSZip.loadAsync(await readFile(staged));
      const xml=await zip.file(settings).async("string");
      assert.equal(xml.match(/key="sparse_infill_density" value="100%"/g)?.length,swapped?1:2);
      const code='M83\n; CHANGE_LAYER\nT'+Number(swapped)+'\n; FEATURE: Outer wall\nG1 X0 Y0 F1200\nG1 X11 E1\n; CHANGE_LAYER\n; FEATURE: Internal solid infill\nG1 X25 E1\nT'+Number(!swapped)+'\n; FEATURE: Internal solid infill\nG1 Y161 E1 F5000\n';
      zip.file("Metadata/plate_1.gcode",code);
      await writeFile(result,await zip.generateAsync({type:"nodebuffer"}));
      return {path:result};
    };
    const s=await runProcessSlice(file,"bambustudio",1,optics,emit);
    const v=s.process_plan.verification;
    assert.match(s.process_plan.note, /100% aligned infill/);
    assert.ok(s.process_plan.note.includes(swapped ? "1 clear region" : "2 clear regions"));
    assert.ok(s.process_plan.note.includes("model slot "+(swapped?2:1)));
    assert.equal(v.clarity.wall_path_mm,11);
    assert.equal(v.clarity.skin_core_path_mm,14);
    assert.equal(v.clarity.above_20_mm_s_path_mm,0);
    assert.equal(v.directions["Internal solid infill"].stroke_deg,0);
    assert.equal(v.limits.length,0);
    assert.deepEqual(await readFile(file),original);
    await assert.rejects(runProcessSlice(file,"bambustudio",1,optics,async()=>({path:file})),/differs|not retain/);
    await assert.rejects(runProcessSlice(file,"bambustudio",1,{...optics,sparse_infill_density:"15%"},emit),/100%/);
    const saved=await JSZip.loadAsync(original);
    saved.file(project,JSON.stringify({filament_type:["PETG","TPU"]}));
    await writeFile(file,await saved.generateAsync({type:"nodebuffer"}));
    await assert.rejects(runProcessSlice(file,"bambustudio",1,optics,emit),/named transparent/);
  });
}
test("local process staging validates the original insert geometry before renewing its receipt",async t=>{
  const dir=await temp(t),file=join(dir,"assembly.3mf");
  const {manifest,buffers}=viewingParts(false);
  await writeCadProject3mf(manifest,dir,{},file,buffers);
  const zip=await JSZip.loadAsync(await readFile(file));
  const members=["A","B"].map((label,i)=>({label,mate:i?"A":"B",joint:"A-B",host:i?"Sleeve":"Tile",other:i?"Tile":"Sleeve",
    method:"bond",access:"seam",position_mm:[0,0,1],facing:i?"S":"N",diameter_mm:3,thickness_mm:1}));
  await writeInserts(zip,[],members);
  await writeFile(file,await zip.generateAsync({type:"nodebuffer"}));
  const {withProjectControls}=await import("../dist/slicer/process-project.js");
  await withProjectControls(file,optics,"studio",async staged=>{
    const copy=await JSZip.loadAsync(await readFile(staged));
    assert.notEqual(staged,file);
    assert.deepEqual((await checkedInsertProject(copy)).assembly,members);
  });
  zip.file(settings,(await zip.file(settings).async("string")).replace('key="extruder" value="1"','key="extruder" value="2"'));
  await writeFile(file,await zip.generateAsync({type:"nodebuffer"}));
  await assert.rejects(withProjectControls(file,optics,"studio",async()=>assert.fail("unexpected slice")),/positions changed/);
});

test("mixed generic-polymer 3MF resolves via explicit per-slot load_filaments or process_intent.clear_slots, never colour/filename/order",async t=>{
  const dir=await temp(t);
  const genericProfile=join(dir,"clear_translucent_decoy.json");
  const tpuProfile=join(dir,"tpu_90a.json");
  const namedClearProfile=join(dir,"slot_profile_a.json");
  await writeFile(genericProfile,JSON.stringify({name:"Generic PETG",filament_type:["PETG"],filament_colour:["#77EDD780"]}));
  await writeFile(tpuProfile,JSON.stringify({name:"Bambu TPU 90A @BBL H3C",filament_type:["TPU"]}));
  await writeFile(namedClearProfile,JSON.stringify({name:"Bambu PETG Translucent @BBL H3C",filament_settings_id:["Bambu PETG Translucent @BBL H3C"],filament_type:["PETG"]}));

  // Incidental filename, RGBA alpha and lone "PETG" never qualify as transparent evidence.
  assert.deepEqual(transparentProfileSlots([
    {name:"Generic PETG",filament_type:["PETG"],filament_colour:["#77EDD780"]},
    {name:"Generic TPU",filament_type:["TPU"]},
  ]),[]);
  assert.deepEqual(transparentProfileSlots([
    {name:"Bambu TPU 90A @BBL H3C",filament_type:["TPU"]},
    {inherits:"Bambu PETG Translucent @BBL H3C",filament_type:["PETG"]},
  ]),[2]);

  for(const clearSlot of [1,2]){
    const swapped=clearSlot===2;
    const file=join(dir,`generic-slot-${clearSlot}.3mf`),result=join(dir,`result-${clearSlot}.3mf`);
    const {manifest,buffers}=viewingParts(swapped);
    await writeCadProject3mf(manifest,dir,{},file,buffers);
    // Replace project_settings.config with generic polymers + translucent alpha colour only.
    const zip=await JSZip.loadAsync(await readFile(file));
    zip.file(project,JSON.stringify({
      filament_type:swapped?["TPU","PETG"]:["PETG","TPU"],
      filament_colour:swapped?["#111111FF","#77EDD780"]:["#77EDD780","#111111FF"],
    }));
    await writeFile(file,await zip.generateAsync({type:"nodebuffer"}));

    const emit=async(staged,keys,slots)=>{
      assert.deepEqual(slots,[clearSlot]);
      const outZip=await JSZip.loadAsync(await readFile(staged));
      const xml=await outZip.file(settings).async("string");
      assert.equal(xml.match(/key="sparse_infill_density" value="100%"/g)?.length,swapped?1:2);
      const code='M83\n; CHANGE_LAYER\nT'+(clearSlot-1)+'\n; FEATURE: Outer wall\nG1 X0 Y0 F1200\nG1 X12 E1\n; CHANGE_LAYER\n; FEATURE: Internal solid infill\nG1 X26 E1\nT'+(clearSlot===1?1:0)+'\n; FEATURE: Internal solid infill\nG1 Y140 E1 F5000\n';
      outZip.file("Metadata/plate_1.gcode",code);
      await writeFile(result,await outZip.generateAsync({type:"nodebuffer"}));
      return {path:result};
    };

    // 1. Generic 3MF + generic decoy filename profile + no clear_slots -> exact actionable error.
    const decoyList=swapped?`${tpuProfile};${genericProfile}`:`${genericProfile};${tpuProfile}`;
    await assert.rejects(
      runProcessSlice(file,"bambustudio",1,optics,emit,"final",decoyList),
      err=>/process_intent\.clear_slots/.test(err.message)&&/named transparent/.test(err.message)&&/1-based/.test(err.message),
    );

    // 2. Generic 3MF + explicit per-slot named load_filaments -> succeeds without CAD rebuild.
    const namedList=swapped?`${tpuProfile};${namedClearProfile}`:`${namedClearProfile};${tpuProfile}`;
    const byProfile=await runProcessSlice(file,"bambustudio",1,optics,emit,"final",namedList);
    assert.equal(byProfile.process_plan.verification.clarity.above_20_mm_s_path_mm,0);
    assert.equal(byProfile.process_plan.verification.clarity.wall_path_mm,12);

    // 3. Generic 3MF + explicit process_intent.clear_slots + generic profiles -> succeeds and preserves companion goals.
    const withExplicit={process_intent:JSON.stringify({goals:["clear-through","beam-interlocking"],clear_slots:[clearSlot]})};
    assert.deepEqual(JSON.parse(globalControls(withExplicit).process_intent),{goals:["beam-interlocking"]});
    const byExplicit=await runProcessSlice(file,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[clearSlot]})},emit,"final",decoyList);
    assert.equal(byExplicit.process_plan.verification.clarity.above_20_mm_s_path_mm,0);
  }
});

test("unnamed slots, explicit conflicts, cache scope and conditional design-pass guidance",async t=>{
  const dir=await temp(t),file=join(dir,"unnamed.3mf"),result=join(dir,"unnamed-out.3mf");
  const {manifest,buffers}=viewingParts(false);
  await writeCadProject3mf(manifest,dir,{},file,buffers);
  const zip=await JSZip.loadAsync(await readFile(file));
  zip.file(project,JSON.stringify({filament_type:["",""],filament_colour:["#77EDD780","#222222FF"]}));
  await writeFile(file,await zip.generateAsync({type:"nodebuffer"}));

  // Unnamed slots refuse cleanly and report unnamed slots + exact fix.
  await assert.rejects(
    runProcessSlice(file,"bambustudio",1,optics,async()=>({path:result})),
    err=>/1=unnamed, 2=unnamed/.test(err.message)&&/clear_slots/.test(err.message),
  );

  // Explicit conflicts are rejected.
  assert.throws(()=>intent({goals:["shell-strength"],clear_slots:[1]}),/clear_slots needs the clear-through goal/);
  assert.deepEqual(intent({goals:["clear-through"],clear_slots:[2,1]}).clear_slots,[1,2],"canonical ascending order for cache stability");
  await assert.rejects(
    runProcessSlice(file,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[3]})},async()=>({path:result})),
    /declares only 2 filament slots/,
  );

  // Conflict between named 3MF slot and explicit clear_slots or load_filaments.
  const namedFile=join(dir,"named.3mf");
  await writeCadProject3mf(manifest,dir,{},namedFile,buffers);
  const clearProf=join(dir,"clear.json"),tpuProf=join(dir,"tpu.json");
  await writeFile(clearProf,JSON.stringify({name:"Bambu PETG Translucent @BBL H3C",filament_type:["PETG"]}));
  await writeFile(tpuProf,JSON.stringify({name:"Bambu TPU 90A @BBL H3C",filament_type:["TPU"]}));
  await assert.rejects(
    runProcessSlice(namedFile,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[2]})},async()=>({path:result})),
    /conflicts with the 3MF/,
  );
  await assert.rejects(
    runProcessSlice(namedFile,"bambustudio",1,optics,async()=>({path:result}),"final",`${tpuProf};${clearProf}`),
    /mismatch/,
  );
  await assert.rejects(
    runProcessSlice(file,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[2]})},async()=>({path:result}),"final",`${clearProf};${tpuProf}`),
    /conflicts with supplied load_filaments/,
  );

  // Cache scope: staged 3MFs for clear_slots [1] vs [2] produce distinct slice cache keys.
  const {withProjectControls}=await import("../dist/slicer/process-project.js");
  const keys=[];
  for(const slot of [1,2]){
    await withProjectControls(file,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[slot]})},"studio",async staged=>{
      const key=await sliceCacheKey({command:"/usr/bin/true",args:[staged],outputs:[result]});
      keys.push(key);
    });
  }
  assert.ok(keys[0]&&keys[1]&&keys[0]!==keys[1],"different clear_slots produce distinct cache keys");

  // Conditional design-pass guidance includes clear_slots only when clarity is requested.
  const profile={family:"h3c",label:"H3C",slicer:"bambustudio"};
  const withClarity=passGuidance(JSON.stringify({brief:"Make a clear-through shell with TPU pads",request:"Make it as see-through as possible with TPU pads"}),profile,"");
  assert.match(withClarity.design,/clear_slots/);
  const withoutClarity=passGuidance(JSON.stringify({brief:"Make an opaque bracket with TPU pads",request:"Make an opaque bracket with TPU pads"}),profile,"");
  assert.doesNotMatch(withoutClarity.design,/clear_slots/);
});

test("readSlotProfiles preserves empty arity and bounds files; incomplete/extra profiles, subsets, non-Studio/STL/missing-metadata guards, and single-material",async t=>{
  const dir=await temp(t);
  const clearProf=join(dir,"clear.json"),tpuProf=join(dir,"tpu.json"),extraProf=join(dir,"extra.json"),hugeProf=join(dir,"huge.json");
  await writeFile(clearProf,JSON.stringify({name:"Bambu PETG Translucent @BBL H3C",filament_type:["PETG"]}));
  await writeFile(tpuProf,JSON.stringify({name:"Bambu TPU 90A @BBL H3C",filament_type:["TPU"]}));
  await writeFile(extraProf,JSON.stringify({name:"Bambu PETG Translucent @BBL H3C",filament_type:["PETG"]}));
  await writeFile(hugeProf," ".repeat(1024*1024+16));

  // 1. Arity preservation & bounded regular-file checks.
  const sparse=await readSlotProfiles(`;${clearProf}`);
  assert.equal(sparse.length,2,"empty leading slot is preserved, not collapsed");
  assert.equal(sparse[0],undefined);
  assert.equal(sparse[1]?.name,"Bambu PETG Translucent @BBL H3C");
  const bounded=await readSlotProfiles(`${hugeProf};${dir}`);
  assert.deepEqual(bounded,[undefined,undefined],"oversized files and directories are ignored safely");

  // Generic 2-slot 3MF fixture.
  const genericFile=join(dir,"generic.3mf"),outFile=join(dir,"out.3mf");
  const {manifest,buffers}=viewingParts(false);
  await writeCadProject3mf(manifest,dir,{},genericFile,buffers);
  const gZip=await JSZip.loadAsync(await readFile(genericFile));
  gZip.file(project,JSON.stringify({filament_type:["PETG","TPU"],filament_colour:["#77EDD780","#111111FF"]}));
  await writeFile(genericFile,await gZip.generateAsync({type:"nodebuffer"}));

  const emitSlot=slot=>async(staged,_keys,slots)=>{
    assert.deepEqual(slots,[slot]);
    const z=await JSZip.loadAsync(await readFile(staged));
    const code='M83\n; CHANGE_LAYER\nT'+(slot-1)+'\n; FEATURE: Outer wall\nG1 X0 Y0 F1200\nG1 X12 E1\n; CHANGE_LAYER\n; FEATURE: Internal solid infill\nG1 X26 E1\n';
    z.file("Metadata/plate_1.gcode",code);
    await writeFile(outFile,await z.generateAsync({type:"nodebuffer"}));
    return {path:outFile};
  };

  // Incomplete load_filaments (missing slot 1) refuses without clear_slots, succeeds with matching clear_slots [2],
  // and extra trailing entries beyond model slot count are ignored cleanly.
  await assert.rejects(
    runProcessSlice(genericFile,"bambustudio",1,optics,emitSlot(2),"final",`;${clearProf}`),
    /incomplete or unreadable/i,
  );
  const sparseWithExplicit=await runProcessSlice(genericFile,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[2]})},emitSlot(2),"final",`;${clearProf}`);
  assert.equal(sparseWithExplicit.process_plan.verification.clarity.above_20_mm_s_path_mm,0);
  const withExtra=await runProcessSlice(genericFile,"bambustudio",1,optics,emitSlot(1),"final",`${clearProf};${tpuProf};${extraProf}`);
  assert.equal(withExtra.process_plan.verification.clarity.above_20_mm_s_path_mm,0);

  // 2. Explicit subset when two slots are both named transparent: only requested viewing pane slot [1] becomes solid.
  const dualClear=join(dir,"dual-clear.3mf");
  await writeCadProject3mf(manifest,dir,{},dualClear,buffers);
  const dZip=await JSZip.loadAsync(await readFile(dualClear));
  dZip.file(project,JSON.stringify({filament_type:["PETG Translucent Clear","PETG Translucent Smoke"]}));
  await writeFile(dualClear,await dZip.generateAsync({type:"nodebuffer"}));
  const subsetRes=await runProcessSlice(dualClear,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[1]})},async(staged,_keys,slots)=>{
    assert.deepEqual(slots,[1],"subset honors only slot 1 even though slot 2 is also named translucent");
    const z=await JSZip.loadAsync(await readFile(staged));
    const xml=await z.file(settings).async("string");
    assert.equal(xml.match(/key="sparse_infill_density" value="100%"/g)?.length,2,"only slot 1 parts receive 100% infill");
    z.file("Metadata/plate_1.gcode",'M83\n; CHANGE_LAYER\nT0\n; FEATURE: Outer wall\nG1 X0 Y0 F1200\nG1 X12 E1\n; CHANGE_LAYER\n; FEATURE: Internal solid infill\nG1 X26 E1\nT1\n; FEATURE: Internal solid infill\nG1 Y120 E1 F4800\n');
    await writeFile(outFile,await z.generateAsync({type:"nodebuffer"}));
    return {path:outFile};
  });
  assert.equal(subsetRes.process_plan.verification.clarity.above_20_mm_s_path_mm,0);

  // 3. No silent global fallback on STL, missing project_settings.config, or non-Studio (Orca/Prusa).
  const stlFile=join(dir,"part.stl");
  await writeFile(stlFile,"solid p\nendsolid p\n");
  await assert.rejects(
    runProcessSlice(stlFile,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[1]})},async()=>assert.fail("must not slice STL with clear_slots")),
    /single-material STL, omit clear_slots/,
  );
  const noProjFile=join(dir,"no-proj.3mf");
  await writeCadProject3mf(manifest,dir,{},noProjFile,buffers);
  const npZip=await JSZip.loadAsync(await readFile(noProjFile));
  npZip.remove(project);
  await writeFile(noProjFile,await npZip.generateAsync({type:"nodebuffer"}));
  await assert.rejects(
    runProcessSlice(noProjFile,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[1]})},async()=>assert.fail("must not fallback globally when project_settings.config is missing")),
    /Missing project filament metadata/,
  );
  for(const slicer of ["orcaslicer","prusaslicer"]){
    await assert.rejects(
      runProcessSlice(genericFile,slicer,1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[1]})},async()=>assert.fail("must not fallback on "+slicer)),
      /requires Bambu Studio/,
    );
    await assert.rejects(
      runProcessSlice(genericFile,slicer,1,optics,async()=>assert.fail("must not apply global clear-through to mixed 3MF on "+slicer)),
      /requires Bambu Studio/,
    );
  }

  // 4. Legitimate single-material STL and 1-slot 3MF still work cleanly.
  const singleGcode=join(dir,"single.gcode");
  const emitSingle=async(_staged,_keys,slots)=>{
    assert.equal(slots,undefined);
    await writeFile(singleGcode,"; sparse_infill_density = 100%\n; sparse_infill_pattern = alignedrectilinear\n; internal_solid_infill_pattern = alignedrectilinear\n; bottom_surface_pattern = alignedrectilinear\n; top_surface_pattern = alignedrectilinear\n; outer_wall_speed = 20\n; inner_wall_speed = 20\n; internal_solid_infill_speed = 20\n; sparse_infill_speed = 20\n; top_surface_speed = 20\nM83\nG1 X0 Y0 F1200\nG1 X10 E1\n");
    return {path:singleGcode};
  };
  const singleStl=await runProcessSlice(stlFile,"orcaslicer",1,optics,emitSingle);
  assert.ok(singleStl.process_plan);
  const single3mf=join(dir,"single.3mf");
  await writeCadProject3mf(manifest,dir,{},single3mf,buffers);
  const sZip=await JSZip.loadAsync(await readFile(single3mf));
  sZip.file(project,JSON.stringify({filament_type:["PETG Translucent"]}));
  await writeFile(single3mf,await sZip.generateAsync({type:"nodebuffer"}));
  const single3mfRes=await runProcessSlice(single3mf,"bambustudio",1,{process_intent:JSON.stringify({goals:["clear-through"],clear_slots:[1]})},async(_staged,_keys,slots)=>{
    assert.deepEqual(slots,[],"single-material 3MF uses global clear-through");
    const outZ=await JSZip.loadAsync(await readFile(single3mf));
    outZ.file(project,JSON.stringify({filament_type:["PETG Translucent"],sparse_infill_density:"100%",sparse_infill_pattern:"alignedrectilinear",internal_solid_infill_pattern:"alignedrectilinear",bottom_surface_pattern:"alignedrectilinear",top_surface_pattern:"alignedrectilinear",outer_wall_speed:"20",inner_wall_speed:"20",internal_solid_infill_speed:"20",sparse_infill_speed:"20",top_surface_speed:"20"}));
    outZ.file("Metadata/plate_1.gcode",'M83\n; CHANGE_LAYER\n; FEATURE: Outer wall\nG1 X0 Y0 F1200\nG1 X12 E1\n');
    await writeFile(outFile,await outZ.generateAsync({type:"nodebuffer"}));
    return {path:outFile};
  });
  assert.ok(single3mfRes.process_plan);
});

test("clear-through caps gap_infill_speed/gap_fill_speed only for optical slots and verifies deposited gap fill without false positives",async t=>{
  // 1. Speed cap scope: only clear-through includes gap fill speed, never ordinary goals.
  assert.equal(processSpeedCaps({goals:["clear-through"]}).get("gap_infill_speed"),20);
  assert.equal(processSpeedCaps({goals:["clear-through"]},true).get("gap_fill_speed"),20);
  for(const goal of ["layer-bond","shell-strength","steady-feed","even-sheen","outside-fit","short-bridges","compliant"]){
    assert.equal(processSpeedCaps({goals:[goal]}).has("gap_infill_speed"),false,`${goal} must not cap gap_infill_speed`);
    assert.equal(processSpeedCaps({goals:[goal]},true).has("gap_fill_speed"),false,`${goal} must not cap gap_fill_speed`);
  }

  // 2. Per-part scoping: opticalParts adds gap_infill_speed="20" only on clear parts, preserves lower, refuses dropped/higher.
  const tpuPart='<part id="2"><metadata key="name" value="Pads"/><metadata key="extruder" value="2"/></part>';
  const xml='<config><object id="1"><part id="1"><metadata key="extruder" value="1"/></part>'+tpuPart+'</object></config>';
  const styled=opticalParts(xml,[1]);
  assert.match(styled.xml,/key="gap_infill_speed" value="20"/);
  assert.ok(styled.xml.includes(tpuPart),"non-clarity part must stay untouched");
  assert.equal(opticalParts(styled.xml,[1],true).parts,1);
  assert.throws(()=>opticalParts(styled.xml.replace('key="gap_infill_speed" value="20"','key="gap_infill_speed" value="250"'),[1],true),/gap_infill_speed/);

  // 3. Real deposited path verification: flags fast gap fill & M220 overrides; no false positives on T1, bridges, L1, tool swaps, or gap angle.
  const dir=await temp(t),file=join(dir,"gap.3mf"),result=join(dir,"gap_out.3mf");
  const {manifest,buffers}=viewingParts(false);
  await writeCadProject3mf(manifest,dir,{},file,buffers);

  const runWithGcode=async(gcode)=>{
    const emit=async(staged)=>{
      const zip=await JSZip.loadAsync(await readFile(staged));
      zip.file("Metadata/plate_1.gcode",gcode);
      await writeFile(result,await zip.generateAsync({type:"nodebuffer"}));
      return {path:result};
    };
    return runProcessSlice(file,"bambustudio",1,optics,emit);
  };

  // GREEN: clear slot T0 Gap infill at 20 mm/s (angled 37 deg so grain check must ignore it);
  // T1 Gap infill at 250 mm/s, T0 Bridge at 25 mm/s, T0 tool-change move, and L1 at 20 mm/s all pass cleanly.
  const cleanCode=[
    "M83",
    "; CHANGE_LAYER",
    "T0",
    "G1 X0 Y0 F3000", "G1 X5 Y0 E0.2", // tool-change move before FEATURE
    "; FEATURE: Outer wall", "G1 X5 Y0 F1200", "G1 X20 Y0 E0.5",
    "; CHANGE_LAYER",
    "; FEATURE: Internal solid infill", "G1 X20 Y0 F1200", "G1 X40 Y0 E0.6",
    "; FEATURE: Gap infill", "G1 X40 Y0 F1200", "G1 X48 Y6 E0.3", // 10 mm at 37 deg, 20 mm/s
    "; FEATURE: Bridge", "G1 X48 Y6 F1500", "G1 X58 Y6 E0.3", // 25 mm/s bridge excluded
    "T1",
    "; FEATURE: Gap infill", "G1 X0 Y0 F15000", "G1 X20 Y0 E0.6", // non-clarity slot excluded
  ].join("\n");
  const green=await runWithGcode(cleanCode);
  assert.equal(green.process_plan.verification.clarity.gap_fill_path_mm,10);
  assert.equal(green.process_plan.verification.clarity.above_20_mm_s_path_mm,0);
  assert.deepEqual(green.process_plan.verification.limits,[]);

  // RED 1: clear slot T0 Gap infill at 210 mm/s after layer 1 is caught.
  const fastGapCode=cleanCode.replace("; FEATURE: Gap infill\nG1 X40 Y0 F1200","; FEATURE: Gap infill\nG1 X40 Y0 F12600");
  const redFast=await runWithGcode(fastGapCode);
  assert.equal(redFast.process_plan.verification.clarity.above_20_mm_s_path_mm,10);
  assert.ok(redFast.process_plan.verification.limits.some(l=>/10 mm of measured optical roads command more than 20 mm\/s/.test(l)));

  // RED 2: M220 S150 feedrate override pushing F1200 (20 mm/s) to 30 mm/s is caught.
  const m220Code=cleanCode.replace("; FEATURE: Gap infill","M220 S150\n; FEATURE: Gap infill");
  const redM220=await runWithGcode(m220Code);
  assert.equal(redM220.process_plan.verification.clarity.above_20_mm_s_path_mm,10);

  // Also verify single-material checkProcess reports missing gap_infill_speed cap in config.
  const singleGcode=join(dir,"missing-gap.gcode");
  await writeFile(singleGcode,"; sparse_infill_density = 100%\n; sparse_infill_pattern = alignedrectilinear\n; internal_solid_infill_pattern = alignedrectilinear\n; bottom_surface_pattern = alignedrectilinear\n; top_surface_pattern = alignedrectilinear\n; outer_wall_speed = 20\n; inner_wall_speed = 20\n; internal_solid_infill_speed = 20\n; sparse_infill_speed = 20\n; top_surface_speed = 20\n; gap_infill_speed = 250\nM83\n; CHANGE_LAYER\n; FEATURE: Outer wall\nG1 X0 Y0 F1200\nG1 X10 E1\n");
  const cfgCheck=await checkProcess(singleGcode,0,{goals:["clear-through"]});
  assert.ok(cfgCheck.verification.limits.some(l=>l.includes("gap_infill_speed ≤ 20")));
});

