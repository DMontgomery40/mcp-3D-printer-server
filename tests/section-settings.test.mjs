import {test} from "node:test";
import {strict as assert} from "node:assert";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import JSZip from "jszip";
import {slicedFileFacts} from "../dist/counterpart/sliced-file.js";
import {sectionSettings} from "../dist/slicer/section-settings.js";
import {checkProcess} from "../dist/slicer/verify-process.js";
import {runProcessSlice} from "../dist/slicer/process-slice.js";
import {analyzeSlicedArtifact} from "../dist/slicer/manufacturing-check.js";
import {cadMaterials} from "../dist/cad/materials.js";

const stock={layer_height:"0.2",initial_layer_print_height:"0.2",line_width:"0.42",
  outer_wall_line_width:"0.42",inner_wall_line_width:"0.45",nozzle_diameter:"0.4",
  bottom_shell_layers:"3",top_shell_layers:"5",top_shell_thickness:"1",bottom_shell_thickness:"0",
  wall_generator:"classic",wall_loops:"2",sparse_infill_pattern:"grid",sparse_infill_density:"20%",filament_type:"ASA"};
const block=(opts,prusa=false)=>[
  prusa?"; prusaslicer_config = begin":"; CONFIG_BLOCK_START",
  ...Object.entries(opts).map(([k,v])=>"; "+k+" = "+v),
  prusa?"; prusaslicer_config = end":"; CONFIG_BLOCK_END",
].join("\n")+"\n";
const moves="M83\n; CHANGE_LAYER\n; Z_HEIGHT: 0.2\n; LAYER_HEIGHT: 0.2\n; FEATURE: Outer wall\nG1 X12 Y10 Z0.2\nG1 X20 E1\n; CHANGE_LAYER\n; Z_HEIGHT: 0.4\n; FEATURE: Bridge\n; LAYER_HEIGHT: 0.4\nG1 X15 Z0.4 E1\n";
const next={...stock,initial_layer_print_height:"0.25",bottom_shell_thickness:"0.72",top_shell_thickness:"1.21",wall_loops:"4",sparse_infill_density:"35%"};
async function setup(t) {
  const root=await mkdtemp(join(tmpdir(),"cp-bars-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return async(name,contents)=>{
    const file=join(root,name);
    if(typeof contents==="string")await writeFile(file,contents);
    else{
      const z=new JSZip();
      for(const [n,body] of Object.entries(contents))z.file(n,body);
      await writeFile(file,await z.generateAsync({type:"nodebuffer"}));
    }
    return file;
  };
}
const process={goals:["layer-bond"]};

test("the same selected plate reaches file inspection, process verification and the directional bending model", async t=>{
  const file=await setup(t);
  const path=await file("multi.3mf",{
    "Metadata/project_settings.config":JSON.stringify(stock),
    "Metadata/model_settings.config":'<config><object><metadata key="name" value="rail"/></object></config>',
    "Metadata/plate_1.gcode":block(stock)+moves,
    "Metadata/plate_2.gcode":block(next)+moves.replace("Z_HEIGHT: 0.2","Z_HEIGHT: 0.25").replace("Z_HEIGHT: 0.4","Z_HEIGHT: 0.45"),
  });
  const plan=await checkProcess(path,undefined,process);
  const results=[];
  for(const plateIndex of [0,1]){
    const report=await analyzeSlicedArtifact(path,{plateIndex});
    const {construction,construction_note}=report.resolved_process;
    assert.deepEqual(construction,plan.verification.plates[plateIndex].construction);
    assert.equal(construction.basis,"plate_defaults");
    assert.match(construction_note,/outer\/inner/);
    const {printed}=construction;
    assert.equal(printed.bottom_mm,plateIndex?.85:.6);
    assert.equal(printed.top_mm,plateIndex?1.4:1);
    assert.equal(printed.infill_percent,plateIndex?35:20);
    const shown=await slicedFileFacts(path,plateIndex);
    assert.equal(shown.settings.wall_loops,printed.wall_loops);
    assert.equal(shown.settings.sparse_infill_percent,printed.infill_percent);
    assert.equal(shown.settings.layer_height_mm,printed.layer_height_mm);
    const beam=await cadMaterials({beam:{grade:"Bambu ASA",axis:"xy",span_mm:100,width_mm:12,thickness_mm:3.2,
      force_n:1,fixture:"three_point",printed}});
    assert.equal(beam.status,"estimate");
    assert.equal(beam.printed.assumptions,undefined);
    const expected=.42+(plateIndex?3:1)*(.45-.2*(1-Math.PI/4));
    assert.ok(Math.abs(beam.printed.skins_mm.wall-expected)<1e-10);
    results.push(beam.printed.relative_ei);
  }
  assert.ok(results[0]<results[1]);
  const all=await analyzeSlicedArtifact(path,{allPlates:true});
  assert.equal(all.resolved_process.construction,undefined,"never suggest the first plate's recipe for every part");
  assert.equal(all.resolved_process.construction_note,undefined);
  await assert.rejects(checkProcess(path,0,process,{sparse_infill_density:"0%"}),/density/);
  await assert.rejects(checkProcess(path,1,process,{wall_loops:"2"}),/wall_loops/);
});

test("regional and layer overrides survive a flat G-code export as limits instead of becoming global estimates", async t=>{
  const file=await setup(t);
  const code=block(stock)+moves;
  const src=await file("region.3mf",{"Metadata/project_settings.config":JSON.stringify(stock),
    "Metadata/model_settings.config":'<config><object><metadata key="top_shell_layers" value="9"/></object></config>',
    "Metadata/layer_config_ranges.xml":'<ranges><range><option opt_key="wall_loops">5</option></range></ranges>',
    "Metadata/plate_1.gcode":code});
  const path=await file("output.gcode",code);
  const out=await runProcessSlice(src,"orcaslicer",1,{process_intent:JSON.stringify(process)},async()=>({path}));
  for(const item of [out.process_plan.verification, (await analyzeSlicedArtifact(src)).resolved_process]){
    assert.equal(item.construction.printed,undefined);
    assert.match(item.construction.check.join(" "),/top_shell_layers.*wall_loops/);
  }
  const revised=sectionSettings({},stock,moves.replace("Z_HEIGHT: 0.4","Z_HEIGHT: 0.52"));
  assert.equal(revised.basis,"check_region");
  for(const opts of [{filament_type:"ASA;PLA"},{wall_loops:"2.5"},{spiral_mode:"1"},{top_shell_thickness:""},
    {outer_wall_line_width:"120%"},{sparse_infill_density:"1a%"},{initial_layer_print_height:"110%"}]){
    assert.equal(sectionSettings({},{...stock,...opts},moves).printed,undefined);
  }
  const appearance=await checkProcess(path,0,{goals:["even-sheen"]});
  assert.equal(appearance.verification.construction,undefined);
});

test("Prusa resolves auto widths in the header, and zero skins override minima",async t=>{
  const file=await setup(t);
  const cfg={perimeters:3,fill_density:"27%",fill_pattern:"gyroid",nozzle_diameter:.4,layer_height:.15,
    first_layer_height:.2,top_solid_layers:0,top_solid_min_thickness:2,bottom_solid_layers:2,
    bottom_solid_min_thickness:.58,perimeter_generator:"arachne",perimeter_extrusion_width:0,
    external_perimeter_extrusion_width:0,extrusion_width:0};
  const code="; external perimeters extrusion width = 0.42mm\n; perimeters extrusion width = 0.45mm\n"+
    ";LAYER_CHANGE\n;Z:0.2\n;HEIGHT:0.2\n;LAYER_CHANGE\n;Z:0.35\n;HEIGHT:0.15\n"+block(cfg,true);
  const path=await file("prusa.gcode",code);
  const v=(await checkProcess(path,0,process)).verification;
  assert.deepEqual(v.construction,(await analyzeSlicedArtifact(path)).resolved_process.construction);
  assert.match(v.construction.check[0],/Variable-width/);
  assert.deepEqual(v.construction.printed,{wall_loops:3,nozzle_mm:.4,layer_height_mm:.15,
    first_layer_height_mm:.2,infill_percent:27,pattern:"gyroid",top_mm:0,bottom_mm:.65,
    outer_line_width_mm:.42,inner_line_width_mm:.45});
  assert.equal(sectionSettings({},cfg,code+"; perimeters extrusion width = 0.6mm\n").basis,"check_region");
});

test("real file inspection and source-aware slicing agree on local settings, including exports with no intent",async t=>{
  const {inspectPrintFile}=await import("../dist/safety/print-file.js");
  const file=await setup(t);
  const base={...stock,printer_model:"Bambu Lab P1S",curr_bed_type:"Textured PEI Plate",textured_plate_temp:["55"],
    nozzle_temperature:["220"],nozzle_temperature_initial_layer:["220"],nozzle_diameter:["0.4"],filament_type:["PLA"]};
  const gcode=block(base)+"M140 S55\nM104 S220\n"+moves;
  const flat=await file("export.gcode",gcode);
  const archive={"Metadata/project_settings.config":JSON.stringify(base),"Metadata/plate_1.gcode":gcode};
  const path=await file("localized.3mf",{...archive,"Metadata/model_settings.config":
    '<config><object id="1"><metadata key="wall_loops" value="6"/><metadata key="sparse_infill_density" value="80%"/></object></config>'});
  const plain=await file("stripped.3mf",archive);
  const inspect=async path=>(await inspectPrintFile(path,{model:"p1s",plateIndex:0})).manufacturing_report.resolved_process.construction;
  const expected=await inspect(path);
  assert.equal(expected.basis,"check_region");
  assert.equal(expected.printed,undefined);
  assert.match(expected.check.join(" "),/sparse_infill_density.*wall_loops/);
  assert.equal((await inspect(plain)).printed.wall_loops,2);
  for(const output of [flat,plain])for(const request of [{},{process_intent:JSON.stringify(process)}]){
    const out=await runProcessSlice(path,"orcaslicer",1,request,async()=>({path:output}));
    const report=await analyzeSlicedArtifact(output,{regionalSectionSettings:out.source_regions});
    assert.deepEqual(report.resolved_process.construction,expected);
    if(request.process_intent){
      assert.deepEqual(out.process_plan.verification.construction,expected);
      assert.doesNotMatch(out.process_plan.note??"",/Plate defaults|Local settings include/);
    }
  }
  const malformed=await file("missing.3mf",{...archive,"Metadata/model_settings.config":"<config>"});
  assert.equal((await inspect(malformed)).basis,"check_region");
  assert.match((await analyzeSlicedArtifact(flat)).resolved_process.construction_note,/Standalone G-code/);
  const ordinary=await checkProcess(plain,0,process);
  assert.ok(ordinary.verification.construction.printed);
  assert.doesNotMatch(ordinary.note??"",/Plate defaults|walls at|Local settings include/);
});

test("honour the plate instead of stale project fill and wall defaults even past the direction scan limit",async t=>{
  const file=await setup(t);
  const plate={...stock,wall_loops:"5",sparse_infill_pattern:"gyroid",sparse_infill_density:"60%"};
  const path=await file("large.3mf",{
    "Metadata/project_settings.config":JSON.stringify({...stock,sparse_infill_density:"0%"}),
    "Metadata/plate_1.gcode":block(plate)+moves+("; padding for a large file\n".repeat(1250000))});
  const goals={goals:["gyroid-infill","layer-bond"]};
  const result=await checkProcess(path,0,goals,{wall_loops:"5",sparse_infill_density:"60%"});
  assert.equal(result.verification.effective.wall_loops,"5");
  assert.equal(result.verification.effective.sparse_infill_pattern,"gyroid");
  assert.equal(result.verification.effective.sparse_infill_density,"60%");
  assert.equal(result.verification.directions,undefined);
  const shown=await slicedFileFacts(path);
  assert.equal(shown.settings.wall_loops,5);
  assert.equal(shown.settings.sparse_infill_percent,60);
  assert.equal(result.verification.construction.basis,"check_region");
  assert.doesNotMatch(JSON.stringify(result.verification.limits),/does not have a sparse core/);
  await assert.rejects(checkProcess(path,0,goals,{wall_loops:"2"}),/wall_loops/);
  const opposite=await file("opposite.3mf",{"Metadata/project_settings.config":JSON.stringify(plate),"Metadata/plate_1.gcode":block(stock)+moves});
  await assert.rejects(checkProcess(opposite,0,goals),/Sparse pattern/);
});

test("region checks cover interrupted infill, variable widths, ambiguous layers and optional extra walls",()=>{
  const prusa={perimeters:3,fill_density:"30%",fill_pattern:"grid",layer_height:0.2,first_layer_height:.2,top_solid_layers:3,
    bottom_solid_layers:3,top_solid_min_thickness:0,bottom_solid_min_thickness:0,extrusion_width:.45,extra_perimeters:1};
  for(const override of [{automatic_infill_combination:1},{solid_infill_every_layers:3},{infill_every_layers:2}]){
    assert.equal(sectionSettings({},{...prusa,...override},moves,[]).printed,undefined);
  }
  const extra=sectionSettings({},prusa,moves,[]);
  assert.equal(extra.printed.wall_loops,3);
  assert.match(extra.check.join(" "),/Extra perimeters/);
  const width="; external perimeters extrusion width = 0.80mm\n";
  for(const gcode of [undefined,"; no markers\n",width+moves,width+"; external perimeters extrusion width = 0.42mm\n"+moves])
    assert.equal(sectionSettings({},stock,gcode,[]).printed,undefined);
  for(const override of [{sparse_infill_pattern:"lockedzag",skin_infill_density:"60%",skeleton_infill_density:"10%"},{infill_combination:"true"}])
    assert.equal(sectionSettings({},{...stock,...override},moves,[]).printed,undefined);
});

test("only a complete emitted block supersedes a saved profile, wherever the slicer puts it",async t=>{
  const file=await setup(t);
  for(const start of [true,false]){
    const chosen=block({...stock,layer_height:".19",initial_layer_print_height:".2",
      wall_loops:"4",sparse_infill_density:"65%",sparse_infill_pattern:"gyroid"});
    const body=moves.replace("Z_HEIGHT: 0.4","Z_HEIGHT: 0.39");
    const gcode="; wall_loops = 99\n; sparse_infill_density = 10%\n"+
      (start?chosen:"")+body+("; a sufficiently large middle\n").repeat(12136)+(start?"":chosen);
    const path=await file((start?"first":"last")+".3mf",{"Metadata/project_settings.config":JSON.stringify(stock),"Metadata/plate_1.gcode":gcode});
    const {resolved_process:r}=await analyzeSlicedArtifact(path);
    const facts=await slicedFileFacts(path);
    assert.equal(facts.settings.wall_loops,4);
    assert.equal(facts.settings.sparse_infill_percent,65);
    assert.equal(facts.settings.layer_height_mm,.19);
    assert.equal(r.sparse_infill_pattern,"gyroid");
    assert.equal(r.layer_height_mm,.19);
    assert.equal(r.construction.printed.wall_loops,4);
    const raw=await file((start?"first":"last")+".gcode",gcode);
    assert.deepEqual((await slicedFileFacts(raw)).settings,facts.settings);
  }
});

test("Studio's object snapshot repeats defaults. Compare it with each selected plate, including a flattened export",async t=>{
  const file=await setup(t);
  const cfg={...stock,solid_infill_filament:"0",wall_filament:"0",inner_wall_speed:["80","80","80"]};
  const meta=(k,v)=>'<metadata key="'+k+'" value="'+v+'"/>';
  const local=Object.entries(cfg).map(([k,v])=>meta(k,v)).join("");
  const original=await file("bar.3mf",{
    "Metadata/project_settings.config":JSON.stringify(cfg),
    "Metadata/model_settings.config":'<config><object id="1">'+local+'</object><object id="2">'+meta("layer_height","0.20")+'</object></config>',
    "Metadata/plate_1.gcode":block({...cfg,inner_wall_speed:80})+moves,
    "Metadata/plate_2.gcode":block({...cfg,wall_loops:"4"})+moves,
  });
  const matching=await checkProcess(original,0,process);
  assert.deepEqual(matching.verification.construction.printed?.wall_loops,2);
  assert.doesNotMatch(matching.note??"",/local relative or automatic/);
  const second=(await checkProcess(original,1,process)).verification.construction;
  assert.equal(second.basis,"check_region");
  assert.deepEqual(second.check,["Local settings include wall_loops. Check the loaded region."]);
  for(const [walls,match]of [[2,true],[4,false]]){
    const plate=block({...cfg,wall_loops:walls,inner_wall_speed:80})+moves;
    const path=await file("flat-"+walls+".gcode",plate);
    const sliced=await runProcessSlice(original,"bambustudio",1,{},async()=>({path}));
    const report=await analyzeSlicedArtifact(path,{regionalSectionSettings:sliced.source_regions});
    assert.equal(!!report.resolved_process.construction.printed,match);
  }
  for(const conflict of [meta("wall_loops","3"),meta("layer_height","50%"),meta("wall_loops","")]){
    const path=await file("conflict.3mf",{
      "Metadata/project_settings.config":JSON.stringify(cfg),
      "Metadata/model_settings.config":'<config><object id="1">'+local+'</object><object id="2">'+conflict+'</object></config>',
      "Metadata/plate_1.gcode":block(cfg)+moves});
    const v=await checkProcess(path,0,process);
    assert.equal(v.verification.construction.basis,"check_region");
  }
});

test("the selected melt path, speeds and finish override conflicting profile values",async t=>{
  const file=await setup(t);
  const project={...stock,filament_max_volumetric_speed:["25","40"],inner_wall_speed:["80","80","80"],
    sparse_infill_speed:"80",top_surface_speed:"100",ironing_type:"no ironing",wall_sequence:"inner wall/outer wall"};
  const slice=await file("machine.3mf",{"Metadata/project_settings.config":JSON.stringify(project),
    "Metadata/plate_1.gcode":block({...stock,filament_max_volumetric_speed:"25",inner_wall_speed:115,
      top_surface_speed:78,ironing_type:"top",wall_sequence:"outer wall/inner wall"})+moves,
    "Metadata/plate_2.gcode":block({...stock,filament_max_volumetric_speed:"40;25",inner_wall_speed:"25,29"})+moves});
  for(const [index,flow,speed,issue] of [[0,[25],"115",true],[1,[40,25],"25,29",false]]){
    const v=(await checkProcess(slice,index,{goals:["steady-feed","layer-bond"]})).verification;
    assert.deepEqual(v.effective.filament_max_volumetric_speed,flow);
    assert.deepEqual(v.effective.inner_wall_speed,speed);
    assert.equal(v.limits.some(l=>l.includes("inner_wall_speed")),issue);
    if(index===0){
      assert.equal(v.effective.top_surface_speed,"78");
      assert.equal(v.effective.ironing_type,"top");
      assert.equal(v.effective.wall_sequence,"outer wall/inner wall");
    }
  }
});

test("only complete settings sentinels count, including CRLF and bounded head/tail reads",async()=>{
  const {plateProcess}=await import("../dist/slicer/plate-process.js");
  for(const prusa of [true,false]){
    const ok=block(stock,prusa).replaceAll("\n","\r\n");
    const code="; post step writes "+ok.split("\r\n")[0]+"\r\nG1 X5 E1\r\n"+ok;
    assert.match(plateProcess(Buffer.from(code)).block,/wall_loops = 2/);
    for(const bad of [ok.replace(/\r\n/,"_partial\r\n"),ok.trimEnd()+"_truncated\n",
      "; metadata "+ok,"x".repeat(5242881)+ok.slice(0,44)+" ".repeat(11000000)+ok.slice(44)]){
      assert.equal(plateProcess(bad).block,"");
    }
  }
});

test("no process goal required to notice a silent change. Keep the actual slicer decision and the requested minima separate",async t=>{
  const file=await setup(t);
  const model=await file("probe.stl","solid");
  const path=await file("Prusa.gcode",moves+block({layer_height:"0.20",perimeters:"1",fill_density:"0%",spiral_vase:"1"},true));
  const seen=[];
  const out=await runProcessSlice(model,"prusaslicer",1,{
    layer_height:"0.2",wall_loops_floor:"4",sparse_infill_density_floor:"25%"
  },async()=>{seen.push("run");return {path}});
  assert.deepEqual(seen,["run"]);
  assert.equal(out.path,path);
  assert.equal(out.process_plan,undefined);
  assert.equal(out.slicer_result,undefined);
  const {slicerReport}=await import("../dist/counterpart/sliced-file.js");
  const report=slicerReport(undefined,out.notices);
  assert.equal(report.failed,false);
  assert.match(report.message,/at least 4.*reports 1/i);
  assert.match(report.message,/at least 25%.*reports 0%/i);
  assert.match(report.message,/vase/i);
  assert.doesNotMatch(report.message,/layer.height/i);
  assert.equal((await runProcessSlice(model,"prusaslicer",1,{},async()=>({path}))).notices,undefined);
});

test("a sparse override is checked on the selected plate; enabled support and actual support use are different",async t=>{
  const file=await setup(t);
  const model=await file("probe.stl","solid");
  const cfg={...stock,support_used:"0",enable_support:"1",support_type:"tree(auto)",support_threshold_angle:"45"};
  const path=await file("plates.3mf",{
    "Metadata/project_settings.config":JSON.stringify({...cfg,enable_support:"0"}),
    "Metadata/plate_1.gcode":block(cfg)+moves,
    "Metadata/plate_2.gcode":block({...cfg,sparse_infill_density:"12%",enable_support:0})+moves,
    "Metadata/plate_3.gcode":block({...cfg,support_type:"normal(auto)",support_threshold_angle:25})+moves,
    "Metadata/plate_4.gcode":block({...cfg,support_type:"tree(manual)",support_threshold_angle:15})+moves
  });
  const request={sparse_infill_density:"20%",enable_support:"1",support_type:"tree(auto)",support_threshold_angle:"45"};
  const sliced=(plate,keys=request)=>runProcessSlice(model,"bambustudio",plate,keys,async()=>({path}));
  assert.equal((await sliced(1)).notices,undefined);
  assert.equal((await sliced(1,{...request,sparse_infill_density_floor:"15%"})).notices,undefined);
  const message=async plate=>(await sliced(plate)).notices.map(n=>n.text).join(" ");
  const second=await message(2);
  assert.match(second,/plate 2.*20%.*12%/i);
  assert.match(second,/support.*on.*off/i);
  assert.doesNotMatch(second,/threshold|angle|auto/i);
  const third=await message(3);
  assert.match(third,/tree\(auto\).*normal\(auto\)/);
  assert.match(third,/45°.*25°/);
  assert.doesNotMatch(await message(4),/threshold|angle/i);
  const all=await message(0);
  assert.match(all,/plate 2.*plate 3.*plate 4/i);
  assert.doesNotMatch(all,/plate 1/i);
  await assert.rejects(sliced(2,{enable_support:"1",process_intent:JSON.stringify(process)}),/support.*on.*off/i);
  const clean=await sliced(1,{...request,process_intent:JSON.stringify(process)});
  assert.equal(clean.process_plan.verification.effective.enable_support,"1");
  assert.equal(clean.process_plan.verification.effective.support_type,"tree(auto)");
});

