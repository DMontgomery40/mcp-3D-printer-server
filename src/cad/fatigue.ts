import type {ServiceRequest} from "./service.js";

type Named={source:string;grade:string;polymer:string};
type Point={amplitude_mpa:number;min_mpa?:number;max_mpa?:number;cycles:number;outcome:string};
export type Series=Named & {mode:string;r:number;hz:number;settings:Record<string,unknown>;specimens:Point[]};
export type Curve=Named & {r:number;hz:number;print_angle_deg:number;uts_mpa:number;k:number;reference_cycles:number;amplitude_at_reference_mpa:number};
const round=(v:number)=>Number(v.toPrecision(7));
const equal=(a:number,b:number)=>Math.abs(a-b)<=1e-10*Math.max(Math.abs(a),Math.abs(b));

/** Kaplan-Meier product limit on one amplitude and process. In a tie failures
 * precede run-outs. For uncensored points use a separate center on log life.
 * With two specimens a KM median is the first failure, not a typical midpoint. */
export function endurance(points:Point[],target?:number){
  if(!points.length)throw new Error("No fatigue specimens.");
  const byCycle=new Map<number,{failed:number;stopped:number}>();
  for(const p of points){
    const b=byCycle.get(p.cycles)??{failed:0,stopped:0};
    if(p.outcome==="runout")b.stopped++;else b.failed++;
    byCycle.set(p.cycles,b);
  }
  const bins=[...byCycle].sort(([a],[b])=>a-b);
  let atRisk=points.length,s=1,median:number|undefined,failures=0,throughTarget=1;
  for(const [n,events] of bins){
    s*=(atRisk-events.failed)/atRisk;
    // The product of rounded survival fractions may end one ulp above
    // half. Account for rounding at each time step so further run-outs
    // cannot hide a median already reached at exactly 50% survival.
    if(s<=.5+bins.length*Number.EPSILON&&median===undefined)median=n;
    if(target!==undefined&&n<=target)throughTarget=s;
    failures+=events.failed;
    atRisk-=events.failed+events.stopped;
  }
  const last=bins[bins.length-1][0];
  const flagged=points.filter(p=>p.outcome==="failure_out_of_scatter_band").length;
  const a=points.map(p=>p.cycles).sort((a,b)=>a-b);
  const center=Math.sqrt(a[Math.floor((a.length-1)/2)]*a[Math.floor(a.length/2)]);
  return {n:points.length,failed:failures,censored:points.length-failures,flagged_failures:flagged,
    min_observed_cycles:a[0],max_observed_cycles:last,
    ...(median===undefined?{}:{observed_median_cycles:median}),
    ...(a.length<3?{sparse:true,observed_cycles:a}:{}),
    ...(!flagged&&failures===a.length?{log_center_cycles:round(center)}:{}),
    ...(target===undefined?{}:target>last&&s>0?{target_cycles:target,target_outside_observation:true}:
      {target_cycles:target,observed_survival_fraction:round(throughTarget)})};
}

function byStress(row:Series,q:ServiceRequest){
  const bins=new Map<number,Point[]>();
  for(const point of row.specimens){
    const a=point.amplitude_mpa;
    bins.set(a,[...(bins.get(a)??[]),point]);
  }
  return [...bins].sort(([a],[b])=>a-b).map(([amplitude_mpa,points])=>({
    amplitude_mpa,...endurance(points,q.target_cycles),...(q.detail?{points}:{})
  }));
}
type Level=ReturnType<typeof byStress>[number];
function between(a:Level,b:Level,amp:number){
  const n1=a.log_center_cycles,n2=b.log_center_cycles;
  if(!n1||!n2||n1<n2)return;
  const w=Math.log(amp/a.amplitude_mpa)/Math.log(b.amplitude_mpa/a.amplitude_mpa);
  return Math.round(n1*Math.exp(w*Math.log(n2/n1)));
}
function predict(levels:Level[],requested:number){
  const match=levels.find(x=>equal(requested,x.amplitude_mpa));
  if(match)return match.log_center_cycles;
  const hi=levels.findIndex(x=>x.amplitude_mpa>=requested);
  return hi<1?undefined:between(levels[hi-1],levels[hi],requested);
}

