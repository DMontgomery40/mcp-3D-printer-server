import {familyIncludes} from "./grade-labels.js";
/** Effective linear thermal expansion of printed specimens, not hot-to-cold
 * shrink compensation. Both temperatures and the measurement direction matter. */
import {identity,key,specialProcess} from "./estimate.js";
import {fit} from "./mechanics.js";
import type {Grade} from "./materials.js";

type Interval=[number,number];
type Orientation="along"|"across"|"xy"|"z"|"unspecified";
type Member={grade:string; family?:string; direction?:Orientation; length_mm:number; error_mm?:Interval};
type Row={
  polymer:string; grade?:string; direction:Exclude<Orientation,"unspecified">;
  tested_c:Interval; mean_ppm_k:number; plus_minus?:number; method:string; source:string;
};
const rows:Row[]=[];
const series = (method:string,source:string,values:[string,Row["direction"],number,number,number,number?,string?][])=>{
  for(const [polymer,direction,low,high,mean_ppm_k,plus_minus,grade] of values)
    rows.push({polymer,direction,tested_c:[low,high],mean_ppm_k,plus_minus,grade,method,source});
};
series("Matsika-Klossa et al., Table 2. Embedded fiber Bragg gratings. Creator 3, solid, 0.20 mm. Raster 0° along or 90° across the long axis.",
  "https://doi.org/10.3390/ma17184668",[
    ["PA-CF","along",25,40,14,1],["PA-CF","across",25,60,86,3],
    ["PA","along",25,40,118,5],["PA","across",25,50,119,5],
    ["ABS","along",25,50,86,3],["ABS","across",25,50,89,3],
    ["PLA","along",25,50,96,5],["PLA","across",25,30,99,5],
    ["PEBA","along",25,50,117,5],["PEBA","across",25,40,108,5],
  ]);
series("Santos et al., five printed 100 × 5 × 3 mm specimens each, 0° raster, solid. Reported temperature window approximate.",
  "https://doi.org/10.34117/bjdv12n11-009",[
    ["PLA","along",15,55,79,16.2],["ABS","along",15,55,96,6.9],["PETG","along",15,55,79.8,2.1],
  ]);
series("Stratasys ASA 0925a Table 3. As printed, ASTM E831. XY in-plane, ZX upright. Interval mean only.",
  "https://www.stratasys.com/contentassets/a7714192bab54e88aa41e2cd5dafc885/mds_fdm_asa_0925a.pdf?v=4aa4e4",[
    ["ASA","xy",-50,90,69.38,undefined,"Stratasys ASA"],["ASA","z",-50,90,63.55,undefined,"Stratasys ASA"],
  ]);

series("Stratasys FDM Nylon 12 0921a, Table 3. ASTM E831. Keep XY and grouped XZ/ZX directions distinct.",
  "https://www.stratasys.com/siteassets/materials/materials-catalog/fdm-materials/nylon-12/mds_fdm_nylon-12_0921a.pdf?v=48d397",[
    ["PA12","xy",-50,10,84.35,undefined,"Stratasys FDM Nylon 12"],
    ["PA12","xy",10,45,89.12,undefined,"Stratasys FDM Nylon 12"],
    ["PA12","xy",45,70,98.23,undefined,"Stratasys FDM Nylon 12"],
    ["PA12","xy",70,95,60.08,undefined,"Stratasys FDM Nylon 12"],
    ["PA12","z",-50,10,85.56,undefined,"Stratasys FDM Nylon 12"],
    ["PA12","z",10,50,97.08,undefined,"Stratasys FDM Nylon 12"],
    ["PA12","z",50,70,102.8,undefined,"Stratasys FDM Nylon 12"],
  ]);

const bounds=(values:number[]):Interval=>[Math.min(...values),Math.max(...values)];
const range=(r:Row):Interval=>[r.mean_ppm_k-(r.plus_minus??0),r.mean_ppm_k+(r.plus_minus??0)];
/** Combine contiguous piecewise temperature intervals from the same series so a
 * query crossing an internal knot (e.g., 20->60 C across [10,45] and [45,70])
 * integrates the exact length-weighted mean CTE instead of returning unknown. */
