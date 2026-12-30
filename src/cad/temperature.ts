import {familyIncludes,otherKey} from "./grade-labels.js";
/** Temperatures here are those of the printed specimen during the test.
 * Keep axial vs flexural response, build, heat treatment and controls distinct.
 * Units are mm, N, MPa, °C. No HDT, glass-transition or nozzle-temperature
 * conversion. These static results do not set an admissible load. */
import {readFileSync} from "node:fs";
import {identity,key} from "./estimate.js";
import type {Grade} from "./materials.js";
import type {ServiceRequest} from "./service.js";

const measures=["modulus_mpa","strength_mpa","yield_mpa","break_mpa","modulus_fraction_of_room","strength_fraction_of_room"] as const;
type Measure=typeof measures[number];
type Values=Partial<Record<Measure,number>>;
type Point={c:number}&Values;
type Series={grade:string;source:string;axis:"xy"|"z";polymer:string;mode:"tensile"|"flexure";n?:number;scatter?:string;
  anneal_c?:number;external_control?:Point;room_unspecified?:Values;points:Point[]};
type Source={url:string;reference:string;method:string;conditions:string;table:string;sha256:string};
type Table={series:Series[];sources:Record<string,Source>};
let cached:Table|undefined;
const database=()=>cached??=JSON.parse(readFileSync(new URL("../../src/cad/temperature-data.json",import.meta.url),"utf8")) as Table;
const round=(x:number)=>Number(x.toPrecision(7));
const scope="Static in-situ tests of printed specimens. Keep axis, conditioning, rate and treatment. Peak strength, yield and stiffness are different responses. Ratios compare points in one experiment. No lifetime or allowable load. A family reference may change formulation, orientation or process.";

function interpolate(a:Point,b:Point,c:number){
  const w=(c-a.c)/(b.c-a.c),out:Point={c};
  for(const k of measures){
    const left=a[k],right=b[k];
    if(left!==undefined&&right!==undefined)out[k]=round(left+(right-left)*w);
  }
  return out;
}
function evaluate(row:Series,c:number){
  const x=row.points, i=x.findIndex(p=>p.c>=c);
  if(i!==-1&&x[i].c===c)return {basis:"measured",values:x[i]};
  if(i<1)return {basis:"outside_observations",c};
  const a=x[i-1],b=x[i];
  // The room-temperature control was measured in a different laboratory.
  // Never bridge across it as though there were one continuous series.
  if(row.external_control&&a.c<row.external_control.c&&b.c>row.external_control.c)
    return {basis:"separate_room_control",c};
  return {basis:"linear_between_tests",values:interpolate(a,b,c),bracket:[a,b],
    limitation:"Interpolation may miss a transition. Endpoint spreads describe the samples only."};
}
// A local assessment of interpolation: hide one interior temperature at a time.
// Use exactly the lookup above. Error at a missing level is not a confidence
// interval and never includes missing properties or unmatched controls.
function heldOut(row:Series){
  const errors=new Map<Measure,number[]>();
  for(const p of row.points.slice(1,-1)){
    const y=evaluate({...row,points:row.points.filter(q=>q!==p)},p.c).values;
    for(const k of measures){
      const z=p[k],estimate=y?.[k];
      if(z===undefined||estimate===undefined||z<=0)continue;
      const xs=errors.get(k)??[];
      xs.push(Math.abs(estimate-z)*100/z);
      errors.set(k,xs);
    }
  }
  if(!errors.size)return;
  return Object.fromEntries([...errors].map(([k,xs])=>[k,{levels:xs.length,
    mean_abs_pct:round(xs.reduce((s,x)=>s+x,0)/xs.length),max_abs_pct:round(Math.max(...xs))}]));
}
function ratios(a:Values,b:Values){
  const result:Record<string,number>={};
  for(const prop of ["modulus","strength","yield","break"] as const){
    const first=a[prop+"_mpa" as Measure]??a[prop+"_fraction_of_room" as Measure];
    const second=b[prop+"_mpa" as Measure]??b[prop+"_fraction_of_room" as Measure];
    if(first!==undefined && second!==undefined && first>0)result[prop]=round(second/first);
  }
  return result;
}


// Extrema of continuous piecewise-linear segments occur at a boundary or a
// measured temperature. Do not assume monotone softening (notably for PAHT-CF).
function interval(row:Series,start:number,end:number){
  const min=Math.min(start,end),max=Math.max(start,end);
  const bounds={from_c:min,through_c:max};
  const left=evaluate(row,min),right=evaluate(row,max);
  if(!left.values||!right.values)return {...bounds,basis:"incomplete_coverage",extrema:undefined};
  if(row.external_control&&min<row.external_control.c&&max>row.external_control.c)
    return {...bounds,basis:"separate_room_control",extrema:undefined};
  const series=[left.values,...row.points.filter(p=>p.c>min&&p.c<max),right.values];
  const extrema:Record<string,{min:number;at_min_c:number;max:number;at_max_c:number}>={};
  for(const k of measures){
    if(series.some(p=>p[k]===undefined))continue;
    const low=series.reduce((a,b)=>a[k]!<=b[k]!?a:b);
    const high=series.reduce((a,b)=>a[k]!>=b[k]!?a:b);
    extrema[k]={min:low[k]!,at_min_c:low.c,max:high[k]!,at_max_c:high.c};
  }
  return {...bounds,basis:"measured_knots_and_linear_endpoints",temperatures_c:series.map(v=>v.c),extrema,
    limit:"Sampled and interpolated extrema over one test series. Unmeasured minima between points are possible. Only properties covering this entire interval are included."};
}

