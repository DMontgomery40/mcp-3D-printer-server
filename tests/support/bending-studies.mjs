// Compare the shipped tool with published gross-section flexural moduli.
// Never feed a sparse test's measured modulus back as the solid control.
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {cadMaterials} from "../../dist/cad/materials.js";

const corpus=JSON.parse(readFileSync(new URL("../fixtures/bending-studies.json",import.meta.url),"utf8"));
const median=xs=>{
  const a=xs.slice().sort((x,y)=>x-y);
  return (a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2;
};
export async function bendingStudies(){
  const rows=[],short=[];
  for(const [id,study,grade,pattern,span_mm,width_mm,thickness_mm,wall_mm,top_mm,bottom_mm,
    infill_percent,control_mpa,observed_mpa,fraction] of [...corpus.rows,...corpus.short_controls]){
    const source=corpus.sources[study].doi;
    const dense_control={source,conditions:"Same study. Corresponding 100% fill, same raster series.",modulus_mpa:[control_mpa,control_mpa]};
    const printed={wall_mm,top_mm,bottom_mm,pattern,infill_percent,dense_control};
    // The force only samples the small-signal slope. No force result from
    // this placeholder is used as evidence of failure load or strength.
    const beam={grade,fixture:"three_point",axis:"xy",width_mm,thickness_mm,span_mm,force_n:.05};
    const run=async extras=>{
      const value=await cadMaterials({beam:{...beam,printed:{...printed,...extras}}});
      if(value.status!=="estimate")throw new Error(id+": "+JSON.stringify(value));
      const E=beam.force_n*span_mm**3/(4*width_mm*thickness_mm**3*value.bending_only_mm);
      const factor=beam.force_n*span_mm**3/(4*width_mm*thickness_mm**3);
      const [lo,hi]=value.core_sensitivity_mm;
      // Recreate the old false-pass cut at 1% above shell-only travel.
      const target=1.01*factor/(control_mpa*value.printed.scenarios.shell);
      const replay=await cadMaterials({beam:{...beam,travel_limit_mm:target,printed:{...printed,...extras}}});
      return {E,section:value.printed,envelope_mpa:[hi===null?null:factor/hi,factor/lo],
        old_threshold_exceeded:factor/observed_mpa>target,relation:replay.comparison.relation,test:replay.comparison.optional_test};

    };
    const {E,section,...check}=await run({});
    const byCore=fraction===null?undefined:await run({measured_core:{fraction,source,conditions:"Reported interior mass fraction, Table 4."}});
    const {shell,linear}=section.scenarios;
    const predicted={solid:control_mpa,shell:shell*control_mpa,nominal:E,linear:linear*control_mpa,
      ...(byCore?{by_core:byCore.E}:{})};
    const signed_error_pct=Object.fromEntries(Object.entries(predicted).map(([k,x])=>[k,100*(x/observed_mpa-1)]));
    rows.push({id,study,grade,pattern,infill_percent,fraction,observed_mpa,predicted,signed_error_pct,
      ...check,span_over_depth:span_mm/thickness_mm,
      inside_total:check.envelope_mpa[0]!==null && observed_mpa>=check.envelope_mpa[0] && observed_mpa<=check.envelope_mpa[1],
      inside_scenarios:observed_mpa>=predicted.shell && observed_mpa<=predicted.linear});
  }
  for(const [id,study,grade,axis,span_mm,width_mm,thickness_mm] of corpus.short){
    // Only the actual dimensions and orientation enter this geometric
    // guard. The artificial uniform section and modulus are never scored.
    const value=await cadMaterials({beam:{grade,axis,width_mm,thickness_mm,span_mm,force_n:.05,fixture:"three_point",
      printed:{infill_percent:100,wall_mm:0,top_mm:0,bottom_mm:0,dense_control:{
        source:corpus.sources[study].doi,conditions:"Geometry check only. Synthetic modulus.",modulus_mpa:[1000,1000]}}}});
    short.push({id,study,span_over_depth:span_mm/thickness_mm,status:value.status,next:value.next,shear_mm:value.shear_mm,limits:value.limits});
  }
  const groups={};
  for(const study of new Set(["slender","short","pooled","original_slender","original",...rows.map(r=>r.study)])){
    const set=rows.filter(r=>study==="pooled"||r.study===study||
      (study==="original"&&r.study!=="Fig7")||(study==="original_slender"&&r.study!=="Fig7"&&r.span_over_depth>=16)||
      (study==="slender"&&r.span_over_depth>=16)||(study==="short"&&r.span_over_depth<16));
    const stats={};
    for(const key of ["solid","shell","nominal","linear","by_core"]){
      const errors=set.filter(r=>key in r.signed_error_pct).map(r=>Math.abs(r.signed_error_pct[key]));
      if(errors.length)stats[key]={n:errors.length,median_ape:median(errors),max_ape:Math.max(...errors)};
    }
    groups[study]={below_shell:set.filter(r=>r.observed_mpa<r.predicted.shell).length,
      above_linear:set.filter(r=>r.observed_mpa>r.predicted.linear).length,inside:set.filter(r=>r.inside_scenarios).length,inside_total:set.filter(r=>r.inside_total).length,...stats};
  }
  return {sources:corpus.sources,groups,rows,short};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await bendingStudies(),null,2));

