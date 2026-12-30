import test from "node:test";
import assert from "node:assert/strict";
import {writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {trackedMkdtempSync} from "./support/temp.mjs";
import {cadMaterials as run} from "../dist/cad/materials.js";
const setup={nozzleMm:".4",layerMm:".2",walls:"2",infillPct:"20",axis:"X",ambientC:"23",process:"Dry, profile A2",
  dwellS:"3",loadUnit:"N",loadHistory:"Same dead weight",widthMm:"12",thicknessMm:"3.2",interior:"gyroid",shell:"two 0.45 mm walls, 4 top and 4 bottom layers",fixture:"R5 rollers and loading rod"};
const limits="0.01 0.002 0.0002";
const synthetic=(load=1,F=1,EI=60000,kGA=500,C=.01)=>[40,64,96,128].flatMap(L=>
  Array(2).fill([L,load,(F*L**3/(48*EI)+F*L/(4*kGA)+C).toFixed(9)].join(" "))).join("\n");
const read=async(readings,params=setup,errors=limits)=>(await run({lab:{test:"section",action:"observe",
  readings,setup:{...params,...(errors?{maxErrors:errors}:{})}}})).observation;

test("matched span series separates stiffness, shear and constant contact motion only when resolved",async()=>{
  const a=await read(synthetic());
  assert.equal(a.reusable,true);
  assert.equal(a.metrics.length,6);
  assert.deepEqual(a.metrics.slice(4).map(m=>m.unit),["N·mm²","N"]);
  for(const [v,b] of [[60000,a.metrics[4]],[500,a.metrics[5]]]){
    assert.ok(b.min<v && b.max>v && b.max<1.1*v);
  }
  const moreOffset=await read(synthetic(1,1,60000,500,.03));
  assert.deepEqual(moreOffset.metrics.slice(4).map(m=>Math.round(m.mean)),a.metrics.slice(4).map(m=>Math.round(m.mean)));
  const masses=await read(synthetic(40,.392266,40000,300),{...setup,loadUnit:"g"},"0.01 0.005 0.0001");
  assert.ok(masses.metrics[4].min<40000&&masses.metrics[4].max>40000);
  assert.ok(masses.metrics[5].min<300&&masses.metrics[5].max>300);
  assert.match(masses.regime,/40 g/);
  assert.equal((await read(synthetic(),setup,"0.1 0.1 0.05")).metrics.length,5);
  assert.equal((await read(synthetic(),setup,"")).metrics.length,4);
  assert.match((await read(synthetic(),setup,".1 .1 .06")).summary,/resolution/);
  const {interior,...undeclared}=setup;
  assert.equal((await read(synthetic(),undeclared)).reusable,false);
  const incompatible=await read([40,64,96,128].flatMap(L=>Array(2).fill(L+" 1 "+(L===96?".5":".1"))).join("\n"));
  assert.equal(incompatible.metrics.length,4);
  assert.match(incompatible.summary,/No common/);
});

test("a single span preserves actual travel and scope, never silently averages different configurations",async()=>{
  const a=await read("96 1 .3\n96 1 .4");
  assert.equal(a.metrics.length,1);
  assert.equal(a.metrics[0].mean,.35);
  assert.equal(a.metrics[0].boundedMax,.4002);
  for (const x of ["96 1 .3\n96 .9 .4","96 1 .3\n97 1 .4","96 1 6\n96 1 .4","151 1 .1\n151 1 .1"])
    await assert.rejects(read(x));
  const bar=await run({lab:{action:"model",test:"section"}});
  assert.deepEqual(bar.process,{enableSupport:false});
  const b=Buffer.from(bar.model.base64,"base64");
  const axes=[[],[],[]];
  for(let i=84;i<b.length;i+=50)for(let k=0;k<3;k++)for(let j=0;j<3;j++)axes[j].push(b.readFloatLE(i+12+k*12+j*4));
  assert.deepEqual(axes.map(a=>[Math.min(...a),+Math.max(...a).toFixed(3)]),[[0,160],[0,12],[0,3.2]]);
});

test("setup, printer tooling and span/load regime are required to reuse measured travel",async t=>{
  const dir=trackedMkdtempSync(join(tmpdir(),"span-tests-")),file=join(dir,"pass-stock.json");
  for(const [k,v] of Object.entries({COUNTERPART_PASS_STOCK:file,COUNTERPART_DESIGN_PASS:"question"})){
    const old=process.env[k];
    t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});
    process.env[k]=v;
  }
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const observation=await read(synthetic());
  const save=diameterMm=>writeFileSync(file,JSON.stringify({version:1,printer:{tools:[{slot:5,diameterMm}],
    loaded:[{slot:5,name:"Bambu ASA",material:"ASA",observations:[{...observation,recordId:"one",conditions:"indoors"}]}]}}));
  save(.4);
  const filter={test:"section",setup,conditions:"indoors",location:"loaded",detail:true};
  const find=async extra=>(await run({stock:{...filter,...extra}})).candidates[0];
  const listed=await find({});
  assert.equal(listed.observations.length,0);
  const regime=listed.setups[0].regime;
  assert.equal((await find({regime})).observations[0].metrics.length,6);
  assert.equal(await find({regime:"Centre load 3 N"}),undefined);
  assert.equal(await find({regime,setup:{...setup,interior:"lines"}}),undefined);
  assert.equal(await find({regime,setup:{...setup,thicknessMm:"3.1"}}),undefined);
  save(.6);
  assert.equal((await find({regime})).observations.length,0);
});