// Keep room comparisons outside the measured response. A 23 °C reference
// is commonplace, but the test may be at 25 °C or simply labelled "room".
// This is an explicitly labelled sensitivity, never a new temperature point.
function roomProxy(row:Series,c:number){
  if(c<20||c>25)return;
  if(row.room_unspecified)return {basis:"unspecified_room",values:row.room_unspecified,
    note:"Room setpoint not reported. Ratio for scale only."};
  if(row.external_control)return {basis:"separate_lab",values:row.external_control,
    note:"Room control measured in another lab. Lab and temperature effects cannot be separated."};
  const point=row.points.find(p=>p.c>=20&&p.c<=25&&Math.abs(p.c-c)<=2);
  if(point)return {basis:"nearby_test",values:point,offset_c:round(point.c-c),
    note:"Closest room test. The unmeasured gap is not modelled."};
  return;
}

function at(row:Series,q:ServiceRequest,sourceConditions?:string){
  const {points,...info}=row;
  const target=q.temperature_c===undefined?undefined:evaluate(row,q.temperature_c);
  const base=q.reference_c===undefined?undefined:evaluate(row,q.reference_c);
  const range=q.through_c===undefined?undefined:interval(row,q.temperature_c!,q.through_c);
  const value=(k:Measure)=>range?range.extrema?.[k]?.min:target?.values?.[k];
  const limiting=(k:Measure)=>range?range.extrema?.[k]?.at_min_c:target?.values?.c;
  const peak=value("strength_mpa"),yieldStress=value("yield_mpa"),modulus=value("modulus_mpa");
  const governing=Object.fromEntries(measures.flatMap(k=>value(k)===undefined?[]:[[k,limiting(k)]]));
  const frameOrShoulder=!!sourceConditions && /\b(?:frame displacement|includes shoulders)\b/i.test(sourceConditions);
  const compare=(ref:Values)=>{
    const vs=ratios(ref,Object.fromEntries(measures.map(k=>[k,value(k)])));
    const compliance=vs.modulus?round(1/vs.modulus):undefined;
    return {...(Object.keys(vs).length?{relative_to_reference:vs}:{}),
      ...(compliance?{compliance_multiplier:compliance,
        ...(q.initial_travel_mm?{sensitivity_travel_mm:round(q.initial_travel_mm*compliance),governing_travel_c:limiting("modulus_mpa"),
          travel_scope:"Fixed bending load, geometry and small elastic motion. Uses the lowest modulus over the requested temperatures."}:{})}:{})};
  };
  const area=q.area_mm2;
  const axial=area&&(peak||yieldStress||(q.length_mm&&modulus))?{
    area_mm2:area,
    ...(peak?{nominal_peak_n:round(area*peak),governing_peak_c:limiting("strength_mpa")}:{}),
    ...(yieldStress?{nominal_yield_n:round(area*yieldStress),governing_yield_c:limiting("yield_mpa")}:{}),
    ...(q.length_mm&&modulus&&!frameOrShoulder?{axial_stiffness_n_mm:round(modulus*area/q.length_mm),governing_stiffness_c:limiting("modulus_mpa")}:{}),
    ...(q.length_mm&&modulus&&frameOrShoulder?{axial_stiffness_withheld:"Source modulus includes testing-frame or shoulder displacement rather than gauge-only extensometer strain; use relative temperature ratios or an extensometer modulus."}:{}),
    limit:"Uniform axial coupon, original solid load-bearing section, strain in gauge only. Ignores voids, joints, notches and instability."
  }:undefined;
  const proxy=base&&!base.values?roomProxy(row,q.reference_c!):undefined;
  const ambient=target&&!target.values?roomProxy(row,q.temperature_c!):undefined;
  const partial=range&&!range.extrema;
  const leave_one_temperature_out=q.detail||range||target?.bracket||base?.bracket?heldOut(row):undefined;
  return {...info,temperatures_c:points.map(p=>p.c),
    ...(!target||q.detail?{points}:{}),...(target?{at_temperature:target}:{}),...(base?{at_reference:base}:{}),
    ...(base?.values?compare(base.values):{}),
    ...(proxy?{reference_sensitivity:{...proxy,...compare(proxy.values)}}:{}),
    ...(ambient?{nearby_room_result:ambient}:{}),
    ...(partial||target&&!target.values||base&&!base.values?{
      next:"Compare the listed temperatures or test at the missing condition. No extrapolation across an unmeasured interval."}:{}),
    ...(range?{interval:range,...(partial?{}:{governing_c:governing,
      comparison_basis:"Each property uses its own minimum over the interval. Extremes may occur at different temperatures."})}:{}),
    ...(axial?{uniform_tension:axial}:{}),...(leave_one_temperature_out?{leave_one_temperature_out}:{})};
}

