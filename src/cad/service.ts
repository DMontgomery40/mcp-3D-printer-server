import {familyIncludes,otherKey} from "./grade-labels.js";
/** Printed specimens, compared within a protocol. These are observations
 * under load and after exposure. They are not extra entries in inventory. */
import {readFileSync} from "node:fs";
import {identity,key,specialProcess} from "./estimate.js";
import type {Grade} from "./materials.js";

import {temperature} from "./temperature.js";

type Kind="temperature"|"creep"|"dimension"|"warp"|"fixture"|"weather"|"fatigue";
type Named={source:string;grade:string;polymer:string;anneal?:string};
type Creep=Named & {series:string;reading_mm:number[];day:number[];reference_mm?:number;mass_g?:number;
  large_motion?:boolean;after_heat?:{temperature_c:number;duration_h:number;reading_mm:number}};
type Length=Named & {actual_mm:number;nominal_mm:number;warp?:{cells:string;printer:string;score:number}};
type Fixture=Named & {protocol:keyof typeof protocols;hook_break_kgf?:number;tensile_break_kgf?:number[];
  interlayer_break_kgf?:number[];alternate_interlayer?:{setting:string;break_kgf:number[]};off_section?:boolean;retighten_deg?:number[]};
type Condition={regime:string;condition:string;value:number;n?:number;sd?:number};
type Weather=Named & {control?:Condition;metric:string;observations:Condition[]};
import {fatigue,publishedFits,stresses,type Curve,type Series} from "./fatigue.js";
export {endurance} from "./fatigue.js";
type Data={sources:Record<string,{url:string;sha256:string;author:string}>;creep:Creep[];dimensions:Length[];
  fixtures:Fixture[];weather:Weather[];cycles:Series[];curves?:Curve[]};
let cache:Data|undefined;
const measurements=()=>cache??=JSON.parse(readFileSync(new URL("../../src/cad/service-data.json",import.meta.url),"utf8")) as Data;
const round=(v:number)=>Number(v.toPrecision(7));
const mean=(xs:number[])=>xs.reduce((t,v)=>t+v,0)/xs.length;
const text={type:"string",minLength:1,maxLength:160,pattern:"\\S"};
const positive={type:"number",minimum:1e-9,maximum:1e9};
const regimes=["soil_30C_80rh_5w","air_70C_168h","outdoor_weather_98d","condensation_chamber_100h","uv_20h","uv_100h","temperature_cycles_130x16h",
  "endurance_60C_100h","uvb_310nm_24h_3cycles","xenon_112h","xenon_225h","xenon_337h","xenon_450h"];