// Delete one complete interior stress level at a time. The reference target
// is the log median of its unflagged uncensored repeats. No within-level
// specimen leaks into either neighbor. This checks interpolation only.
function check(rows:Series[],mode:string){
  const factors:number[]=[];
  let tested=0;
  for(const row of rows){
    if(row.mode!==mode)continue;
    const levels=byStress(row,{grade:row.grade,kind:"fatigue"});
    for(let j=1;j+1<levels.length;j++){
      const target=levels[j],n=target.log_center_cycles;
      ++tested;
      const interpolated=between(levels[j-1],levels[j+1],target.amplitude_mpa);
      const estimate=interpolated?Number(interpolated.toPrecision(3)):undefined;
      if(n&&estimate)factors.push(Math.max(n/estimate,estimate/n));
    }
  }
  if(!factors.length)return;
  factors.sort((a,b)=>a-b);
  const mid=(factors[Math.floor((factors.length-1)/2)]+factors[Math.floor(factors.length/2)])/2;
  return {eligible:tested,compared:factors.length,median_factor:round(mid),worst_factor:round(factors.at(-1)!),
    meaning:"Hide a whole interior stress level per series of this mode. Clean targets and neighbors only. Error within fixtures, not transfer to your part or a confidence bound."};
}

export function stresses(q:ServiceRequest){
  const lo=q.min_mpa,hi=q.max_mpa;
  if(hi===undefined&&lo===undefined)return q;
  if(hi===undefined||lo===undefined||lo>=hi||lo< -hi||lo/hi>=1||!Number.isFinite(lo/hi))
    throw new Error("Supply the signed minimum and positive maximum stresses together, with −1 ≤ R < 1.");
  if(q.amplitude_mpa!==undefined||q.stress_ratio!==undefined)throw new Error("Use either minimum and maximum or amplitude and stress ratio.");
  return {...q,amplitude_mpa:(hi-lo)/2,stress_ratio:lo/hi};
}

/** Compare three explicit alternatives rather than silently applying a
 * mean stress correction to a polymer. Keep frequency as tested. */
function sensitivity(row:Series,q:ServiceRequest,levels:Level[]){
  const r=q.stress_ratio??row.r;
  if(!q.amplitude_mpa||row.mode!=="axial_tension_tension"||r<0||r>.3||row.r<0||row.r>.3)return;
  if(q.frequency_hz!==undefined&&q.frequency_hz>10)return;
  // a=(1-R)*peak/2. Constant elastic SWT product is a*peak.
  const scale=(1-row.r)/(1-r);
  const inputs:Array<[string,number]>=[["same_amplitude",1]];
  if(scale!==1)inputs.push(["same_peak",scale],["same_elastic_SWT",Math.sqrt(scale)]);
  const cases=inputs.map(([assumption,m])=>{
    const amp=q.amplitude_mpa!*m,cycles=predict(levels,amp);
    return {assumption,reference_amplitude_mpa:round(amp),...(cycles?{fixture_cycles:Number(cycles.toPrecision(3))}:{unresolved:true})};
  });
  return {at_test_hz:row.hz,at_test_r:row.r,cases,
    meaning:"Mean-stress sensitivity in the published axial test. SWT holds amplitude × peak constant (linear elastic assumption). No correction for frequency, heating or dwell. These are fixture scenarios only."};
}
export function fatigue(row:Series,q:ServiceRequest,others:Series[]){
  const {specimens,...context}=row;
  const all=byStress(row,q);
  // Authors tabulate peaks, valleys and amplitude at different precision.
  // Match the reported pair verbatim before reconstructing a rounded R. In
  // particular, S5 labels 3.06 / 15.3 MPa as 6.115 MPa. No fuzzy R window.
  const paired=q.min_mpa===undefined||q.max_mpa===undefined?undefined:specimens.find(p=>
    p.min_mpa!==undefined&&p.max_mpa!==undefined&&equal(p.min_mpa,q.min_mpa!)&&equal(p.max_mpa,q.max_mpa!));
  if(paired)q={...q,amplitude_mpa:paired.amplitude_mpa,stress_ratio:row.r};
  const requested=q.amplitude_mpa;
  const mismatch:string[]=[];
  if(q.stress_ratio!==undefined&&!equal(q.stress_ratio,row.r))mismatch.push("stress ratio");
  if(q.frequency_hz!==undefined&&q.frequency_hz!==row.hz)mismatch.push("frequency");
  const scenario=mismatch.length?sensitivity(row,q,all):undefined;
  const base={...context,...(paired?{reported_pair:{min_mpa:paired.min_mpa,max_mpa:paired.max_mpa,
      reported_r:row.r,reported_amplitude_mpa:paired.amplitude_mpa,method:"Matched tabulated minimum and maximum before rounding."}}:{}),
    ...(mismatch.length?{different:mismatch}:{}),...(scenario?{sensitivity:scenario}:{}),
    ...(q.stress_ratio===undefined||q.frequency_hz===undefined?{assumed_test_conditions:{
      ...(q.stress_ratio===undefined?{stress_ratio:row.r}:{}),...(q.frequency_hz===undefined?{frequency_hz:row.hz}:{})}}:{}),
    reported_amplitude_mpa:[all[0].amplitude_mpa,all[all.length-1].amplitude_mpa]};
  if(requested===undefined)return {...base,levels:all};
  const exact=all.find(x=>equal(x.amplitude_mpa,requested));
  if(exact)return {...base,levels:[exact],basis:mismatch.length?"different_conditions":"tested_amplitude"};
  const hi=all.findIndex(x=>x.amplitude_mpa>=requested);
  if(hi<1)return {...base,levels:[all[hi<0?all.length-1:0]],basis:"nearest_only_outside_range",
    trend:hi<0?"Higher stress generally shortens life under the same loading. No numeric extension.":
      "Lower stress generally increases life under the same loading. No endurance limit follows."};
  const a=all[hi-1],b=all[hi],pair={...base,levels:[a,b]};
  const cycles=between(a,b,requested);
  if(mismatch.length||!cycles)return {...pair,basis:"bracket_only"};
  const error=check(others,row.mode);
  return {...pair,basis:"within_fixture_log_log",interpolated_fixture_cycles:Number(cycles.toPrecision(3)),
    ...(error?{interpolation_check:error}:{}),
    ...(Math.min(a.n,b.n)<3?{sparse:"At least one endpoint has fewer than three specimens."}:{})};
}

