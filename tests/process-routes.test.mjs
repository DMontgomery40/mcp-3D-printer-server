import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {prusaProcess,prusaPlain} from "../dist/slicer/prusa-process.js";
import {applyPlan} from "../dist/slicer/process-plan.js";
import {checkProcess} from "../dist/slicer/verify-process.js";

const plan=(goal,settings={})=>JSON.stringify({goals:[goal],...settings});
function directory(t){
  const dir=mkdtempSync(join(tmpdir(),"cp-process-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return (name,body)=>{const path=join(dir,name);writeFileSync(path,body);return path;};
}

test("Translate bed angles separately. Studio uses a relative sweep, Orca can keep infill, Prusa uses fill angle",()=>{
  for(const [desired,studio,prusa] of [[0,"45","45"],[17,"62","62"],[135,"0","0"]]){
    const process_intent=plan("smooth-top",{direction_deg:desired});
    const cfg={infill_direction:"45"};
    assert.equal(applyPlan(cfg,process_intent,true,{}).ironing_direction,studio);
    const orca=applyPlan(cfg,process_intent,false,{});
    assert.equal(orca.ironing_angle_fixed,"1");
    assert.equal(orca.ironing_angle,String(desired));
    assert.equal(orca.infill_direction,"45");
    assert.equal(orca.ironing_direction,undefined);
    const pr=prusaProcess({process_intent},[]);
    assert.deepEqual(pr,["--ironing","--ironing-type","top","--fill-angle",prusa]);
  }
});
test("A Prusa profile can override speeds and walls, and the second loaded preset takes precedence",t=>{
  const write=directory(t);
  const p=write("large.ini","perimeters = 6\nfill_density = 45%\nexternal_perimeter_speed = 50%\nperimeter_speed = 46\nbinary_gcode = 1\nnozzle_diameter = 0.4\nfilament_type = PLA\n");
  const f=write("material.ini","perimeter_speed = 100\nfilament_type = PA\nbinary_gcode = 0\n");
  const planFor=(goal,files,other={})=>prusaProcess({process_intent:plan(goal),...other},files);
  const q=planFor("shell-strength",[p],{sparse_infill_density_floor:"25%"});
  assert.deepEqual(q,["--perimeters","6","--fill-density","45%"]);
  assert.deepEqual(planFor("shell-strength",[p],{wall_loops:"2"}),["--perimeters","2"]);
  assert.deepEqual(planFor("even-sheen",[p]),[]);
  assert.deepEqual(planFor("even-sheen",[p,f]),["--external-perimeter-speed","45"]);
  assert.deepEqual(prusaPlain([p]),["--no-binary-gcode"]);
  assert.deepEqual(prusaPlain([p,f]),[]);
  const trial={process_intent:plan("smooth-highest",{trial:"flat-60"})};
  assert.ok(prusaProcess(trial,[p]).includes("30%"));
  assert.throws(()=>prusaProcess(trial,[p,f]),/PLA/);
  assert.throws(()=>planFor("optical-mix",[p]),/Studio/);
  assert.throws(()=>planFor("clear-through",[p],{sparse_infill_density:"20%"}),/100%/);
  assert.throws(()=>planFor("smooth-top",[p],{enable_support:"1"}),/Support/);
  assert.deepEqual(planFor("curl-control",[p]),["--brim-type","outer_only","--brim-width","5"]);
  const clear=planFor("clear-through",[p]);
  assert.equal(clear[clear.indexOf("--fill-density")+1],"100%");
  for(const face of ["top","bottom"]){
    assert.equal(clear[clear.indexOf("--"+face+"-solid-layers")+1],"1");
    assert.equal(clear[clear.indexOf("--"+face+"-solid-min-thickness")+1],"0");
  }
});
test("Verification uses actual Prusa G-code and surfaces the infill-angle tradeoff",async t=>{
  const write=directory(t);
  const text="M83\nG1 X0 Y0\n;TYPE:Ironing\nG1 X10 Y3.057 E.05\n;TYPE:Internal infill\nG1 X11 Y15 E1\n;TYPE:Solid infill\nG1 X31 Y15 E1\n"+
    "; prusaslicer_config = begin\n; filament_type = PLA\n; fill_density = 100%\n; fill_angle = 62\n; custom_note = xyz\n; prusaslicer_config = end\n";
  const file=write("part.gcode",text),goals=["smooth-highest"];
  const {verification:r}=await checkProcess(file,0,{goals,direction_deg:17});
  assert.equal(r.directions.Ironing.stroke_deg,17);
  assert.equal(r.effective.fill_angle,"62");
  assert.equal(r.effective.custom_note,undefined);
  assert.ok(r.limits.some(s=>s.includes("infill angle")));
  await assert.rejects(checkProcess(file,0,{goals,direction_deg:67}),/differed/);
  assert.match((await checkProcess(file,0,{goals:["clear-through"]})).verification.limits.join(" "),/aligned/);
});