function coverWindow(acceptable:Row[],lo:number,hi:number):Row[]{
  const direct=acceptable.filter(r=>r.tested_c[0]<=lo && r.tested_c[1]>=hi);
  const directKeys=new Set(direct.map(r=>`${r.polymer}|${r.grade??""}|${r.direction}|${r.source}`));
  const bySeries=new Map<string,Row[]>();
  for(const r of acceptable){
    const k=`${r.polymer}|${r.grade??""}|${r.direction}|${r.source}`;
    if(directKeys.has(k))continue;
    const list=bySeries.get(k)??[];
    list.push(r);
    bySeries.set(k,list);
  }
  const stitched:Row[]=[];
  for(const group of bySeries.values()){
    if(group.length<2)continue;
    const sorted=[...group].sort((a,b)=>a.tested_c[0]-b.tested_c[0]);
    let cursor=lo,weightedLo=0,weightedHi=0,used:Row[]=[];
    for(const r of sorted){
      if(r.tested_c[1]<=cursor)continue;
      if(r.tested_c[0]>cursor+1e-9)break;
      const segHi=Math.min(hi,r.tested_c[1]);
      const span=segHi-cursor;
      if(span>0){
        const [aLo,aHi]=range(r);
        weightedLo+=aLo*span;weightedHi+=aHi*span;
        used.push(r);
        cursor=segHi;
      }
      if(cursor>=hi-1e-9)break;
    }
    if(cursor>=hi-1e-9 && used.length>=2){
      const total=hi-lo;
      const loAvg=weightedLo/total,hiAvg=weightedHi/total;
      const mean=(loAvg+hiAvg)/2,pm=(hiAvg-loAvg)/2;
      stitched.push({
        ...used[0],
        tested_c:[used[0].tested_c[0],used[used.length-1].tested_c[1]],
        mean_ppm_k:Number(mean.toPrecision(7)),
        ...(pm>1e-12?{plus_minus:Number(pm.toPrecision(7))}:{}),
        method:used[0].method+" (piecewise integrated across contiguous temperature intervals)",
      });
    }
  }
  return [...direct,...stitched];
}
const limits="Free thermal motion only, using the mean slope as constant inside its test interval. Spread spans selected observations, never a design bound. A single point has no reported scatter. Separate cooling shrinkage, warp, softening, restraint and moisture.";
export function expansion(q:{
  from_c:number;to_c:number;part:Member;insert?:Member;shared_coefficient?:boolean;source?:string;
},all:Grade[]){
  const lo=Math.min(q.from_c,q.to_c),hi=Math.max(q.from_c,q.to_c),delta=q.to_c-q.from_c;
  if(!delta) throw new Error("Choose two different temperatures for expansion.");
  if(q.shared_coefficient&&!q.insert) throw new Error("A shared coefficient requires two mating dimensions.");
  if((q.part.error_mm||q.insert?.error_mm) && !q.source?.trim())throw new Error("Give the source of dimensional error ranges.");
  function solve(m:Member){
    const {grade,length_mm}=m;
    const direction=m.direction??"unspecified",err=m.error_mm??[0,0];
    if(err[0]>err[1] || length_mm+err[0]<=0)throw new Error("Dimension plus ordered signed errors must remain positive.");
    const named=identity(grade,all),family=m.family?identity(m.family,all).polymer:undefined;
    if(specialProcess(grade,all)||m.family&&specialProcess(m.family,all))
      return {grade,direction,status:"unknown" as const,available:[],next:"Use the actual support or expanded material."};
    if(family && named.polymer && !familyIncludes(family,named.polymer))throw new Error("Family conflicts with the identified grade.");
    const polymer=named.polymer??family;
    const group=polymer && /^PA(?:6|12|612|HT)-CF$/.test(polymer)?"PA-CF":polymer;
    const available=rows.filter(r=>r.polymer===group);
    // 'xy' specifies a plane, not a raster. No 90° in-plane result is a Z measurement.
    const acceptable=available.filter(r=>direction==="unspecified" || r.direction===direction ||
      (direction==="xy" && (r.direction==="along"||r.direction==="across")));
    const window=coverWindow(acceptable,lo,hi);
    const specific=window.filter(r=>r.grade && key(r.grade)===key(grade));
    const observations=specific.length?specific:window;
    // Never silently drop one orthogonal raster direction of an anisotropic in-plane
    // dataset (e.g., PA-CF 'along' 14 ppm/K ending at 40 C while 'across' 86 ppm/K runs to 60 C).
    const hasAlongAvail=acceptable.some(r=>r.direction==="along");
    const hasAcrossAvail=acceptable.some(r=>r.direction==="across");
    const missingOrthogonal=(direction==="xy"||direction==="unspecified") && hasAlongAvail && hasAcrossAvail &&
      (!observations.some(r=>r.direction==="along") || !observations.some(r=>r.direction==="across"));
    if(!observations.length || missingOrthogonal)return {grade,polymer,direction,status:"unknown" as const,available,
      next:missingOrthogonal
        ?"Only one in-plane raster direction covers this temperature interval; specify direction 'along' or 'across', or stay within both tested temperature windows."
        :available.length?"The direction or temperature interval is outside the measured data. Use measured coefficients with fit.":"Use a measured coefficient. Do not infer expansion from a slicer shrink factor."};
    const alpha=bounds(observations.flatMap(range));
    const dimensions=err.map(e=>length_mm+e);
    const shifts=dimensions.flatMap(size=>alpha.map(a=>size*a*delta*1e-6));
    const results=dimensions.flatMap(size=>alpha.map(a=>size*(1+a*delta*1e-6)));
    const excluded=acceptable.filter(r=>!window.includes(r) && !window.some(w=>w.direction===r.direction&&w.source===r.source)).map(r=>({direction:r.direction,tested_c:r.tested_c}));
    return {grade,polymer,direction,status:"estimate" as const,basis:specific.length?"grade":"family",
      ...(group!==polymer?{analogue:"Generic chopped-carbon nylon. Resin grade and fiber fraction may differ."}:{}),
      ...(excluded.length?{excluded,warning:"Only the listed observations cover the full temperature interval. An unmeasured direction may change the result."}:{}),
      ...(direction==="unspecified"?{orientation:"Direction was unspecified. Only tested directions contribute."}:{}),
      ppm_k:alpha,change_mm:bounds(shifts),length_mm:bounds(results),observations};
  }
  const part=solve(q.part),insert=q.insert?solve(q.insert):undefined;
  const result={from_c:q.from_c,to_c:q.to_c,part,insert,limits};
  if(part.status==="unknown" || insert?.status==="unknown")return {...result,status:"unknown"};
  if(!q.insert||!insert)return {...result,status:"estimate"};
  const xySplitRaster=part.direction==="xy" && part.observations.some(r=>r.direction==="along") && part.observations.some(r=>r.direction==="across");
  if(q.shared_coefficient && (key(q.part.grade)!==key(q.insert.grade) || part.polymer!==insert.polymer ||
    part.direction==="unspecified" || part.direction!==insert.direction || xySplitRaster))
    throw new Error("Sharing requires one explicit grade, same direction (specify 'along' or 'across' when in-plane rasters differ) and identical expansion conditions.");
  const common={opening_mm:q.part.length_mm,insert_mm:q.insert.length_mm,
    opening_error_mm:q.part.error_mm??[0,0] as Interval,insert_error_mm:q.insert.error_mm??[0,0] as Interval,
    source:q.source??"Nominal dimensions only"};
  const before=fit(common);
  const after=fit({...common,thermal:{shared_coefficient:q.shared_coefficient,delta_c:delta,
    opening_ppm_per_c:part.ppm_k,insert_ppm_per_c:insert.ppm_k,source:"Selected printed observations"}});
  return {...result,status:"screen",clearance:{before,after,assumption:q.part.error_mm&&q.insert.error_mm?
    "Reported dimension errors at the starting temperature.":"Each missing dimensional error was taken as zero. This only screens the nominal fit."}};
}

