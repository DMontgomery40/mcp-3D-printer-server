import {test} from "node:test";
import assert from "node:assert/strict";
import {inspectSection,validatedProbe,probeProgram} from "../dist/slicer/section-probe.js";
import {readDeposition} from "../dist/slicer/deposition.js";
import JSZip from "jszip";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";

const diameter=1.75,area=Math.PI*diameter**2/4;
const f=v=>(v/area).toFixed(10);
const close=(a,b,eps=1e-5)=>assert.ok(Math.abs(a-b)<eps,JSON.stringify({a,b,eps}));
const stock=(tool,e)=>({tool,grade:"Specimen "+tool,modulus_mpa:[e,e],source:"Synthetic uniform roads"});
const request={window_mm:[10,1,60,13],axis:"x",fixture:"clamp_min",force_n:.1,materials:[stock(0,2000)]};
// 70 × 12 × 2 mm, four half-mm layers. First/last 10 mm outside the span.
function roads(tool=[0,0,0,0],abs=false,rotated=false) {
  let program="; filament_diameter = 1.75,1.75\nG90\n"+(abs?"M82":"M83")+"\n";
  const point=(x,y)=>rotated?"X"+y+" Y"+x:"X"+x+" Y"+y;
  for(let i=0;i<4;i++){
    program+="; CHANGE_LAYER\n; Z_HEIGHT: "+(.5+i*.5)+"\n; LAYER_HEIGHT: .5\n; OBJECT_ID: 7\nT"+tool[i]+"\n; FEATURE: Inner wall\nG92 E0\n";
    for(let j=1;j<=12;j++){
      program+="G0 "+point(0,j+.5)+"\nG1 "+point(70,j+.5)+" E"+f(35*(abs?j:1))+"\n";
    }
    program+="; FEATURE: Prime tower\nG1 "+point(1,1)+" E"+f(2000)+"\n";
  }
  return program;
}
test("volume, direction, second moment and displacement agree with a uniform member at either clamp end",async()=>{
  for(const absolute of [false,true])for(const rotated of [false,true]){
    const q={...request,...(rotated?{window_mm:[1,10,13,60],axis:"y",fixture:"clamp_max"}:{})};
    const data=probeProgram(roads(undefined,absolute,rotated),[diameter],await validatedProbe(q));
    assert.equal(data.status,"screen");
    assert.deepEqual(data.objects[0].tool_volume_mm3,{0:1680});
    assert.equal(data.tools[0].volume_mm3,1200);
    assert.equal(data.tools[0].mean_direction_cosine_squared,1);
    assert.deepEqual(data.area_mm2,[24,24]);
    assert.deepEqual(data.second_moment_mm4,[8,8]);
    close(data.travel_mm[0],.1*50**3/(3*2000*8));
    assert.equal(data.scenarios[0].bin_sensitivity,0);
  }
});
test("sandwich skins carry more moment than equal volume in the middle",()=>{
  const q={...request,fixture:"three_point",materials:[stock(0,1000),stock(1,5000)]};
  const stiff=probeProgram(roads([1,0,0,1]),[diameter,diameter],q);
  const soft=probeProgram(roads([0,1,1,0]),[diameter,diameter],q);
  close(stiff.travel_mm[0],.1*50**3/(48*(5000*7+1000)));
  close(soft.travel_mm[0],.1*50**3/(48*(1000*7+5000)));
  assert.deepEqual(stiff.tools.map(r=>r.volume_mm3),[600,600]);
  close(soft.travel_mm[0]/stiff.travel_mm[0],3);
  const half=probeProgram(roads([0,0,1,1]),[diameter,diameter],q);
  close(half.scenarios[0].neutral_z_mm[1],(1000*.5+5000*1.5)/6000);
});
test("unknowns, empty stations, multiple object labels, missing tools, extrusion modes and finite travel", async()=>{
  const no=code=>assert.equal(probeProgram(code,[diameter,diameter],request).status,"unavailable");
  no(roads().replaceAll("X70 ","X55 "));
  const virtual=roads().replaceAll("T0","T1000");
  assert.deepEqual(probeProgram(virtual,[diameter],request).area_mm2,[24,24]);
  assert.throws(()=>probeProgram(virtual,[diameter,diameter],request),/tool/);
  assert.throws(()=>probeProgram(roads().replaceAll("T0","T7"),[diameter],request),/tool/);
  no(roads([0,1,0,1]));
  no(roads().replace("Inner wall","Mystery extruder mode"));
  no(roads()+roads().replaceAll("OBJECT_ID: 7","OBJECT_ID: 8"));
  const deep=probeProgram(roads(),[diameter],{...request,force_n:25});
  assert.equal(deep.status,"sensitivity_only");assert.equal(deep.travel_mm,undefined);
  for(const input of [{window_mm:[1,2,3,4]},{...request,window_mm:[0,0,1,20]},
    {force_n:4},{...request,materials:[stock(0,2),stock(0,1)]},{...request,materials:[{...stock(0,2),modulus_mpa:[2,1]}]}])
    await assert.rejects(validatedProbe(input));
  assert.throws(()=>probeProgram("M200 D1.75\n"+roads(),[diameter],request),/millimetre/);
});
test("tagged Prusa-style text, full-circle tangent resolution, flow and relative XY",()=>{
  const g="M83\n;LAYER_CHANGE\n;Z:0.2\n;HEIGHT:0.2\n;TYPE:External perimeter\nG1 X10 Y10\nM221 S50\nG91\nG1 X20 E"+f(10)+"\nG90\nG3 X30 Y10 I-1 J0 E"+f(2);
  const {objects,arcs}=probeProgram(g,[diameter],{});
  assert.equal(arcs,1);close(objects[0].tool_volume_mm3[0],6);
  close(objects[0].path_bounds_mm[4],11,.01);
  assert.throws(()=>readDeposition(g.replace("I-1 J0","R1"),[diameter],()=>{}),/arc/);
});
test("inspection binds the selected plate, preserves the bytes and detects unreadable or untagged input",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"counterpart-section-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const z=new JSZip();
  z.file("Metadata/plate_1.gcode","G0 X0");
  z.file("Metadata/plate_2.gcode",roads());
  z.file("Metadata/project_settings.config",JSON.stringify({filament_diameter:["1.75"]}));
  const p=join(dir,'pair.3mf');
  await writeFile(p,await z.generateAsync({type:'nodebuffer'}));
  assert.equal((await inspectSection(p,0,request)).status,"unavailable");
  const good=await inspectSection(p,1,request);
  assert.equal(good.status,"screen");assert.equal(good.gcode_sha256.length,64);
  const raw=join(dir,'plate.gcode');
  await writeFile(raw,roads());
  assert.equal((await inspectSection(raw,0,{})).gcode_sha256,good.gcode_sha256);
});


