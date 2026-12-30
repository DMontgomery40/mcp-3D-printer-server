import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {cadMaterials} from "../dist/cad/materials.js";

const readings="12.1 32.05 52 5.8 15.75 25.7\n12.12 32.07 52.02 5.82 15.77 25.72";
const setup={layerMm:"0.2",nozzleMm:"0.4",ambientC:"23",axis:"X",walls:"2",infillPct:"100",process:"Standard, dry, XY compensation off",maxErrors:"0.02,0.03"};
const measure=(gauge,r=readings,s=setup)=>cadMaterials({lab:{action:"observe",test:"gauge",readings:r,setup:s,...(gauge?{gauge}:{})}});
const near=(x,y)=>assert.ok(Math.abs(x-y)<1e-6,String(x)+" vs "+y);
const q={feature:"opening",target_mm:20,allowed_error_mm:.05};
test("Independent inside and outside response, held-out middle and tolerance window",async()=>{
  const {observation:a,prediction:p}=await measure(q);
  assert.equal(a.reusable,true);
  assert.ok(a.summary.length<1000&&!a.summary.includes("e-15"));
  assert.equal(p.middle_check.residual_mm,0);
  near(p.endpoint_scale,.995);
  near(p.endpoint_offset_mm,-.16);
  near(p.drawing_mm,(20+.16)/.995);
  near(p.finished_mm,20);
  assert.deepEqual(p.finished_range_mm,[19.96,20.04]);
  assert.equal(p.decision.status,"within_interpolated_inputs");
  near(p.decision.drawing_window_mm[0],(20+.16-.01)/.995);
  near(p.decision.drawing_window_mm[1],(20+.16+.01)/.995);
  const v=(await measure({feature:"outside",drawing_mm:20})).prediction;
  near(v.finished_mm,20*.9975+.14);
  const reject=(await measure({...q,allowed_error_mm:.02})).prediction;
  assert.equal(reject.decision.status,"no_common_window");
  assert.equal(reject.decision.drawing_window_mm,undefined);
});
test("Check a non-affine middle, extrapolation, overlapping repeats and column mixups",async()=>{
  const curved=readings.replace("15.75","15.45").replace("15.77","15.47");
  const {prediction:p}=await measure(q,curved);
  near(p.middle_check.residual_mm,-.3);
  assert.equal(p.middle_check.overlaps_chord,false);
  assert.ok(p.decision.verify_at_target);
  near(p.drawing_mm,16+10*(20-15.46)/(25.71-15.46));
  for(const x of [{target_mm:26.8},{drawing_mm:5.99}]){
    const m=(await measure({feature:"opening",...x})).prediction;
    assert.equal(m.status,"outside");
    assert.equal(m.drawing_change_mm,undefined);
  }
  const overlap=await measure(q,readings,{...setup,maxErrors:".01 5"});
  assert.equal(overlap.prediction.status,"overlap");
  await assert.rejects(measure({...q,drawing_mm:1}),/either/);
  await assert.rejects(measure(q,readings.replace("12.1 ","32.3 ")),/outside widths/);
  await assert.rejects(measure(q,readings,{...setup,axis:"Z"}),/Width axis/);
  const opts=(await measure(q,readings,{axis:"Y"})).observation;
  assert.equal(opts.reusable,false);
});
test("Only exact printer-pass conditions use the saved gauge, including error limits",async t=>{
  const root=mkdtempSync(join(tmpdir(),"cad-gauge-")),file=join(root,"saved.json");
  const vars=["COUNTERPART_PASS_STOCK","COUNTERPART_DESIGN_PASS"],values=vars.map(k=>process.env[k]);
  t.after(()=>{vars.forEach((k,i)=>{if(values[i]==null)delete process.env[k];else process.env[k]=values[i]});
    rmSync(root,{force:true,recursive:true});});
  const {observation}=await measure();
  const record={...observation,source:"shop calipers",conditions:"room",recordId:"saved",test:"gauge"};
  const save=d=>writeFileSync(file,JSON.stringify({version:1,printer:{tools:[{slot:5,diameterMm:d}],
    loaded:[{slot:5,name:"Bambu ASA",material:"ASA",observations:[record]}]}}));
  save(.4);process.env.COUNTERPART_PASS_STOCK=file;process.env.COUNTERPART_DESIGN_PASS="question";
  const s={test:"gauge",setup:observation.setup,conditions:"room",gauge:q,detail:true,location:"loaded"};
  const get=async extra=>(await cadMaterials({stock:{...s,...extra}})).candidates;
  assert.deepEqual(await get({setup:{...s.setup,axis:"Y"}}),[]);
  assert.deepEqual(await get({conditions:"hot"}),[]);
  const standard=await get({setup:{...s.setup,layerMm:"0.20",nozzleMm:".40",process:"Standard,  dry, XY compensation off"}});
  assert.equal(standard[0].observations[0].test,"gauge");
  assert.deepEqual(await get({setup:{...s.setup,extra:"unrecognized"}}),[]);
  assert.deepEqual(await get({setup:{...s.setup,layerMm:"0.21"}}),[]);
  await assert.rejects(get({setup:{...s.setup,layerMm:"2e-1"}}),/Check layerMm/);
  await assert.rejects(get({detail:false}),/gauge estimate/);
  const a=(await get({}))[0].observations[0];
  assert.deepEqual(a.prediction.finished_range_mm,[19.96,20.04]);
  save(.6);
  assert.deepEqual((await get({}))[0].observations,[]);
});

test("a tolerance window may intersect an endpoint even if the target misses the endpoint mean",async()=>{
  for(const [target_mm,endpoint] of [[5.8,6],[25.75,26]]){
    const resp=(await measure({feature:"opening",target_mm,allowed_error_mm:.2})).prediction;
    assert.equal(resp.decision.status,"within_interpolated_inputs");
    near(resp.drawing_mm,endpoint);
    assert.ok(resp.finished_range_mm.every(x=>Math.abs(x-target_mm)<=.2));
  }
  assert.equal((await measure({feature:"opening",target_mm:5.8})).prediction.status,"outside");
});
