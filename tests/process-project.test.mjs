import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {mkdtemp,rm,readFile,writeFile} from "node:fs/promises";
import JSZip from "jszip";
import {editSettings,withProjectControls} from "../dist/slicer/process-project.js";
import {checkProcess} from "../dist/slicer/verify-process.js";
import {runProcessSlice} from "../dist/slicer/process-slice.js";
import {prusaProcess,embeddedPrusa} from "../dist/slicer/prusa-process.js";

async function sandbox(t) {
  const dir=await mkdtemp(join(tmpdir(),"process-file-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return async (name,parts)=>{
    const p=join(dir,name);
    if(typeof parts==="string")await writeFile(p,parts);
    else {
      const zip=new JSZip();
      for(const [key,value] of Object.entries(parts))zip.file("Metadata/"+key,value);
      await writeFile(p,await zip.generateAsync({type:"nodebuffer"}));
    }
    return p;
  };
}
const strength={goals:["shell-strength"]};
const keys={process_intent:JSON.stringify(strength),sparse_infill_density_floor:"25%"};
const config=JSON.stringify({wall_loops:"4",sparse_infill_density:"25%"});
const solid='<metadata key="wall_loops" value="6"/>';
const weak='<metadata value="1" key="wall_loops"/>';
const part='<config><object id="2"><metadata key="name" value="ペン &amp; 🞖"/>'+weak+
  '<part id="4">'+solid+'<metadata key="outer_wall_speed" value="34"/>'+
  '<metadata key="inner_wall_speed" value="123"/><metadata key="sparse_infill_density" value="5%"/></part></object></config>';
test("3MF local settings take precedence. A floor keeps stronger settings, even in a part or range",async t=>{
  const file=await sandbox(t);
  const src=await file("local.3mf",{"model_settings.config":part,"project_settings.config":config});
  const before=await readFile(src);
  await assert.rejects(checkProcess(src,undefined,strength,keys),/local 3MF overrides.*wall_loops/);
  let staged;
  const result=await runProcessSlice(src,"bambustudio",0,keys,async(input,resolved)=>{
    staged=input;
    assert.deepEqual(resolved,keys);
    assert.notEqual(input,src);
    const xml=await (await JSZip.loadAsync(await readFile(input))).file("Metadata/model_settings.config").async("string");
    assert.match(xml,/value="4" key="wall_loops"/);
    assert.match(xml,/wall_loops" value="6"/);
    assert.ok(xml.includes("ペン &amp; 🞖"));
    assert.match(xml,/inner_wall_speed" value="80"/);
    assert.match(xml,/outer_wall_speed" value="34"/);
    assert.match(xml,/density" value="25%"/);
    return {path:input};
  });
  assert.equal(result.process_plan.verification.adjusted_local_settings.wall_loops,1);
  assert.deepEqual(await readFile(src),before);
  await assert.rejects(readFile(staged),/ENOENT/);
  const range=editSettings('<ranges><option opt_key="wall_loops">2</option></ranges>',keys,"studio").xml;
  assert.ok(range.includes('>4</option>'));
  const exact=editSettings(part,{wall_loops:"2"},"orca");
  assert.equal(exact.changes.wall_loops,2);
  assert.deepEqual(editSettings(exact.xml,{wall_loops:"2"},"orca").changes,{});
});
test("Unchanged projects avoid a re-pack and a rejected slice cleans up the changed copy",async t=>{
  const file=await sandbox(t);
  const src=await file("a.3mf",{"model_settings.config":part});
  assert.equal(await withProjectControls(src,{},"studio",async p=>p),src);
  let name="";
  await assert.rejects(withProjectControls(src,keys,"studio",async p=>{name=p;throw Error("fixture")}),/fixture/);
  assert.notEqual(name,src);
  await assert.rejects(readFile(name),/ENOENT/);
});
test("Prusa project precedes each loaded profile, which in turn precedes CLI choices",async t=>{
  const file=await sandbox(t);
  const model=await file("prusa.3mf",{"Slic3r_PE.config":"; perimeters = 7\n; infill_speed = 200\n; fill_pattern = gyroid\n",
    "Slic3r_PE_model.config":'<config><object id="1"><metadata type="object" key="perimeters" value="2"/></object></config>'});
  const base=await embeddedPrusa(model);
  const profile=await file("override.ini","perimeters = 5\n");
  assert.deepEqual(prusaProcess(keys,[],base),["--perimeters","7","--fill-density","25%","--infill-speed","80"]);
  assert.deepEqual(prusaProcess({wall_loops_floor:"4"},[profile],base),["--perimeters","5"]);
  assert.deepEqual(prusaProcess({sparse_infill_density:"100%"},[],base),["--fill-density","100%","--fill-pattern","rectilinear"]);
  await withProjectControls(model,keys,"prusa",async(p,adjusted)=>{
    assert.equal(adjusted.perimeters,1);
    assert.equal(await embeddedPrusa(p),base);
  });
});
const claim={goals:["smooth-top"],direction_deg:0};
const x="M83\nG1 X0 Y0\n; FEATURE: Ironing\nG1 X10 Y0 E1\n";
const y=x.replace("X10 Y0","X0 Y10");
test("Verify all actually sliced plates, including a later plate with conflicting ironing",async t=>{
  const file=await sandbox(t);
  const contents={"project_settings.config":config,"plate_1.gcode":x,"plate_4.gcode":y};
  const mixed=await file("case.3mf",contents);
  assert.equal((await checkProcess(mixed,0,claim)).verification.directions.Ironing.stroke_deg,0);
  await assert.rejects(checkProcess(mixed,undefined,claim),/differed/);
  const ok=await file("ok.3mf",{...contents,"plate_4.gcode":x});
  const v=(await checkProcess(ok,undefined,claim)).verification;
  assert.deepEqual(v.plates.map(p=>p.plate_index),[0,3]);
});
test("Orca text G-code parses a bounded settings block. Direction checks work without it too",async t=>{
  const file=await sandbox(t);
  const path=await file("orca.gcode","; CONFIG_BLOCK_START\n; filament_type = PLA\n; nozzle_diameter = 0.4,0.6\n; ironing_angle = 0\n; CONFIG_BLOCK_END\n"+x);
  assert.equal((await checkProcess(path,0,claim)).verification.effective.ironing_angle,"0");
  await assert.rejects(checkProcess(path,0,{...claim,trial:"flat-60"}),/0.4/);
  await assert.rejects(checkProcess(await file("plain.gcode",y),0,claim),/differed/);
});
test("Projects with virtual slots preserve the request even without explicit process options",async t=>{
  const file=await sandbox(t);
  const input=await file("mixed.3mf",{"project_settings.config":JSON.stringify({filament_is_mixed:["0","1"]})});
  const output=await file("solid.3mf",{"project_settings.config":config,"plate_1.gcode":x});
  let ran=false;
  await assert.rejects(runProcessSlice(input,"bambustudio",1,{},async(p,k)=>{
    ran=true;
    assert.deepEqual(JSON.parse(k.process_intent).goals,["optical-mix"]);
    return {path:output};
  }),/lost its virtual/);
  assert.equal(ran,true);
});


import {applyPlan} from "../dist/slicer/process-plan.js";
import {cadMaterials} from "../dist/cad/materials.js";

test("alternating paths and gyroid span the MCP decision, projects and selected plates without changing density",async t=>{
  const file=await sandbox(t);
  for(const [goal,studio,other] of [["noncrossing-infill","zig-zag","rectilinear"],["gyroid-infill","gyroid","gyroid"]]){
    const {process_intent:p,evidence}=await cadMaterials({process:{goals:[goal]}});
    assert.match(JSON.stringify(evidence),/help.prusa3d.com/);
    assert.match(JSON.stringify(evidence),/reddit.com/);
    const encoded=JSON.stringify(p);
    const keys={process_intent:encoded};
    const base={sparse_infill_pattern:"grid",sparse_infill_density:"20%"};
    for(const [dialect,name] of [["studio",studio],["orca",other],["prusa",other]]){
      const key=dialect==="prusa"?"fill_pattern":"sparse_infill_pattern";
      const local='<config><object id="3"><part id="4"><metadata key="'+key+'" value="grid"/></part></object></config>';
      const edited=editSettings(local,keys,dialect);
      assert.ok(edited.xml.includes('value="'+name+'"'),dialect+" "+edited.xml);
      assert.equal(editSettings(local,{},dialect).xml,local);
      if(dialect==="prusa")assert.deepEqual(prusaProcess(keys,[]),["--fill-pattern",other]);
      else assert.deepEqual(applyPlan(base,encoded,dialect==="studio",{}),{...base,[key]:name});
    }
    const config=JSON.stringify({...base,sparse_infill_pattern:studio});
    const path=await file(goal+".3mf",{"project_settings.config":config,
      "plate_1.gcode":"; sparse_infill_pattern = "+studio+"\n", "plate_2.gcode":"; sparse_infill_pattern = grid\n"});
    const {verification}=await checkProcess(path,0,p);
    assert.equal(verification.effective.sparse_infill_pattern,studio);
    await assert.rejects(checkProcess(path,undefined,p),/plate 2/);
    assert.equal(base.sparse_infill_pattern,"grid");
    await assert.rejects(cadMaterials({process:{goals:[goal,"clear-through"]}}),/Conflicting/);
  }
  const g=JSON.stringify({goals:["gyroid-infill"]});
  assert.throws(()=>applyPlan({},g,true,{sparse_infill_density:"100%"}),/sparse core/);
  assert.throws(()=>prusaProcess({process_intent:g,sparse_infill_density:"0%"},[]),/sparse core/);
});

test("Studio's per-tool speed list retains each lower cap and flags genuinely automatic or relative speeds",()=>{
  const profile={process_intent:JSON.stringify({goals:["layer-bond"]})};
  const object=(v)=>'<config><object id="2"><metadata key="inner_wall_speed" value="'+v+'"/></object></config>';
  for(const [input,expect,warning] of [
    ["80,80,80","80,80,80",false],["60,180,50","60,80,50",false],["0,110,54%","0,80,54%",true],
    ["10,,80","10,,80",true],["bad","bad",true],["4;21;92","4;21;92",true]
  ]){
    const result=editSettings(object(input),profile,"studio");
    assert.equal(result.xml,object(expect));
    assert.equal(!!result.limits.length,warning);
  }
});

test("a successful native slice conflicting with the design keeps its own verdict, warning and exact differences",async t=>{
  const file=await sandbox(t);
  const model=await file("shelf.stl","input");
  const path=await file("result.3mf",{
    "project_settings.config":JSON.stringify({wall_loops:"4"}),
    "plate_1.gcode":"; CONFIG_BLOCK_START\n; wall_loops = 2\n; CONFIG_BLOCK_END\nG1 X1 E2\n"
  });
  const report={return_code:0,sliced_plates:[{id:1,warning_message:"Object shelf has floating cantilever. Re-orient or enable support."}]};
  let calls=0;
  await assert.rejects(runProcessSlice(model,"bambustudio",1,{process_intent:JSON.stringify(strength)},async()=>{
    calls++; return {path,slicer_result:report};
  }),error=>{
    assert.match(error.message,/requested at least 4.*reports 2/i);
    assert.match(error.message,/floating cantilever/);
    for(const tool of ["slice_stl","slice_with_template","print_3mf"]){
      const reply=error.toolError(tool);
      assert.equal(reply.isError,true);
      const e=reply.structuredContent;
      assert.equal(e.status,"error");assert.equal(e.retryable,false);
      assert.equal(e.code,"process-mismatch");assert.equal(e.tool,tool);
      assert.equal(e.path,undefined);
      assert.deepEqual(e.slicer_result,report);
      assert.equal(e.slicer_report.failed,false);
      assert.equal(e.slicer_report.message,report.sliced_plates[0].warning_message);
      assert.match(reply.content[0].text,/wall_loops.*plate 1.*floating cantilever/is);
      if(tool==="print_3mf")assert.equal(e.printOutcome,"not-sent");
    }
    return true;
  });
  assert.equal(calls,1);
  // Pre-slice errors stay native. The post-slice verifier never retries a refusal.
  const refused=new Error("Cannot print this plate.");
  await assert.rejects(runProcessSlice(model,"bambustudio",1,keys,async()=>{throw refused}),e=>e===refused);
});

