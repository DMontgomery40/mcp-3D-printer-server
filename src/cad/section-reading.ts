/** A recorded test belongs to a specific spool, build, width, fixture,
 * force, dwell and span. Direct readings win at a measured point. Report
 * fitted flexure and shear separately, without silently extrapolating. */
import type {Exposure,Treatment} from "./estimate.js";
import type {ErrorSpec,Metric} from "./measurement-range.js";
import {spanFit} from "./span-test.js";
import {measuredBeam,type PrintedLoad,type MeasuredSection} from "./printed-section.js";
import {testScope} from "./test-conditions.js";

type RecordData={
  recordId?:string;test:string;setup?:Record<string,string>;conditions:string;source?:string;
  regime?:string;reusable?:boolean;metrics?:Metric[];referenceInput?:number;errorSpec?:ErrorSpec;
};
export type SectionSelection={
  location:"loaded"|"spare";index:number;conditions:string;setup:Record<string,string>;
  regime:string;record_id?:string;
};
function series(m:Metric){
  return Number.isFinite(m.min)&&m.min>0&&m.min<=m.mean&&m.mean<=m.max&&Number.isFinite(m.max);
}
export function sectionReading(o:RecordData){
  if(o.test!=="section"||!o.recordId||!o.reusable||!o.setup||!o.metrics||!o.referenceInput||!o.regime)return;
  let scope;
  try{scope=testScope({id:"section",model:"section.stl",paired:false},o.setup);}catch{return;}
  if(!scope.reusable)return;
  const s=scope.setup,unit=s.loadUnit==="g" ? .00980665 : 1,force=o.referenceInput*unit;
  const spans=o.metrics.flatMap(m=>{
    const match=/^Travel at (\d+(?:\.\d+)?) mm span$/.exec(m.quantity);
    if(!match||m.unit!=="mm"||!series(m))return [];
    const span=Number(match[1]);
    if(span<24||span>150||m.max>span*.05)return [];
    return [{span,m}];
  });
  if(!spans.length||spans.length>6||new Set(spans.map(p=>p.span)).size!==spans.length)return;
  const regime="Centre load "+o.referenceInput+" "+s.loadUnit+" · spans "+spans.map(p=>p.span).join(", ")+" mm";
  if(o.regime!==regime)return;
  const exposure=({Indoor:"indoor",Dry:"dry",Conditioned:"conditioned",Wet:"wet"} as Record<string,Exposure>)[s.moisture];
  const treatment=({"As printed":"as_printed",Annealed:"annealed"} as Record<string,Treatment>)[s.treatment];
  // Earlier intervals meant a single scale factor, even for reset loads.
  // Old records retain actual travel but are not reinterpreted as new fits.
  // Retain direct observations, but recheck older inverse fits. The
  // extrema at each spacing suffice for both repeat constraints.
  const spec=o.errorSpec;
  const errors=spec?.absolute.length===3 ? {...spec,absolute:spec.absolute.map((v,i)=>i===1?v*unit:v)} : undefined;
  const {fits}=spanFit(spans.map(({span,m})=>({span,min:m.min,max:m.max})),force,errors,
    Number(s.thicknessMm),s.loadHistory==="Same dead weight");
  function metric(key:string,unit:string){
    const match=(m:Metric)=>m.quantity===key+" (inverse mid-compliance)" && m.unit===unit && series(m);
    return o.metrics!.some(match) ? fits.find(match) : undefined;
  }
  const ei=metric("EI","N·mm²"), ga=metric("kGA","N");
  const scopeData={axis:"xy" as const,width_mm:Number(s.widthMm),thickness_mm:Number(s.thicknessMm),
    ...(exposure?{exposure}:{}),...(treatment?{treatment}:{})};
  const measured_section:MeasuredSection|undefined=ei&&spans.length>=4?{
    ...scopeData,source:o.source??o.recordId,conditions:o.conditions,ei_n_mm2:[ei.min,ei.max],
    ...(ga?{kga_n:[ga.min,ga.max] as [number,number]}:{}),
    test:{fixture:"three_point",spans_mm:spans.map(p=>p.span),force_n:force,dwell_s:Number(s.dwellS),record_id:o.recordId}}:undefined;
  return {...scopeData,spans,force,measured_section};
}

