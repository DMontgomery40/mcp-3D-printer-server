/**
 * Run with Node 22 and the paths of the built printer repositories.
 * Hold out complete time points and stress levels. Data stay in memory.
 * No printer or model-provider connection.
 */
import {readFile,writeFile} from "node:fs/promises";
import {resolve,dirname,join} from "node:path";
import {pathToFileURL} from "node:url";
import assert from "node:assert/strict";
const out=resolve(process.env.EVIDENCE_DIR ?? ".");
const implementations=process.argv.slice(2);
assert.ok(implementations.length);
const data=JSON.parse(await readFile(resolve(implementations[0],"src/cad/service-data.json")));
const read=async(dir)=>{
  const {service}=await import(pathToFileURL(resolve(dir,"dist/cad/service.js")).href);
  const source=JSON.parse(await readFile(resolve(dir,"src/cad/service-data.json")));
  assert.deepEqual(data,source);
  const grades=JSON.parse(await readFile(resolve(dir,"src/cad/materials.json")));
  return (q,t)=>service(q,grades,t);
};
const engines=await Promise.all(implementations.map(read));
const samples=[];
const drop=(a,i)=>a.filter((x,j)=>j!==i);
const median=a=>{
  const values=[...a].sort((l,r)=>l-r);
  const mid=Math.floor(values.length/2);
  return values.length%2?values[mid]:(values[mid-1]+values[mid])/2;
};
function study(query,subset){
  const answers=engines.map(e=>e(query,subset));
  for(const a of answers.slice(1))assert.deepEqual(a,answers[0]);
  const a=answers[0];
  assert.equal(a.total,1);
  return a.rows[0];
}
// Exclude every row in the same workbook from shape learning. Only the
// selected specimen, with the test points deleted, is eligible for lookup.
function bend(c,d,y,t){
  const target={...c,day:d,reading_mm:y};
  delete target.after_heat;
  const table={...data,creep:[target,...data.creep.filter(x=>x.source!==c.source)]};
  return study({kind:"creep",grade:c.grade,study:c.source,days:t,
    treatment:c.anneal?"annealed":"as_printed"},table);
}
for(const c of data.creep){
  const d=c.day,mm=c.reading_mm;
  for(let i=1;i<d.length-1;i++){
    const s=bend(c,drop(d,i),drop(mm,i),d[i]);
    const fraction=(d[i]-d[i-1])/(d[i+1]-d[i-1]);
    const baseline=mm[i-1]+(mm[i+1]-mm[i-1])*fraction;
    samples.push({kind:"creep",family:c.polymer,grade:c.grade,source:c.source,series:c.cells,
      input:d[i],method:s.method,actual:mm[i],predicted:s.reading_mm,baseline,hold_last:mm[i-1],unit:"mm",large:!!c.large_motion});
  }
  if(!c.large_motion&&d[5]===5){
    for(let i=1;i<5;i++){
      const s=bend(c,[0,5],[mm[0],mm[5]],d[i]);
      samples.push({kind:"endpoints",family:c.polymer,grade:c.grade,source:c.source,series:c.cells,
        input:d[i],method:s.method,actual:mm[i],predicted:s.reading_mm,baseline:mm[0]+i*(mm[5]-mm[0])/5,hold_last:mm[0],unit:"mm"});
    }
    const s=bend(c,[0,1,2],mm.slice(0,3),5);
    const [low,high]=s.projection.scenario_reading_mm;
    samples.push({kind:"forward",family:c.polymer,grade:c.grade,source:c.source,series:c.cells,
      input:5,method:s.projection.method,actual:mm[5],predicted:s.projection.reading_mm,
      baseline:mm[2]+3*(mm[2]-mm[1]),hold_last:mm[2],unit:"mm",low,high,inside:mm[5]>=low&&mm[5]<=high});
  }
}
for(const c of data.cycles){
  const values=[...new Set(c.specimens.map(p=>p.amplitude_mpa))].sort((a,b)=>a-b);
  for(const x of values.slice(1,-1)){
    const target=c.specimens.filter(p=>p.amplitude_mpa===x);
    const other=c.specimens.filter(p=>p.amplitude_mpa!==x);
    assert.equal(other.length+target.length,c.specimens.length);
    const t=study({kind:"fatigue",grade:c.grade,amplitude_mpa:x,stress_ratio:c.r,frequency_hz:c.hz},
      {...data,cycles:[{...c,specimens:other}]});
    const y=t.interpolated_fixture_cycles,flagged=target.some(p=>p.outcome.includes("scatter"));
    const censored=target.some(p=>p.outcome==="runout");
    // Estimate log center independently. A flagged failure stays visible
    // in the stress bin. Omit that bin from the primary score.
    const actual=censored?undefined:Math.exp(median(target.map(p=>Math.log(p.cycles))));
    const [a,b]=t.levels;
    const baseline=a.log_center_cycles&&b.log_center_cycles?
      a.log_center_cycles+(b.log_center_cycles-a.log_center_cycles)*(x-a.amplitude_mpa)/(b.amplitude_mpa-a.amplitude_mpa):undefined;
    const label=[c.settings.nozzle_mm,c.settings.nozzle_C,c.settings.print_speed_mm_s].join("/");
    samples.push({kind:"fatigue",family:c.polymer,grade:c.grade,source:c.source,series:label,input:x,
      method:t.basis,actual,predicted:y,baseline,flagged,censored,unit:"cycles"});
  }
}
const round=x=>Number(x.toPrecision(5));
function report(rows,metric){
  const f=rows.filter(r=>r.predicted!=null&&r.actual!=null);
  const err=(p,key)=>Math.abs(p[key]-p.actual);
  const avg=xs=>round(xs.reduce((a,b)=>a+b,0)/xs.length);
  const mae=key=>avg(f.map(p=>err(p,key)));
  const factor=(p,key)=>Math.max(p[key]/p.actual,p.actual/p[key]);
  const score=key=>round(median(f.map(p=>factor(p,key))));
  const total={eligible:rows.length,predicted_and_observed:f.length,censored_targets:rows.filter(r=>r.censored).length};
  if(!f.length)return total;
  if(metric==="mm")return {...total,mae_mm:mae("predicted"),linear_time_mae_mm:mae("baseline"),previous_mae_mm:mae("hold_last"),
    worst_mm:round(Math.max(...f.map(p=>err(p,"predicted"))))};
  return {...total,flagged_targets_scored:f.filter(p=>p.flagged).length,median_factor:score("predicted"),
    linear_cycles_median_factor:score("baseline"),worst_factor:round(Math.max(...f.map(p=>factor(p,"predicted")))),
    within_factor_2:f.filter(p=>factor(p,"predicted")<=2).length};
}
const c=samples.filter(s=>s.kind==="creep"),all=samples.filter(s=>s.kind==="fatigue"),fat=all.filter(s=>!s.flagged),future=samples.filter(s=>s.kind==="forward");
const summary={creep:report(c,"mm"),creep_excluding_large_motion:report(c.filter(s=>!s.large),"mm"),
  between_positive_days:report(c.filter(s=>s.input>1),"mm"),endpoint_only:report(samples.filter(s=>s.kind==="endpoints"),"mm"),
  predict_5d_from_first_2d:{...report(future,"mm"),inside_scenarios:future.filter(p=>p.inside).length},
  fatigue_including_flagged:report(all),fatigue:report(fat),
  fatigue_axial:report(fat.filter(s=>s.source!=="S6")),fatigue_rotary:report(fat.filter(s=>s.source==="S6"))};
const cols=[...new Set(samples.flatMap(Object.keys))];
const csv=x=>x==null?"":'"'+String(x).replaceAll('"','""')+'"';
await writeFile(join(out,"service-holdout.csv"),cols.join(",")+"\n"+samples.map(s=>cols.map(k=>csv(s[k])).join(",")).join("\n")+"\n");
await writeFile(join(out,"service-holdout.json"),JSON.stringify(summary,null,2)+"\n");
console.log(summary);