test("reset loads enclose true coefficients across all error signs, including legacy setups",async()=>{
  const {loadHistory,...legacy}=setup;
  for(let mask=0;mask<16;mask++){
    const rows=[40,64,96,128].flatMap((L,j)=>{
      const F=mask>>j&1 ? 1.02 : .98;
      return Array(2).fill(L+" 1 "+(F*(L**3/(48*60000)+L/(4*150)+.01)).toFixed(10));
    }).join("\n");
    for(const params of [legacy,{...legacy,loadHistory:"Reset each time"}]){
      const obs=await read(rows,params,".01 .02 .0001");
      assert.match(obs.limits,/vary/);
      assert.equal(obs.metrics.length,6);
      for(const [metric,val] of [[obs.metrics[4],60000],[obs.metrics[5],150]]){
        assert.ok(metric.min<=val && metric.max>=val);
        assert.ok(Math.abs(1/metric.mean-(1/metric.min+1/metric.max)/2)<1e-12);
      }
    }
  }
  for(const thicknessMm of ["2.8","3.6"]){
    assert.equal((await read(synthetic(),{...setup,thicknessMm})).reusable,true);
  }
  const near=await read("40 1 .04\n40 1 .04\n40.2 1 .04\n40.2 1 .04\n96 1 .40\n96 1 .40\n128 1 .8\n128 1 .8",setup,".15 .01 .001");
  assert.equal(near.metrics.length,4);
  assert.match(near.summary,/overlap/);
});