const metrics=["tensile","tensile_modulus","elongation","compression","flexural_strength","charpy_energy","bend_mm","bend_force","delta_e","roughness","shore_d","uptake"];
export const serviceInput={
  type:"object",additionalProperties:false,required:["kind","grade"],properties:{
    kind:{type:"string",enum:["temperature","creep","dimension","warp","fixture","weather","fatigue"]},
    grade:text,family:text,study:{...text,description:"Optional source ID from a previous result."},
    offset:{type:"integer",minimum:0,maximum:500},
    treatment:{type:"string",enum:["annealed","as_printed"]},
    temperature_c:{type:"number",minimum:-273.15,maximum:2000,description:"In-service specimen temperature. Omit to browse the measured series."},
    through_c:{type:"number",minimum:-273.15,maximum:2000,description:"Find extrema from temperature_c through this part temperature, including internal measured points."},
    reference_c:{type:"number",minimum:-273.15,maximum:2000,description:"Compare with another temperature under the same protocol."},
    anneal_c:positive,axis:{type:"string",enum:["xy","edge","z"]},
    test_mode:{type:"string",enum:["tensile","flexure"],description:"Temperature series. Default tensile. Add area_mm2 and optional length_mm for uniform axial response, or use flexure with initial_travel_mm to rescale measured elastic travel."},
    area_mm2:positive,
    days:{type:"number",minimum:0,maximum:365000},
    fixture_mass_g:{...positive,description:"Filter by source test mass, not the weight of a different object."},
    initial_travel_mm:{...positive,description:"Day-zero displacement under sustained load or bending displacement at reference_c. Sensitivity only."},
    length_mm:{...positive,description:"External length for dimensional bias, or axial gauge length for tensile stiffness."},
    metric:{type:"string",enum:metrics},regime:{type:"string",enum:regimes},
    mode:{type:"string",enum:["axial_tension_tension","rotating_bending_fully_reversed"]},
    min_mpa:{type:"number",minimum:-1e9,maximum:1e9,description:"Signed minimum. Supply with max_mpa instead of amplitude and stress ratio."},
    max_mpa:positive,
    print_angle_deg:{type:"number",enum:[0,30,45],description:"Only the published PLA fatigue fits in S7. Angle to bed axis as labelled."},
    amplitude_mpa:{...positive,description:"Half the difference between maximum and minimum cyclic stress. Do not use peak stress."},
    stress_ratio:{type:"number",minimum:-1,exclusiveMaximum:1,description:"Minimum divided by maximum stress."},
    frequency_hz:positive,target_cycles:{type:"integer",minimum:1,maximum:1e12},
    nozzle_mm:positive,print_speed_mm_s:positive,nozzle_c:positive,detail:{type:"boolean"}
  },description:"Printed service evidence. Temperature distinguishes in-situ strength and stiffness from HDT. Creep by elapsed days and fixture load. Dimension at nominal 80 mm, warp on P1P, or fixture for bolts, hooks and impact. Weather compares matched controls after conditioning (default tensile). Study S8 includes H2C specimens after heat or humidity. Fatigue by min_mpa and max_mpa or stress amplitude with counted failures and run-outs. Supply an actual grade or an explicit reference family. Keep the fixture and environment with the result."
};
export type ServiceRequest={
  grade:string;family?:string;kind:Kind;study?:string;detail?:boolean;offset?:number;treatment?:"annealed"|"as_printed";
  temperature_c?:number;through_c?:number;reference_c?:number;anneal_c?:number;test_mode?:"tensile"|"flexure";axis?:"xy"|"z"|"edge";area_mm2?:number;
  days?:number;fixture_mass_g?:number;initial_travel_mm?:number;length_mm?:number;metric?:string;regime?:string;
  mode?:string;min_mpa?:number;max_mpa?:number;print_angle_deg?:number;amplitude_mpa?:number;stress_ratio?:number;frequency_hz?:number;target_cycles?:number;
  nozzle_mm?:number;print_speed_mm_s?:number;nozzle_c?:number;
};
const inputs:Record<Kind,string[]>={
  temperature:["temperature_c","through_c","reference_c","anneal_c","treatment","axis","test_mode","area_mm2","length_mm","initial_travel_mm"],
  creep:["days","fixture_mass_g","initial_travel_mm","treatment"],dimension:["length_mm","treatment"],
  warp:[],fixture:["treatment"],weather:["metric","regime"],
  fatigue:["min_mpa","max_mpa","print_angle_deg","amplitude_mpa","stress_ratio","frequency_hz","mode","target_cycles","nozzle_mm","print_speed_mm_s","nozzle_c"]
};
function validate(q:ServiceRequest){
  const valid=new Set(["kind","grade","family","study","detail","offset",...inputs[q.kind]]);
  const invalid=Object.keys(q).filter(k=>!valid.has(k));
  if(invalid.length)throw new Error("These inputs do not apply to "+q.kind+": "+invalid.join(", "));
}
const quantile=(xs:number[],p:number)=>{
  const a=[...xs].sort((x,y)=>x-y),i=(a.length-1)*p,j=Math.floor(i);
  return a[j]+(a[Math.ceil(i)]-a[j])*(i-j);
};
// Learn only the shape of the first-day transient. Discard the entire source
// workbook when predicting a series. No ordinate, stiffness or mass transfer.
function earlyShape(sample:Creep,others:Creep[]){
  const studies=new Set<string>();
  const exponents=others.flatMap(c=>{
    if(c.source===sample.source || c.large_motion)return [];
    if(c.reference_mm!==undefined && c.reading_mm[0]-c.reference_mm < 1-1e-9)return [];
    const y=c.reading_mm,d1=y[c.day.indexOf(1)]-y[0],d5=y[c.day.indexOf(5)]-y[0];
    // Exclude sub-resolution caliper quantization noise (e.g. 0.01-0.02 mm ticks)
    // and unphysical superlinear (p >= 1) artifacts from stiff CF beams.
    if(!(d5>d1&&d1>=0.05))return [];
    const p=Math.log(d1/d5)/Math.log(.2);
    if(!(p>0 && p<1))return [];
    studies.add(c.source);
    return [p];
  });
  if(studies.size<3)return;
  return {series:exponents.length,studies:studies.size,exponent:round(quantile(exponents,.5)),
    exponent_p10_p90:[.1,.9].map(p=>round(quantile(exponents,p)))};
}
function creep(sample:Creep,q:ServiceRequest,others:Creep[]){
  const {day,reading_mm:r,reference_mm:ref,after_heat:hot,...info}=sample;
  const start=r[0],last=day.length-1;
  const t=q.days??day[last],i=day.findIndex(v=>v>=t);
  const initial=ref===undefined?undefined:start-ref;
  const basis={...info,reference_mm:ref,day_zero_mm:start,last_day:day[last],last_reading_mm:r[last],
    ...(initial!==undefined?{initial_deflection_mm:round(initial)}:{}),
    observed_drift_mm:round(r[last]-start),...(q.detail?{day,reading_mm:r}:{}),
    ...(hot?{separate_heat_step:{...hot,increment_mm:round(hot.reading_mm-r[last])}}:{})};
  // Absolute drift is the observed quantity. Suppress transfer when subtracting
  // two gaps leaves under 1 mm, an explicit sensitivity policy, not a test limit.
  function travel(v:number){
    if(sample.large_motion||initial===undefined||ref===undefined||initial<1-1e-9)
      return {ratio_withheld:sample.large_motion?"Large change of geometry":initial===undefined?"No unloaded gap":"Under 1 mm initial deflection. Compare absolute drift."};
    const ratio=(v-ref)/initial;
    return {fixture_deflection_ratio:round(ratio),
      ...(q.initial_travel_mm?{sensitivity_travel_mm:round(q.initial_travel_mm*ratio)}:{})};
  }
  if(i<0){
    const end=day[last],drift=r[last]-start;
    const out={...basis,requested_days:t,outside:"Past the last measurement. No observed value."};
    if(sample.large_motion||drift<=0||end<1||!ref)return out;
    const shape=earlyShape(sample,others);
    if(!shape)return out;
    // Forward scenarios anchored at the endpoint. Log slope needs two
    // positive observation times. Never use the separate oven step.
    const n=Math.max(1,day.findIndex(x=>x>=1));
    const log=last>n?r[last]+Math.max(0,r[last]-r[n])*Math.log(t/end)/Math.log(end/day[n]):undefined;
    const power=(exp:number)=>r[last]+drift*((t/end)**exp-1);
    const central=log??power(shape.exponent);
    const scenarios=[r[last],central,power(shape.exponent),...shape.exponent_p10_p90.map(power)];
    return {...out,projection:{method:log===undefined?"early_shape_continued":"log_time_continued",
      reading_mm:round(central),drift_mm:round(central-start),...travel(central),
      scenario_reading_mm:[round(Math.min(...scenarios)),round(Math.max(...scenarios))],
      scenarios:{flat_mm:r[last],log_mm:log===undefined?undefined:round(log),power_mm:round(power(shape.exponent)),...shape},
      time_multiple:round(t/end),limits:"Unvalidated extension of this fixture only. Flat, log if available, and power trends from other series. No bound on failure, accelerated creep or long-term drift."}};
  }
  const exact=day[i]===t;
  const anchored=day[i-1]===0;
  const shape=(!exact&&anchored&&!sample.large_motion)?earlyShape(sample,others):undefined;
  const f=exact?1:anchored?(t/day[i])**(shape?.exponent??1):Math.log(t/day[i-1])/Math.log(day[i]/day[i-1]);
  const value=exact?r[i]:r[i-1]+(r[i]-r[i-1])*f;
  return {...basis,at_days:t,method:exact?"observed":anchored?(shape?"first_interval_power":"linear_between_first_two_readings"):"log_time_between_readings",
    reading_mm:round(value),drift_mm:round(value-start),...travel(value),
    ...(t>0&&t<1&&!exact?{subday:"Projection. No timed sub-day observations and unknown delay before day zero."}:{}),
    ...(shape?{shape:{...shape,origin:"Day 1 fraction of day 5 drift in other workbooks. No large-motion traces."},
      shape_sensitivity_mm:shape.exponent_p10_p90.map(e=>round(start+(r[i]-start)*(t/day[i])**e)).sort((x,y)=>x-y)}:{}),
    ...(exact?{}:{adjacent_readings:[[day[i-1],r[i-1]],[day[i],r[i]]]})};
}
function sustained(data:Creep[],q:ServiceRequest,others:Creep[]){
  const available=data.flatMap(c=>{
    const observation=creep(c,q,others);
    if(!("at_days" in observation) || !("fixture_deflection_ratio" in observation))return [];
    const ratio=observation.fixture_deflection_ratio;
    return typeof ratio==="number"?[{ratio,day:observation.at_days,source:c.source,mass:c.mass_g}]:[];
  });
  if(!available.length)return;
  const ratios=available.map(s=>s.ratio),range=[Math.min(...ratios),Math.max(...ratios)];
  const conditioning=[...new Set(data.map(s=>s.anneal??"No anneal reported"))];
  return {conditioning,ratios_used:available.length,records_considered:data.length,days:[...new Set(available.map(x=>x.day))],
    fixture_loads_g:[...new Set(available.map(x=>x.mass))],studies:[...new Set(available.map(x=>x.source))],
    deflection_ratio_range:range,...(q.initial_travel_mm?{sensitivity_travel_range_mm:range.map(v=>round(v*q.initial_travel_mm!))}:{}),
    limits:"Short fixed-load fixture scenarios. Use absolute drift for comparisons under the same protocol. This range is not a prediction interval for another load, time or part."};
}
function dimension(sample:Length,q:ServiceRequest){
  const {warp,...measurement}=sample;
  if(q.kind==="warp"){
    const descriptions=["","failed before half","failed after half","finished with substantial warp","finished with slight warp","finished cleanly"];
    return {source:sample.source,grade:sample.grade,polymer:sample.polymer,...warp,observed:descriptions[warp!.score]};
  }
  const delta=sample.actual_mm-sample.nominal_mm;
  return {...measurement,signed_error_mm:round(delta),signed_error_pct:round(100*delta/sample.nominal_mm),
    ...(q.length_mm===undefined?{}:{proportional_scenario_mm:round(q.length_mm*sample.actual_mm/sample.nominal_mm)})};
}
const protocols={
  black_X1C:"Black, X1C. Hook 2 walls 40% gyroid, interlayer 10 × 10 mm 2 walls 40%, flat tensile 4 × 4 mm maximum walls. M5 bolt 10 mm solid 2 walls, 2.6 N·m, retighten after 1 day, remove a day later. 5 kg bend at 64 mm span, Izod 80 × 10 × 6 mm, heat trial 91 g 15 min.",
  three_wall:"3 walls, solid. Hook break and 4 × 4 mm pulls. One PPA-CF pull exceeded the tester's range and is excluded from failure averages. Printer and process differ between products.",
  ten_ASA:"5 kg at 64 mm span. Residual after unloading for 30 min. Impact section 8 × 6 mm. A specimen that did not break only gives a lower limit.",
  pull_4mm:"Pulls through 4 × 4 mm minimum section, vertical samples for interlayer. Where recorded, daily screw rotation to restore torque is averaged over two readings. Each day includes retightening. Oven exposure is separate."
};
function fixture(row:Fixture){
  const force=(v:number)=>round(v*9.80665);
  const {hook_break_kgf:hook,tensile_break_kgf:flat,interlayer_break_kgf:vertical,alternate_interlayer:alt}=row;
  const paired=row.protocol==="pull_4mm" && flat && vertical && !row.off_section;
  return {...row,
    ...(hook===undefined?{}:{hook_break_n:force(hook)}),
    ...(flat?{tensile_mean_break_n:force(mean(flat))}:{}),
    ...(vertical?{interlayer_mean_break_n:force(mean(vertical))}:{}),
    ...(paired?{vertical_to_flat_break_ratio:round(mean(vertical!)/mean(flat!))}:{}),
    ...(vertical && alt?{interlayer_trial:{setting:alt.setting,mean_break_n:force(mean(alt.break_kgf)),
      change_pct:round(100*(mean(alt.break_kgf)/mean(vertical)-1)),limit:"Change for this combination only. Individual effects cannot be isolated."}}:{}),
    ...(row.retighten_deg?{mean_retighten_deg:round(mean(row.retighten_deg))}:{})};
}
function weather(row:Weather,q:ServiceRequest){
  const {observations,...base}=row;
  const c=base.control?.value;
  return {...base,observations:observations.filter(x=>!q.regime||q.regime===x.regime).map(x=>{
    // Delta E, Shore and percentage point changes have distinct meanings.
    const scale=c!==undefined&&c>0&&!["shore_d","uptake","delta_e"].includes(row.metric);
    const ref=base.control;
    const se=x.sd!=null&&ref?.sd!=null&&x.n!==undefined&&ref.n!==undefined&&x.n>1&&ref.n>1?Math.hypot(x.sd/Math.sqrt(x.n),ref.sd/Math.sqrt(ref.n)):undefined;
    return {...x,...(c!==undefined?{difference:round(x.value-c)}:{}),
      ...(se===undefined?{}:{difference_se:round(se),within_two_se:Math.abs(x.value-c!)<=2*se}),
      ...(scale?{change_pct:round(100*(x.value-c!)/c!)}:{})};
  })};
}
// Span every matching formulation and exposure, even on a short first page.
// Keep each exposure protocol separate and show the underlying worst product.
function weatherSummary(rows:Weather[],d:Data,q:ServiceRequest){
  const track=new Set(rows.map(r=>r.source+"|"+r.grade));
  const events=new Map<string,Array<{pct:number;grade:string;source:string;small?:boolean}>>();
  for(const r of d.weather){
    if(!track.has(r.source+"|"+r.grade) || !(r.metric===(q.metric??"tensile")||(!q.metric&&r.metric==="elongation")))continue;
    for(const o of weather(r,q).observations){
      if(o.change_pct===undefined)continue;
      const k=r.metric+"_"+o.regime;
      const points=events.get(k)??[];
      points.push({pct:o.change_pct,grade:r.grade,source:r.source,small:o.within_two_se});
      events.set(k,points);
    }
  }
  if(!events.size)return;
  return Object.fromEntries([...events.entries()].map(([k,points])=>{
    const ordered=points.sort((a,b)=>a.pct-b.pct),lo=ordered[0],hi=ordered.at(-1)!;
    return [k,{source:lo.source,products:points.length,change_pct:[lo.pct,hi.pct].map(x=>Number(x.toFixed(1))),
      lowest:lo.grade,...(points.length>1?{highest:hi.grade}:{}),...(lo.small?{lowest_within_two_se:true}:{})}];
  }));
}
const caveat:Record<Exclude<Kind,"temperature">,string>={
  creep:"C-bend readings in mm. Compare within one fixture and load. Drift starts at loaded day 0. The ratio divides deflection above the unloaded reference by its day-zero value. Applying it to another part is a sensitivity scenario only. Geometry, temperature, humidity and stress can change it. Record deflection at fixed load for that part.",
  dimension:"Signed error is measured minus nominal. Proportional length is a starting scenario only. One length cannot separate scale from a constant offset, predict holes or give tolerances. Use several measured lengths and feature classes on the target machine for compensation.",
  warp:"One warping challenge on a Bambu P1P, one ordinal observation per product. Scores 1–5 describe completion and visible curl. The trend can change with footprint, bed surface, chamber, cooling and brim.",
  fixture:"Compare within a protocol. Reported kg treated as kgf. Smaller retightening angles require less rotation to restore torque. Removal torque is not retained clamping force. No rated working loads, comparable cross-protocol energies or continuous heat limits.",
  weather:"Differences use the same study's own unaged controls. Keep grade, color, build, conditioning and exposure dose together. S1 outdoor exposure was covered winter. S8 measured specimens after laboratory conditioning, not at temperature or under immersion. Two SE screens use independent reported sample means, not a significance test. No conversion to outdoor years, UV life or service stress.",
  fatigue:"Within-study stress amplitude is half the cyclic range. R is minimum / maximum stress. Censor run-outs at test stop. Observed survival and median are Kaplan–Meier (first time ≤ 50%). Log centers use the geometric midpoint of the central failures. Small samples. Interpolate only between compatible, uncensored levels. Neither a design life nor an endurance limit."
};
const cycleWarnings:Record<string,string>={
  S4:"Use reported MPa. Nominal percentages in the fatigue tables differ from the static results.",
  S5:"Fatigue ±45° and static 0° raster. Use the stress range printed in the fatigue table.",
  S6:"100 Hz rotating bend, sanded specimens at 60% infill. Temperature was unmonitored. Out-of-band failures are retained and flagged."
};

