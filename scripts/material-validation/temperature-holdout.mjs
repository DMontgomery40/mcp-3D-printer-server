// node temperature-holdout.mjs path/to/built-mcp [other-mcp]
// Hide one temperature (including every measured property and variance).
// Comparisons staying on one side of separately tested controls only.
import assert from "node:assert/strict";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {readFile,writeFile} from "node:fs/promises";
const here=resolve(process.env.EVIDENCE_DIR ?? ".");
const reports=[],keys=["modulus_mpa","strength_mpa","yield_mpa"];
for(const repo of process.argv.slice(2)){
 const {temperature}=await import(pathToFileURL(resolve(repo,"dist/cad/temperature.js")).href);
 const table=JSON.parse(await readFile(resolve(repo,"src/cad/temperature-data.json")));
 const rows=[];
 for(const row of table.series){
  for(const p of row.points.slice(1,-1)){
   const hidden={...row,points:row.points.filter(x=>x.c!==p.c)};
   const q={kind:"temperature",grade:row.grade,study:row.source,temperature_c:p.c,axis:row.axis,test_mode:row.mode,anneal_c:row.anneal_c};
   const result=temperature(q,[],{sources:table.sources,series:[hidden]}).rows[0].at_temperature;
   if(!result.values){ assert.equal(result.basis,"separate_room_control"); continue; }
   assert.equal(result.basis,"linear_between_tests");
   const [a,b]=result.bracket;
   assert(a.c<p.c && b.c>p.c);
   for(const k of keys){
    if(p[k]===undefined||result.values[k]===undefined)continue;
    const baseline=(p.c-a.c<=b.c-p.c?a:b)[k];
    rows.push({study:row.source,grade:row.grade,mode:row.mode,axis:row.axis,anneal_c:row.anneal_c??"",property:k,held_c:p.c,
       lower_c:a.c,upper_c:b.c,observed:p[k],predicted:result.values[k],nearest:baseline,
       error_pct:100*Math.abs(result.values[k]-p[k])/p[k],nearest_error_pct:100*Math.abs(baseline-p[k])/p[k]});
   }
  }
 }
 reports.push(rows);
}
assert.ok(reports.length);
for(const a of reports)assert.deepEqual(a,reports[0]);
const data=reports[0],fields=Object.keys(data[0]);
function stats(a){
 const mean=k=>a.reduce((s,r)=>s+r[k],0)/a.length;
 a.sort((r,s)=>r.error_pct-s.error_pct);
 const mid=Math.floor(a.length/2), median=(a[mid].error_pct+a[Math.floor((a.length-1)/2)].error_pct)/2;
 return {count:a.length,mean_abs_pct:mean("error_pct"),median_abs_pct:median,worst:a.at(-1),nearest_mean_abs_pct:mean("nearest_error_pct")};
}
const holdout=Object.fromEntries(keys.map(k=>[k,stats(data.filter(r=>r.property===k))]));
const csv=x=>x==null?"":'"'+String(x).replaceAll('"','""')+'"';
const values=[fields.join(","),...data.map(r=>fields.map(f=>csv(r[f])).join(","))].join("\n")+"\n";
await writeFile(join(here,"temperature-holdout.csv"),values);
await writeFile(join(here,"temperature-holdout.json"),JSON.stringify({servers:reports.length,holdout},null,2)+"\n");
for(const [k,v] of Object.entries(holdout))console.log(k,v.count,v.median_abs_pct.toFixed(2),v.mean_abs_pct.toFixed(2),v.nearest_mean_abs_pct.toFixed(2),v.worst.grade,v.worst.held_c,v.worst.error_pct.toFixed(1));
