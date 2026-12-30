import {familyIncludes} from "./grade-labels.js";
/** Engineering tensile stress times the original load-bearing area.
 * A material curve is neither a friction law nor a whole-part spring curve. */
import {study,stripGrade} from "./strip-data.js";
import {identity, specialProcess, planning, type Exposure} from "./estimate.js";
import type {Axis, Grade} from "./materials.js";

type Point = {strain_pct:number; stress_mpa:number};
type Spec = {
  grade:string; family?:string; axis:Axis; strain_pct:number; area_mm2:number; exposure?:Exposure;
  branch?:{source:string;conditions:string;points:Point[]};
};
function at(points:Point[],x:number){
  if(points.some((p,i)=>i && p.strain_pct<=points[i-1].strain_pct))
    throw new Error("Use one loading branch with increasing strain in percent.");
  const hi=points.findIndex(p=>p.strain_pct>=x);
  if(hi<0 || x<points[0].strain_pct)return undefined;
  const right=points[hi];
  if(right.strain_pct===x) return {stress_mpa:right.stress_mpa,bracket_pct:[x,x]};
  const left=points[hi-1];
  const u=(x-left.strain_pct)/(right.strain_pct-left.strain_pct);
  return {stress_mpa:left.stress_mpa+(right.stress_mpa-left.stress_mpa)*u,bracket_pct:[left.strain_pct,right.strain_pct]};
}
export function tension(q:Spec,all:Grade[]) {
  const {grade,family,axis,exposure="indoor",area_mm2:A,strain_pct:x}=q;
  const base={grade,axis,exposure,area_mm2:A,strain_pct:x};
  const result=(status:string,range:number[],trace:object)=>({
    ...base,status,stress_mpa:range,force_n:range.map(s=>s*A),secant_mpa:range.map(s=>s*100/x),...trace,
    limits:"Nominal uniaxial tension on original net area, uniform strain. Match orientation, preload, rate, temperature, process and branch. No effect of holes, dwell, confinement, bending, strength or slip. Intervals are observed scenarios, never guaranteed bounds."
  });
  const unknown=(reason:string)=>({...base,status:"unknown",next:reason+" Use a matching strain-controlled test or supply branch.points."});
  const id=identity(grade,all), declared=family?identity(family,all):undefined;
  if(!q.branch && (specialProcess(grade,all)||family&&specialProcess(family,all)))
    return unknown("No matched curve for this expanded or support formulation.");
  const strip=stripGrade(grade);
  const polymer=id.polymer??(strip?"TPU":undefined);
  if (declared?.polymer && polymer && !familyIncludes(declared.polymer,polymer)) return unknown("Conflicting grade and family.");
  if (q.branch) {
    const {source,conditions,points}=q.branch;
    const r=at(points,x);
    return r ? result("caller_branch",[r.stress_mpa,r.stress_mpa],{source,conditions,bracket_pct:r.bracket_pct}):
      unknown("Outside the supplied loading branch. No extrapolation.");
  }
  const sheet=planning(grade,axis,all,family,exposure,"tensile_modulus_mpa");
  if (x<=.25 && sheet.range) {
    return result("initial_linear_estimate",sheet.range.map(v=>v*x/100),
      {basis:"Small strain linearization through the origin. Check seating and preload.",evidence:sheet,
        caution:id.exact?.reference?.caution});
  }
  const points=id.comparator?.stress_at_elongation_mpa?.[axis==="xy"?"XY":axis==="edge"?"XZ":"ZX"];
  if(points && exposure==="indoor") {
    const row=at(Object.entries(points).map(([p,v])=>({strain_pct:Number(p),stress_mpa:v})),x);
    if(row) return result("grade_test",[row.stress_mpa,row.stress_mpa],{evidence:id.comparator,bracket_pct:row.bracket_pct});
    return unknown("Requested strain is outside this grade’s reported stress points.");
  }
  if ((polymer??declared?.polymer)!=="TPU" || axis!=="xy" || exposure!=="indoor" ||
      /(?:\bams\b|(?:[5-9]\d|100)\s*d\b|\b(?:shore\s*)?d\s*(?:[5-9]\d|100)\b)/i.test(grade))
    return unknown("No matched curve here. Do not extend the initial modulus or substitute a soft TPU for a hard grade.");
  const {series,strain_pct:knots,...evidence}=study();
  if(x<knots[0] || x>knots.at(-1)!)return unknown("Outside the published strip data.");
  const rows=(strip?[strip]:series).map(r=>{
    const value=at(r.stress_mpa.map((s,i)=>({stress_mpa:s,strain_pct:knots[i]})),x)!;
    const e0=knots[0]/100,e1=knots[1]/100;
    const slope=e1>e0?(r.stress_mpa[1]-r.stress_mpa[0])/(e1-e0):0;
    const preload=slope>0&&r.stress_mpa[0]>1.5*slope*e0?Math.max(0,r.stress_mpa[0]-slope*e0):0;
    return {grade:r.grade,...value,force_n:value.stress_mpa*A,...(preload>0?{estimated_preload_mpa:Number(preload.toFixed(3))}:{})};
  });
  const values=rows.map(v=>v.stress_mpa);
  const preloaded=rows.filter(r=>"estimated_preload_mpa" in r);
  const secantNote=preloaded.length
    ?" Raw tensile strip trace retains initial testing-machine preload (up to "+Math.max(...preloaded.map(r=>r.estimated_preload_mpa!))+" MPa); stress/strain is not a zero-origin tangent modulus."
    :"";
  return result(strip?"grade_trace":"analogue_scenarios",[Math.min(...values),Math.max(...values)],
    {evidence,rows,...(preloaded.length?{preload_note:secantNote.trim()}:{}),
      basis:(strip?"Published strip trace. Check process transfer.":
      "Different soft TPU formulations, shown as separate comparison scenarios. No hardness conversion or interpolation between products.")+secantNote});
}
