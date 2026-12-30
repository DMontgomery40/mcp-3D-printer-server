/**
 * node grade-holdout.mjs /path/to/built/printer/mcp ...
 * Measure fallback performance by hiding one grade at a time. All scratch
 * copies are outside the repo. No metadata, candidate list or code is edited.
 */
import {mkdtemp, mkdir, cp, readFile, writeFile, rm} from "node:fs/promises";
import {resolve,join} from "node:path";
import {tmpdir} from "node:os";
import {pathToFileURL} from "node:url";
import assert from "node:assert/strict";
const out=resolve(process.env.EVIDENCE_DIR ?? ".");
const roots=process.argv.slice(2).map(d=>resolve(d));
assert.ok(roots.length);
const properties=["flexural_modulus_mpa","flexural_strength_mpa","tensile_modulus_mpa",
 "tensile_strength_mpa","impact_kj_m2","notched_impact_kj_m2","hdt_0_45_mpa_c","hdt_1_8_mpa_c"];
// Match the engine when selecting one reported center. Error summaries use
// the usual midpoint of the two center observations for even sample sizes.
const reportedCenter=xs=>xs.toSorted((a,b)=>a-b)[Math.floor((xs.length-1)/2)];
const median=xs=>{
 const sorted=xs.toSorted((a,b)=>a-b);
 return (sorted[Math.floor((xs.length-1)/2)]+sorted[Math.floor(xs.length/2)])/2;
};
const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const fmt=x=>+x.toPrecision(5);
const csv=x=>x===undefined?"":'"'+String(x).replaceAll('"','""')+'"';
async function evaluate(root){
 const src=join(root,"src/cad");
 const gradeData=JSON.parse(await readFile(join(src,"materials.json"),"utf8"));
 const printed=JSON.parse(await readFile(join(src,"comparators.json"),"utf8"));
 const typed=[...gradeData.filter(row=>row.reference),...printed];
 const rows=[];
 const scratch=await mkdtemp(join(tmpdir(),"cp-measures-"));
 try{
  const work=join(scratch,"src/cad"), dist=join(scratch,"dist/cad");
  await Promise.all([mkdir(work,{recursive:true}),mkdir(dist,{recursive:true})]);
  await writeFile(join(scratch,"package.json"),'{"type":"module"}\n');
  for(const f of ["families.json","tension.json"])await cp(join(src,f),join(work,f));
  for(const f of ["strip-data.js","estimate.js","grade-labels.js"])await cp(join(root,"dist/cad",f),join(dist,f));
  const {planning}=await import(pathToFileURL(join(root,"dist/cad/estimate.js")));
  for(const grade of new Set(typed.map(row=>row.grade))){
   const primary=typed.find(r=>r.grade===grade);
   if(["support","foam","flexible"].includes(primary.role)) continue;
   const excluded=new Set(typed.filter(r=>r.grade===grade).flatMap(g=>[g.sha256,g.reference?.sha256,g.alternate_reference?.sha256]).filter(Boolean));
   const visible=r=>r.grade!==grade && ![r.sha256,r.reference?.sha256,r.alternate_reference?.sha256].some(t=>excluded.has(t));
   const other=gradeData.filter(visible);
   await writeFile(join(work,"comparators.json"),JSON.stringify(printed.filter(visible)));
   const stripped=await import(pathToFileURL(join(dist,"estimate.js")).href+"?exclude="+encodeURIComponent(grade));
   for(const property of properties){
    for(const axis of property.startsWith("hdt_")?["xy"]:["xy","z"]){
     const v=planning(grade,axis,gradeData,undefined,"indoor",property);
     const tests=v.witnesses?.filter(w=>w.grade===grade);
     if(!tests?.length)continue;
     const estimate=stripped.planning("Held out",axis,other,primary.polymer,"indoor",property);
     const witnesses=estimate.witnesses??[];
     assert.ok(witnesses.every(s=>s.grade!==grade&&!excluded.has(s.sha256)));
     const predicted=estimate.representative;
     const [lo,hi]=estimate.range??[];
     const actual=reportedCenter(tests.map(s=>s.value));
     const evaluated=predicted!==undefined;
     rows.push({grade,polymer:primary.polymer,axis:property.startsWith("hdt_")?"as tested":axis,property,
      value:actual,predicted,lo,hi,grades:new Set(witnesses.map(s=>s.grade)).size,
      hit:evaluated?lo<=actual&&actual<=hi:undefined,
      error_pct:evaluated&&!property.startsWith("hdt_")?fmt(100*(predicted-actual)/actual):undefined,
      error_c:evaluated&&property.startsWith("hdt_")?fmt(predicted-actual):undefined,
      source:[...new Set(tests.map(s=>s.url))].join(" | "),
      peer_grades:[...new Set(witnesses.map(s=>s.grade))].join(" | ")});
    }
   }
  }
 } finally {await rm(scratch,{recursive:true,force:true})}
 return rows;
}
let rows;
for(const root of roots){
 const second=await evaluate(root);
 if(rows)assert.deepEqual(rows,second,"Servers differ");
 rows=second;
}
assert.ok(rows?.length,"No eligible references");
const summary=[];
for(const property of properties){
 const set=rows.filter(x=>x.property===property);
 for(const axis of new Set(set.map(x=>x.axis))){
  const scope=set.filter(x=>x.axis===axis), kept=scope.filter(x=>x.predicted!==undefined);
  if(!kept.length){
   summary.push({property,axis,eligible:scope.length,predicted:0,in_spread:0,mae:null});
   continue;
  }
  const c=property.startsWith("hdt_");
  const errors=c?[]:kept.map(x=>Math.abs(100*(x.predicted-x.value)/x.value));
  summary.push({property,axis,eligible:scope.length,predicted:kept.length,
   in_spread:kept.filter(x=>x.hit).length,mae:fmt(mean(kept.map(x=>Math.abs(x.predicted-x.value)))),
   ...(!c?{median_absolute_pct:fmt(median(errors)),mean_absolute_pct:fmt(mean(errors)),
           factor_two_misses:kept.filter(x=>Math.max(x.predicted/x.value,x.value/x.predicted)>2).length}:{})});
 }
}
assert.equal(summary.reduce((n,s)=>n+s.eligible,0),rows.length,"Every eligible row must appear even when no peers exist");
console.table(summary);
const keys=Object.keys(rows[0]);
await writeFile(join(out,"grade-holdout.csv"),[keys.join(","),...rows.map(r=>keys.map(k=>csv(r[k])).join(","))].join("\n")+"\n");
await writeFile(join(out,"grade-holdout.json"),JSON.stringify(summary,null,2)+"\n");