test("standalone inventory can carry complete observations and return load-scoped EI/kGA to beam",async()=>{
  const observation=await read(synthetic());
  const record={...observation,recordId:"lab1",conditions:"bench A",source:"force gauge",recordedAt:"2026-12-28T02:12:01Z"};
  const match={conditions:record.conditions,test:"section",setup,regime:record.regime};
  const spool={name:"composite batch A",observations:[record]};
  const inventory={sparesOnHand:[spool],match};
  const r=await run({inventory});
  const section=r.candidates[0].observations[0].measured_section;
  assert.ok(section.ei_n_mm2[0]<60000 && section.ei_n_mm2[1]>60000);
  assert.ok(section.kga_n[0]<500 && section.kga_n[1]>500);
  assert.equal(section.test.record_id,record.recordId);
  assert.deepEqual(section.test.spans_mm,[40,64,96,128]);
  const beam={measured_section:section,grade:spool.name,axis:"xy",span_mm:96,width_mm:12,thickness_mm:3.2,force_n:1,fixture:"three_point"};
  const y=await run({beam});
  const ideal=96**3/(48*60000)+96/(4*500);
  assert.ok(y.travel_mm[0]<ideal&&y.travel_mm[1]>ideal);
  const between=await run({beam:{...beam,span_mm:90,force_n:.5}});
  assert.equal(between.method,"section_interpolation");
  assert.ok(between.travel_mm[0]>0 && between.travel_mm[1]<y.travel_mm[1]);
  for(const patch of [{span_mm:132},{force_n:1.01},{fixture:"cantilever"}]){
    assert.equal((await run({beam:{...beam,...patch}})).status,"unknown");
  }
  assert.equal((await run({inventory:{...inventory,match:{...match,regime:"other"}}})).candidates.length,0);
});

test("local matched observations take priority at the exact load and span only",async t=>{
  const dir=trackedMkdtempSync(join(tmpdir(),"bar-match-")),file=join(dir,"pass-stock.json");
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  for(const [k,v] of Object.entries({COUNTERPART_PASS_STOCK:file,COUNTERPART_DESIGN_PASS:"design"})){
    const old=process.env[k];
    t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});
    process.env[k]=v;
  }
  const params={...setup,moisture:"Dry",treatment:"As printed"};
  const record={...await read("96 1 .31\n96 1 .32",params),source:"micrometer",recordId:"one",conditions:"shelf"};
  const save=(diameterMm,observations=[record])=>writeFileSync(file,JSON.stringify({version:1,printer:{
    tools:[{diameterMm,slot:7}],loaded:[{name:"Bambu ASA",material:"ASA",slot:7,observations}]}}));
  save(.4);
  const calibration={index:0,location:"loaded",setup:params,conditions:"shelf",regime:record.regime};
  const beam={calibration,grade:"Bambu ASA",exposure:"dry",treatment:"as_printed",axis:"xy",span_mm:96,
    width_mm:12,thickness_mm:3.2,force_n:1,fixture:"three_point",travel_limit_mm:.315};
  const actual=await run({beam});
  assert.equal(actual.status,"observed");
  assert.deepEqual(actual.range_mm,[.31,.32]);
  assert.deepEqual(actual.travel_mm,[.31-.0002,.32+.0002]);
  assert.equal(actual.comparison.relation,"overlaps_observations");
  const changes=[{grade:"Bambu PLA Basic"},{axis:"edge"},{span_mm:95},{thickness_mm:3.3},{force_n:1.01},
    {fixture:"cantilever"},{exposure:"wet"},{exposure:undefined},{treatment:"annealed"},
    ...[{index:1},{record_id:"missing"},{conditions:"outside"},{setup:{...params,dwellS:"9"}},
      {setup:{...params,loadHistory:"Reset each time"}},{setup:{...params,interior:"triangles"}}]
      .map(p=>({calibration:{...calibration,...p}}))];
  for(const patch of changes){
    const r=await run({beam:{...beam,...patch}});
    assert.equal(r.status,"unknown",JSON.stringify(patch));
    assert.equal(r.range_mm,undefined);
  }
  // A request during a pass must not insert a fake spool into the attached stock.
  const response=await run({inventory:{loaded:[{name:"other",material:"PLA"}],match:{...calibration,test:"section"}}});
  assert.equal(response.candidates[0].name,"Bambu ASA");
  save(.6);
  assert.equal((await run({beam})).status,"unknown");
  save(.4,[]);
  assert.equal((await run({beam})).status,"unknown");
  const {calibration:_,...model}=beam;
  assert.equal((await run({beam:{...model,exposure:"indoor",treatment:undefined}})).status,"estimate");
});

