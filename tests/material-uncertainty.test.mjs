import {test} from "node:test";
import assert from "node:assert/strict";
import {cadMaterials} from "../dist/cad/materials.js";
const request=(test,readings,maxErrors,other={})=>cadMaterials({lab:{action:"observe",test,readings,setup:{...(maxErrors?{maxErrors}:{}),...other}}}).then(r=>r.observation);
function near(x,y){
  assert.ok(Math.abs(x-y)<=1e-11*Math.max(1,Math.abs(y)),x+" vs "+y);
}
test("The metrology input is optional, propagated over all repeats and separate from setup identity",async()=>{
  const setup={process:"Standard, dry",axis:"X",nozzleMm:"0.4",layerMm:"0.2",infillPct:"100",ambientC:"23",
    walls:"2",widthMm:"12",thicknessMm:"1.6",dwellS:"20"};
  const readings="30 1.5\n30 1.52\n30 1.51";
  const a=await request("bend",readings,undefined,setup);
  const b=await request("bend",readings,".002,.02,.02,.02,.1",setup);
  assert.ok(a.reusable&&b.reusable);
  assert.deepEqual(a.setup,b.setup);
  assert.equal(b.setup.maxErrors,undefined);
  assert.equal(a.metrics[2].boundedMin,undefined);
  assert.deepEqual(b.errorSpec.absolute,[.002,.02,.02,.02,.1]);
  const E=(g,d,w,h,L)=>.00980665*g*4*L**3/(w*h**3*d);
  const m=b.metrics[2];
  near(m.boundedMin,E(29.998,1.54,12.02,1.62,49.9));
  near(m.boundedMax,E(30.002,1.48,11.98,1.58,50.1));
  const values=[1.5,1.52,1.51].map(d=>E(30,d,12,1.6,50));
  near(m.sampleSd,Math.sqrt(values.map(v=>(v-m.mean)**2).reduce((a,b)=>a+b)/2));
  const many=await request("bend",Array(4).fill(readings).join("\n"),".002,.02,.02,.02,.1",setup);
  assert.equal(many.metrics[2].boundedMax,m.boundedMax);
  const edge=await request("bend","30 2.49\n30 2.49",".002,.02,.02,.02,.1",setup);
  assert.equal(edge.metrics.length,1);
});
test("Force, density, paired harmonic means, hardness, friction and dwell bounds respect physical limits",async()=>{
  const repeats=(s,n=3)=>Array(n).fill(s).join("\n");
  const get=async (id,r,e,n)=>(await request(id,repeats(r,n),e)).metrics;
  const mat=await cadMaterials({lab:{action:"catalog"}});
  for(const t of mat.tests){
    const f=t.setupFields.find(f=>f.id==="maxErrors");
    assert.ok(f.label.length<=88&&f.label.includes("Optional"));
  }
  const [A]=await get("shore_a","99","2",5);
  assert.equal(A.boundedMax,100);assert.equal(A.boundedMin,97);
  const [D]=await get("shore_d","1","2",5);assert.equal(D.boundedMin,0);
  near((await get("slide","10 1",".1,.2"))[0].boundedMax,1.2/9.9);
  near((await get("tilt","44","1"))[0].boundedMax,1);
  near((await get("density","10.24 40 40 6.4",".001,.03,.03,.02"))[0].boundedMax,10241/(39.97**2*6.38));
  near((await get("dimensions","70 12 1.6 6",".03 .03 .03 .05"))[3].boundedMin,-.05);
  near((await get("force","7.5 2",".1 .03"))[0].boundedMin,1.97);
  near((await get("tension","8 2 12 2",".1 .03 .1 .1"))[1].boundedMax,100*2.03/(11.9*1.9*7.9));
  for(const t of ["engineering","flex"]){
    const [c,d]=await get(t,"30 1.25 .75 1 .95",".001,.1,.02,.03,.05");
    near(c.boundedMin,.97-8/(7/.77+1/1.35));
    near(d.boundedMax,1-8/(7/1.15+1/.73));
  }
  for(const t of ["creep","relaxation"]){
    const obs=await request(t,"0 1 3\n60 2 3\n90 3 3","1 .2 .3");
    near(obs.metrics[1].boundedMax,3.2);
    assert.equal(obs.metrics[0].sampleSd,undefined);
  }
});
test("Malformed, all-zero and physically ambiguous limits are actionable",async()=>{
  for(const e of ["1","0,0","-.01,.1","0, x",".1,100,","NaN .1"])
    await assert.rejects(request("slide","1 1\n1 1\n1 1",e),/error|limits/i);
  await assert.rejects(request("slide","1 1\n1 1\n1 1","1 1"),/reaches zero/);
  await assert.rejects(request("tilt","89\n89\n89","1"),/90/);
  await assert.rejects(request("flex","5 1 1 2.5 2\n5 1 1 2.5 2",".1 .1 .1 .1 .1"),/lower matched load/);
});


test("uncertain controls are disclosed and never imply an exact zero-width error interval",async()=>{
  for(const [id,line,limits,pattern] of [
    ["force","2 10\n2 10","1 0",/travel ±1 mm/],
    ["creep","0 1 5\n30 1 5\n60 1 5","5 0 1",/time ±5 s, load ±1 N/],
    ["relaxation","0 1 5\n30 1 5\n60 1 5","5 0 1",/travel ±1 mm/],
    ["engineering",Array(3).fill("30 1.2 1.3 1.5 1.2").join("\n"),".2 0 0 0 0",/mass ±0.2 g/],
  ]){
    const response=await request(id,line,limits);
    assert.match(response.summary,pattern);
    assert.match(response.limits,/effect on the response is unknown/);
    assert.doesNotMatch(response.summary,/with error/);
    assert.ok(response.metrics.every(m=>m.boundedMin===undefined&&m.boundedMax===undefined));
  }
  const both=await request("force","2 10\n2 10","1 .3");
  near(both.metrics[0].boundedMax,10.3);
  assert.match(both.limits,/travel ±1/);
});