type Matched = NonNullable<ReturnType<typeof sectionReading>>;
function atSpan(q:PrintedLoad,item:Matched,o:RecordData) {
  const m=item.spans.find(p=>p.span===q.span_mm)?.m;
  if(!m||!q.force_n||Math.abs(q.force_n/item.force-1)>1e-8)return;
  const lo=Math.min(m.min,m.boundedMin??m.min),hi=Math.max(m.max,m.boundedMax??m.max);
  return {lo,hi,m,record_id:o.recordId};
}

export function recordedBeam(q:PrintedLoad,readings:RecordData[]){
  const runs=readings.flatMap(o=>{
    const s=sectionReading(o);
    if(!s||q.axis!==s.axis||q.fixture!=="three_point"||q.width_mm!==s.width_mm||
       q.thickness_mm!==s.thickness_mm||(q.exposure??"indoor")!==(s.exposure??"indoor")||
       (q.treatment??"as_printed")!==(s.treatment??"as_printed"))return [];
    return [{s,o,point:atSpan(q,s,o)}];
  });
  if(!runs.length)return;
  const {o:first,s}=runs[0];
  const points=runs.flatMap(r=>r.point?[r.point]:[]);
  const t=q.travel_limit_mm;
  const common={grade:q.grade,axis:q.axis,width_mm:q.width_mm,thickness_mm:q.thickness_mm,
    span_mm:q.span_mm,fixture:q.fixture,regime:first.regime,setup:first.setup,conditions:first.conditions,
    record_ids:runs.map(r=>r.o.recordId),runs:runs.length,
    ...(!q.exposure||!q.treatment||!s.exposure||!s.treatment?{assumption:"Unspecified exposure and heat treatment default to indoor and as printed."}:{}),
    ...(runs.length===1?{record_id:first.recordId,source:first.source,...(s.measured_section?{measured_section:s.measured_section}:{})}:{})};
  if(points.length===runs.length){
    const lo=Math.min(...points.map(p=>p.lo)),hi=Math.max(...points.map(p=>p.hi));
    const means=points.map(p=>p.m.mean);
    return {...common,status:"observed" as const,force_n:s.force,travel_mm:[lo,hi],
      ...(points.length===1?{mean_mm:means[0]}:{run_means_mm:[Math.min(...means),Math.max(...means)]}),
      range_mm:[Math.min(...points.map(p=>p.m.min)),Math.max(...points.map(p=>p.m.max))],
      ...(lo>0?{apparent_stiffness_n_mm:[s.force/hi,s.force/lo]}:{}),
      ...(t===undefined?{}:{comparison:{limit_mm:t,relation:hi<=t?"within_observations":lo>t?"exceeds_observations":"overlaps_observations"}}),
      limits:"Recorded centre travel at the displayed load and support spacing. Includes contact and fixture motion. Range covers matching runs, repeats and any supplied travel error only. No extrapolation, strength or lifetime rating."};
  }
  // Keep the pair specific to each inverse fit. Combining EI from one
  // bar and kGA from another silently creates a bar nobody measured.
  const fitted=runs.flatMap(({s:r})=>{
    const c=r.measured_section;
    if(!c?.kga_n)return [];
    const response=measuredBeam(q,c);
    if(response.status!=="estimate")return [];
    const values=q.force_n!==undefined?
      ("travel_mm" in response?response.travel_mm:undefined):
      ("force_at_travel_n" in response?response.force_at_travel_n:undefined);
    return values?[values]:[];
  });
  if(fitted.length!==runs.length)return {...common,status:"unknown" as const,
    next:"For a new span or stroke, each run needs resolved EI and kGA and an in-range load. Use direct travel at a tested point or choose a separate construction estimate."};
  const lo=Math.min(...fitted.map(v=>v[0]!)),hi=Math.max(...fitted.map(v=>v[1]!));
  return {...common,status:"estimate" as const,method:"section_interpolation",tested_force_n:s.force,
    ...(q.force_n===undefined?{travel_mm:[t,t],force_at_travel_n:[lo,hi]}:{force_n:q.force_n,travel_mm:[lo,hi],
      ...(t===undefined?{}:{comparison:{limit_mm:t,relation:hi<=t?"within_scenarios":lo>t?"exceeds_scenarios":"depends_on_inputs"}})}),
    limits:"Separate linear fits over all matched runs. Interpolation assumes elastic response from zero to the tested load at the same dwell. Excludes fixture movement and indentation. No extrapolation."};
}