test("all runs inform the result beyond the first stock page, while selection remains explicit",async t=>{
  const dir=trackedMkdtempSync(join(tmpdir(),"bar-runs-")),file=join(dir,"pass-stock.json");
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  for(const [k,v] of Object.entries({COUNTERPART_PASS_STOCK:file,COUNTERPART_DESIGN_PASS:"question"})){
    const old=process.env[k];
    t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});
    process.env[k]=v;
  }
  const make=async(i,k)=>({...await read(synthetic(1,k)),source:"synthetic",recordId:"run"+i,conditions:"bench"});
  const first=await make(0,1);
  const observations=[{...first,otherRuns:await Promise.all(Array.from({length:8},(_,i)=>make(i+1,i===7?1.4:1)))}];
  writeFileSync(file,JSON.stringify({version:1,printer:{tools:[{diameterMm:.4,slot:3}],
    loaded:[{slot:3,name:"Bambu ASA",material:"ASA",observations}]}}));
  const calibration={index:0,location:"loaded",setup,conditions:"bench",regime:first.regime};
  const beam={grade:"Bambu ASA",axis:"xy",width_mm:12,thickness_mm:3.2,span_mm:96,force_n:1,fixture:"three_point",
    travel_limit_mm:.4,exposure:"indoor",treatment:"as_printed",calibration};
  const all=await run({beam});
  assert.equal(all.runs,9);
  assert.ok(all.record_ids.includes("run8"));
  assert.equal(all.comparison.relation,"overlaps_observations");
  assert.equal(all.mean_mm,undefined);
  assert.equal(all.measured_section,undefined);
  for(const [id,expected] of [[0,"within_observations"],[8,"exceeds_observations"]]){
    const one=await run({beam:{...beam,calibration:{...calibration,record_id:"run"+id}}});
    assert.equal(one.comparison.relation,expected);
    assert.equal(one.runs,1);
  }
  const between=await run({beam:{...beam,span_mm:80,force_n:.5}});
  assert.equal(between.method,"section_interpolation");
  assert.ok(between.travel_mm[1]/between.travel_mm[0]>1.35);
  const {force_n,...stroke}=beam;
  const target=await run({beam:{...stroke,travel_limit_mm:.1}});
  assert.equal(target.method,"section_interpolation");
  assert.ok(target.force_at_travel_n[1]<=1);
  for(const patch of [{span_mm:130},{span_mm:30},{force_n:1.3}]){
    assert.equal((await run({beam:{...beam,...patch}})).status,"unknown");
  }
  const big=await run({beam:{...stroke,travel_limit_mm:.5}});
  assert.equal(big.status,"unknown");
});

test("a repeat that contradicts the others cannot hide inside a pooled range",async()=>{
  const rows=synthetic().split("\n");
  const [span,load,y]=rows[5].split(" ");
  rows[5]=[span,load,Number(y)+.05].join(" ");
  const bad=await read(rows.join("\n"));
  assert.equal(bad.metrics.length,4);
  assert.match(bad.summary,/repeat/i);
  assert.ok(bad.metrics[2].max-bad.metrics[2].min>.049);
  const nominal=await read(synthetic());
  // A saved pre-fix record may contain a seemingly valid pair of fitted values.
  const record={...bad,metrics:[...bad.metrics,...nominal.metrics.slice(4)],
    source:"test",conditions:"bench",recordId:"pre",recordedAt:"2026-12-28T02:12:01Z"};
  const match={test:"section",conditions:"bench",setup,regime:record.regime};
  const matched=await run({inventory:{sparesOnHand:[{name:"custom",observations:[record]}],match}});
  assert.equal(matched.candidates[0].observations[0].measured_section,undefined);
  rows[5]=[span,load,Number(y)+.0001].join(" ");
  assert.equal((await read(rows.join("\n"))).metrics.length,6);
});