// The optional table supports leave-one-level-out validation. The MCP
// always uses the packaged data. Tool callers cannot supply a table path.
export function service(input:ServiceRequest,all:Grade[],d:Data=measurements()){
  validate(input);
  const q=input.kind==="fatigue"?stresses(input):input;
  if(specialProcess(q.grade,all)||q.family&&specialProcess(q.family,all))
    return {status:"no_matched_test",request:q,scope:"Expansion or release formulations need their own printed results.",
      next:"Use a measured specimen at the working settings.",sustained:undefined};
  if(q.kind==="temperature")return temperature(q,all);
  const id=identity(q.grade,all),other=q.family?identity(q.family,all):undefined;
  const label=otherKey(id.exact?.grade??id.comparator?.grade??q.grade).replace(/^bambu ?lab /,"bambu ");
  const explicit=q.family?other?.polymer??q.family.trim().toUpperCase():undefined;
  const match=(row:Named)=>otherKey(row.grade)===label;
  const gradeMatch=(row:Named)=>match(row)||otherKey(row.grade.replace(/ \([^()]+\)$/,""))===label;
  let pool:Named[];
  switch(q.kind){
    case "creep":pool=d.creep.filter(x=>q.fixture_mass_g===undefined||x.mass_g===q.fixture_mass_g);break;
    case "dimension":pool=d.dimensions;break;
    case "warp":pool=d.dimensions.filter(x=>!!x.warp);break;
    case "fixture":pool=d.fixtures;break;
    case "weather":pool=d.weather.filter(x=>x.metric===(q.metric??"tensile")&&(!q.regime||x.observations.some(a=>a.regime===q.regime)));break;
    case "fatigue":pool=d.cycles.filter(x=>(!q.mode||x.mode===q.mode)&&
      (!q.nozzle_mm||x.settings.nozzle_mm===q.nozzle_mm)&&(!q.print_speed_mm_s||x.settings.print_speed_mm_s===q.print_speed_mm_s)&&
      (!q.nozzle_c||x.settings.nozzle_C===q.nozzle_c));break;
  }
  const family=id.polymer??pool.find(gradeMatch)?.polymer??d.curves?.find(gradeMatch)?.polymer??explicit??q.grade.trim().toUpperCase();
  if(explicit&&!familyIncludes(explicit,family))throw new Error("Conflicting material family and grade. Check the product label.");
  const candidates=pool.filter(r=>(!q.study||r.source===q.study.toUpperCase())&&
    (!q.treatment||Boolean(r.anneal)===(q.treatment==="annealed")));
  const direct=candidates.filter(gradeMatch);
  const related=direct.length?direct:candidates.filter(r=>key(r.polymer)===key(family));
  const selected=q.treatment?related:related.filter(row=>!row.anneal);
  const alternative=related.length-selected.length;
  const fits=q.kind==="fatigue" && family==="PLA" && (!q.study || q.study.toUpperCase()==="S7") &&
    (!q.nozzle_mm||q.nozzle_mm===.4) && (!q.nozzle_c||q.nozzle_c===240) && (!q.print_speed_mm_s||q.print_speed_mm_s===30) &&
    q.mode!=="rotating_bending_fully_reversed" ? (d.curves??[]).filter(r=>
      (q.mode!=="axial_tension_tension"||r.r>=0)&&
      (q.print_angle_deg===undefined||q.print_angle_deg===r.print_angle_deg)):[];
  if(q.kind==="fatigue"){
    // Keep data from unmatched stress ratios or frequencies as references,
    // behind a matching study. Never substitute them in the curve calculation.
    const sameNum=(a:number,b:number)=>Math.abs(a-b)<=1e-10*Math.max(Math.abs(a),Math.abs(b));
    const penalty=(row:Named)=>{
      const test=row as Series;
      return Number(q.stress_ratio!==undefined&&!sameNum(q.stress_ratio,test.r))+Number(q.frequency_hz!==undefined&&!sameNum(q.frequency_hz,test.hz));
    };
    selected.sort((a,b)=>penalty(a)-penalty(b));
    if(fits.some(match)||q.print_angle_deg!==undefined)selected.length=0;
  }
  if(!selected.length&&!fits.length)return {status:"no_matched_test",request:q,scope:caveat[q.kind],
    ...(alternative?{annealed_available:alternative}:{}),
    next:"Use estimate for a short-term property, or query lab for a test under the actual conditions. Do not substitute another response."};
  const start=q.offset??0;
  const count=q.kind==="fatigue"||q.kind==="weather"?(q.detail?1:3):q.detail?4:6;
  const page=selected.slice(start,start+count);
  const extra=q.kind==="weather"||q.kind==="creep"?selected:page;
  const sources=Object.fromEntries([...new Set([...extra,...fits].map(s=>s.source))].map(k=>{
    const source=d.sources[k];
    return [k,q.detail?source:{url:source.url,...(cycleWarnings[k]?{limit:cycleWarnings[k]}:{})}];
  }));
  const kind=q.kind;
  const rows=page.map(row=>{
    switch(kind){
      case "dimension":case "warp":return dimension(row as Length,q);
      case "fixture":return fixture(row as Fixture);
      case "weather":return weather(row as Weather,q);
      case "fatigue":return {...fatigue(row as Series,q,d.cycles),limit:cycleWarnings[row.source]};
      case "creep":return creep(row as Creep,q,d.creep);
    }
  });
  const summary=q.kind==="weather"?weatherSummary(selected as Weather[],d,q):undefined;
  // An M398 gap change has no unloaded datum. Keep its grade-specific
  // absolute drift on this page and source ratios separately. Do not replace
  // a large-motion warning or a small denominator by borrowing a peer.
  const noDatum=q.kind==="creep" && direct.length>0 && selected.length>0 &&
    selected.every(x=>(x as Creep).reference_mm===undefined&&!(x as Creep).large_motion);
  const ratioRows=noDatum?candidates.filter(r=>key(r.polymer)===key(family)&&!!r.anneal===(q.treatment==="annealed")):selected;
  const spread=q.kind==="creep"?sustained(ratioRows as Creep[],q,d.creep):undefined;
  if(spread)for(const k of spread.studies)if(!sources[k])sources[k]=q.detail?d.sources[k]:{url:d.sources[k].url};
  const context=q.kind==="fixture"?Object.fromEntries([...new Set((page as Fixture[]).map(f=>f.protocol))].map(k=>[k,protocols[k]])):undefined;
  // Finding tests for a grade does not imply that the requested duration
  // or cycle was observed. Keep those distinctions on the compact receipt.
  const curves=fits.length?publishedFits(fits,q):undefined;
  const limits=new Set<string>();
  if(curves){
    if(curves.outside)limits.add(curves.outside);
    for(const fit of curves.fits)if(fit.withheld)limits.add(fit.withheld);
    limits.add("The fitted amplitudes describe 50% survival of the test specimens. They cannot establish a safe service life.");
  }
  for(const row of rows){
    if("different" in row&&row.different?.length)
      limits.add("Some specimens were tested at a different "+row.different.join(" and ")+".");
    if("basis" in row&&row.basis==="nearest_only_outside_range")
      limits.add("The requested stress is outside a tested range. The nearest stress level is for reference only.");
    if("levels" in row&&row.levels.some(level=>"target_outside_observation" in level))
      limits.add("At least one test stopped before the requested cycle count with surviving specimens.");
    if("outside" in row&&row.outside)
      limits.add("The requested hold extends beyond the recorded creep measurements. Longer-duration scenarios are unverified.");
    if("subday" in row&&row.subday)
      limits.add("The sub-day creep response is projected from later readings.");
  }
  return {status:"printed_evidence",...(limits.size?{limits:[...limits]}:{}),match:selected.some(gradeMatch)||fits.some(match)?"reported_grade":"family_reference",request:q,scope:caveat[q.kind],
    ...(alternative?{annealed_available:alternative}:{}),
    ...(summary?{all_products:summary}:{}),...(spread?{sustained:{...spread,ratio_match:noDatum||!direct.length?"family_reference":"reported_grade"}}:{}),...(context?{protocols:context}:{}),
    ...(curves?{published_curves:{...curves,match:fits.some(match)?"reported_grade":"family_reference"}}:{}),
    total:selected.length,...(start+count<selected.length?{next_offset:start+count}:{}),sources,rows};
}