// Independent fits to flat PLA tests. Their output is stress amplitude for
// a target life. Never synthesize individual failures from a fitted S–N curve.
export function publishedFits(rows:Curve[],q:ServiceRequest){
  const target=q.target_cycles??2000000;
  const usable=target>=500&&target<=2000000;
  // Fully reversed and zero-to-tension cycles of the same amplitude
  // have different peaks and means. Select the requested ratio before
  // offering a fitted amplitude.
  const matched=rows.filter(row=>q.stress_ratio===undefined||equal(row.r,q.stress_ratio));
  const differentRatio=matched.length===0;
  const differentFrequency=q.frequency_hz!==undefined&&q.frequency_hz!==10;
  return {source:"S7",grade:"New Verbatim PLA",test:"Ultimaker 2 Extended+, white 2.85 mm. Flat, 100%, 0.4 nozzle, 0.1 layers, 240/60 °C, 30 mm/s. Axial at 10 Hz, room temperature.",
    basis:"Table 1, fitted 50% survival amplitude at N = 2 million, slope k. At target N use A × (2000000/N)^(1/k). No raw counts inferred.",
    scope:"Reported angle to bed axis, raster ±45° to bed. Table 1 and figure captions use 0/30/45, text also says 0/45/90. Applies only to this printed series.",
    target_cycles:target,...(!usable?{outside:"Outside 500 to 2 million cycles."}:{}),
    ...(differentFrequency?{different_frequency:true}:{}),
    ...(differentRatio?{different_load_ratio:true}:{}),
    fits:(differentRatio?rows:matched).map(({r,print_angle_deg:angle,amplitude_at_reference_mpa:a,k,...rest})=>{
      if(differentFrequency||differentRatio){
        const mismatch=[...(differentRatio?["stress ratio"]:[]),...(differentFrequency?["frequency"]:[])];
        return {r,angle,withheld:"No fitted amplitude at the requested "+mismatch.join(" and ")+".",hz:rest.hz};
      }
      const amp=a*(rest.reference_cycles/target)**(1/k);
      const peak=2*amp/(1-r);
      const permitted=peak<rest.uts_mpa;
      return {r,angle,...(usable&&permitted?{amplitude_mpa:round(amp),peak_mpa:round(peak)}:{}),
        ...(usable&&!permitted?{withheld:"Peak reaches the reported static tensile strength.",uts_mpa:rest.uts_mpa}:{}),
        ...(q.detail?{...rest,k,amplitude_at_reference_mpa:a}:{})};
    })};
}