test("Virtual calibration keeps the last actual feed, unload requires reselection",()=>{
  const program=roads([1,1,1,1]).replaceAll("T1\n","T1\nT1000\nT1100\nT1001\n");
  const q={...request,materials:[...request.materials,stock(1,2000)]};
  const v=probeProgram(program,[1.75,1.75],q);
  assert.equal(v.status,"screen");
  assert.equal(v.inputs.length,1);
  assert.deepEqual(v.objects[0].tool_volume_mm3,{1:1680});
  assert.throws(()=>probeProgram(program.replace("T1000","T65535"),[1.75,1.75],q),/tool/);
  const missing=probeProgram(program,[1.75,1.75],request);
  assert.equal(missing.status,"unavailable");assert.deepEqual(missing.missing_tools,[1]);
});
test("Unsupported geometry or missing feature tags withhold a deflection range",()=>{
  const flag=(s,re,q=request)=>{
    const r=probeProgram(s,[diameter,diameter],q);
    assert.equal(r.status,"sensitivity_only");
    assert.equal(r.travel_mm,undefined);
    assert.ok(r.flags.some(f=>re.test(f)),JSON.stringify(r.flags));
  };
  flag(roads().replaceAll("; OBJECT_ID: 7",""),/object label/);
  flag(roads().replace("Z_HEIGHT: 0.5","Z_HEIGHT: 4.5"),/height band/);
  flag(roads().replaceAll("Y12.5","Y14.5"),/wider/,request);
  flag(roads().replaceAll("Y8.5","Y10.5"),/lateral gap/);
  flag(roads().replace(/X70 Y([\d.]+)/g,(_,y)=>"X70 Y"+(+y+22)),
    /centerline/,{...request,window_mm:[10,0,60,40]});
  flag(roads().replace("; FEATURE: Inner wall",""),/without a feature/);
  flag(roads([0,1,1,0]),/stiffness contrast/,{...request,materials:[stock(0,2000),stock(1,30)]});
  const tagged=roads().replaceAll("Inner wall","Sparse infill");
  assert.equal(probeProgram(tagged,[diameter],request).status,"screen");
  flag(tagged.replaceAll(" E"+f(35)+"\n"," E"+f(17.5)+"\n"),/Sparse/);
  assert.throws(()=>probeProgram(roads().replaceAll("Inner wall","WALL-INNER"),[diameter],request),/Cura/);
});
test("Coarse and fine integration share a boundary at the central load for odd spans",()=>{
  for (const length of [4,5,6,10,14,15,43,50,54]) {
    const r=probeProgram(roads(),[diameter],{...request,fixture:"three_point",window_mm:[10,1,10+length,13]});
    assert.equal(r.scenarios[0].bin_sensitivity,0);
    close(r.scenarios[0].travel_mm,.1*length**3/(48*2000*8),1e-7);
  }
});
test("Analysis reports an unreadable plate without discarding the slice result",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"counterpart-section-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const archive=join(dir,"test.3mf");
  await writeFile(archive,Buffer.from("not an archive"));
  assert.equal((await inspectSection(archive,0,{})).status,"unavailable");
  const z=new JSZip();
  z.file("Metadata/project_settings.config","{");
  z.file("Metadata/plate_1.gcode",roads());
  await writeFile(archive,await z.generateAsync({type:"nodebuffer"}));
  assert.equal((await inspectSection(archive,0,request)).status,"unavailable");
});
// First perimeter excerpts of two real 70 × 12 × 1.6 mm strips. Body order is
// reversed across exporters. The model/copy pair survives that difference.
test("PrusaSlicer 2.9.4 and OrcaSlicer 2.5.5 identify individual models and instances",()=>{
  const prusa="M82\n;LAYER_CHANGE\n;Z:0.2\n;HEIGHT:0.2\n"+
   "; printing object Strip1 id:0 copy 0\nG92 E0\nG1 X85.331 Y110.212 F7800\nG1 E2 F2400\n;TYPE:Perimeter\n;WIDTH:0.399999\nG1 F1800\nG1 X85.296 Y110.332 E2.00371\nG1 X84.872 Y111.092 E2.02955\n; stop printing object Strip1 id:0 copy 0\n"+
   "; printing object Strip2 id:1 copy 0\nG92 E0\nG1 X85.331 Y138.212 F7800\nG1 E2 F2400\n;TYPE:Perimeter\n;WIDTH:0.399999\nG1 F1800\nG1 X85.296 Y138.332 E2.00371\nG1 X84.967 Y138.958 E2.02471\n; stop printing object Strip2 id:1 copy 0\n";
  const orca="M83\n;LAYER_CHANGE\n;Z:0.2\n;HEIGHT:0.2\nG92 E0\n"+
   "; printing object Strip2 id:1 copy 0\nM204 S10000\nG1 E-.8 F1800\nG1 X85.756 Y104.906 Z.6 F7200\nG1 X144.346 Y142.346 Z.6\nG1 Z.2\nG1 E.8 F1800\nM204 S300\n;TYPE:Inner wall\n;WIDTH:0.449999\nG1 F1473.915\nG1 X75.654 Y142.346 E2.32517\nG1 X75.654 Y131.654 E.36194\n"+
   "; printing object Strip1 id:0 copy 0\nM204 S10000\nG1 E-.8 F1800\nG1 X82.876 Y138.599 Z.6 F7200\nG1 X144.346 Y114.346 Z.6\nG1 Z.2\nG1 E.8 F1800\nM204 S300\n;TYPE:Inner wall\n;WIDTH:0.449999\nG1 F1473.915\nG1 X75.654 Y114.346 E2.32517\nG1 X75.654 Y103.654 E.36194\n";
  for(const [g,first,feed] of [[prusa,0,.02955],[orca,1,2.32517+.36194]]){
    const r=probeProgram(g,[diameter],{});
    assert.equal(r.object_count,2);
    assert.deepEqual(r.instance_labels[0],{model:first,copy:0});
    close(r.objects[0].tool_volume_mm3[0],feed*area);
    assert.equal(r.untagged_moves,0);
  }
  const one=roads().replaceAll("OBJECT_ID: 7","printing object Strip1 id:0 copy 0");
  const two=one+one.replaceAll("copy 0","copy 1");
  assert.equal(probeProgram(two,[diameter],request).status,"unavailable");
  assert.equal(probeProgram(two,[diameter],{...request,object_id:1}).status,"screen");
  const cut=probeProgram(orca,[diameter],{...request,window_mm:[75.5,112,130,116]});
  assert.ok(cut.flags.some(s=>s.includes("cuts a road")));
});
test("Road orientation changes bending stiffness only with measured directional input",async()=>{
  const road_axes={across_over_along:.5,shear_over_along:.25,nu12:.2};
  const q={...request,materials:[{...stock(0,2000),road_axes}]};
  const r=probeProgram(roads(),[diameter],await validatedProbe(q));
  // A dense perpendicular path at each station is needed for the transverse check.
  const longitudinal=probeProgram(roads(),[diameter],request);
  assert.equal(r.travel_mm[0],longitudinal.travel_mm[0]);
  const cross=[];
  for(let i=0;i<4;i++){
    cross.push("; CHANGE_LAYER","; Z_HEIGHT: "+(.5+i*.5),"; LAYER_HEIGHT: .5","; OBJECT_ID: 7","T0","; FEATURE: Inner wall");
    for(let k=0;k<208;k++){
      const x=9.75+(k+.5)*52/208;
      cross.push("G0 X"+x+" Y1","G1 X"+x+" Y13 E"+f(.5*12*.25));
    }
  }
  const g="M83\n"+cross.join("\n");
  const iso=probeProgram(g,[diameter],request),ortho=probeProgram(g,[diameter],q);
  close(ortho.scenarios[0].travel_mm,iso.scenarios[0].travel_mm*2);
  assert.deepEqual(ortho.second_moment_mm4,iso.second_moment_mm4);
  await assert.rejects(validatedProbe({...q,materials:[{...q.materials[0],road_axes:{...road_axes,nu12:2}}]}),/Unstable/);
});