export function temperature(q:ServiceRequest,all:Grade[],d:Table=database()){
  if(q.temperature_c===undefined&&(q.reference_c!==undefined||q.through_c!==undefined||q.area_mm2!==undefined))throw new Error("Supply the part temperature in temperature_c.");
  if(q.length_mm!==undefined&&!q.area_mm2)throw new Error("Supply solid area_mm2 with axial length_mm.");
  if(q.test_mode==="flexure"&&q.area_mm2!==undefined)throw new Error("Axial area is for tensile tests only.");
  if(q.initial_travel_mm!==undefined&&(q.test_mode!=="flexure"||q.reference_c===undefined))
    throw new Error("Travel requires test_mode flexure and reference_c. Tensile ratios cannot stand in for bending.");
  if(q.anneal_c!==undefined&&q.treatment==="as_printed")throw new Error("Anneal temperature conflicts with as_printed.");
  const product=identity(q.grade,all);
  const label=otherKey(product.exact?.grade??product.comparator?.grade??q.grade);
  const same=(r:Series)=>otherKey(r.grade)===label||otherKey(r.grade.replace(/ \([^()]+\)$/,""))===label;
  const explicit=q.family?(identity(q.family,all).polymer??q.family.trim().toUpperCase()):undefined;
  const known=d.series.find(same);
  // Only a generic filled-nylon recipe may be narrowed this way. A
  // specific product or resin identity always wins over a conflicting hint.
  const generic=key(product.exact?.grade??q.grade).replace(/^generic /,"");
  const refine=!known&&explicit&&((generic==="pa cf"&&/^pa(?:6|12|612|ht) cf$/.test(key(explicit)))||
    (generic==="pa gf"&&/^pa(?:6|12|612|ht) gf$/.test(key(explicit))));
  const family=refine?explicit:known?.polymer??product.polymer??explicit??q.grade;
  if(explicit&&!familyIncludes(explicit,family))throw new Error("Conflicting material family and grade. Check the product label.");
  const annealed=q.treatment==="annealed"||q.anneal_c!==undefined;
  const familyRows=d.series.filter(row=>key(row.polymer)===key(family));
  const potential=familyRows.filter(r=>(!q.study||r.source===q.study.toUpperCase())&&
      r.mode===(q.test_mode??"tensile")&&(!q.axis||r.axis===q.axis));
  const candidates=potential.filter(r=>(r.anneal_c!==undefined)===annealed&&(q.anneal_c===undefined||q.anneal_c===r.anneal_c));
  const alternatives=annealed?[]:potential.filter(r=>r.anneal_c!==undefined&&(!known||same(r)));
  const direct=candidates.filter(same);
  const selected=direct.length?direct:candidates;
  if(!selected.length)return {status:"no_matched_test",request:q,scope,
    available:familyRows.map(r=>({grade:r.grade,study:r.source,axis:r.axis,test_mode:r.mode,...(r.anneal_c?{anneal_c:r.anneal_c}:{})})),
    next:"No matching in-situ result. Keep ambient estimates separate. For stiffness measure the selected coupon at the service temperature."};
  // Do not pool directions, labs or grades. Prioritize tests at the requested
  // temperature over a record that just happens to be listed first.
  if(q.temperature_c!==undefined){
    const rank=(r:Series)=>{const test=evaluate(r,q.temperature_c!);return test.values?test.bracket?1:0:2;};
    selected.sort((a,b)=>rank(a)-rank(b));
  }
  const start=q.offset??0,count=q.detail?2:4,page=selected.slice(start,start+count);
  const sources=Object.fromEntries(page.map(({source})=>{
    const {sha256,...brief}=d.sources[source];
    return [source,q.detail?{...brief,sha256}:brief];
  }));
  const rows=page.map(row=>at(row,q,d.sources[row.source]?.conditions));
  const partial=rows.some(row=>row.next);
  return {status:"printed_evidence",...(partial?{limits:["Temperature coverage is incomplete for at least one requested condition. Use only the reported intervals."]}:{}),
    match:direct.length?"reported_grade":"family_reference",request:q,scope,
    ...(alternatives.length?{annealed_available:alternatives.length,anneal_options_c:[...new Set(alternatives.map(a=>a.anneal_c))]}:{}),
    total:selected.length,...(start+count<selected.length?{next_offset:start+count}:{}),sources,rows};
}

