import { readFileSync } from "node:fs";
import { fit } from "./mechanics.js";

type Range = [number,number];
type Row = {id:string; pin:string; disc:string; fixture:"original"|"revised"; mount_issue?:true; mu:Record<string,number>};
type Table = { author:string; source:string; license:string; changes:string; runs:Row[] };
let table:Table|undefined;
const clean=(name:string)=>name.trim().toLowerCase().replace(/[\s_-]+/g," ");
export function sliding(q:{pin?:string;disc?:string;speed_mm_s?:number;fixture?:"original"|"revised"}) {
  const {author,source,license,changes,runs}=table??=JSON.parse(readFileSync(new URL("../../src/cad/sliding.json",import.meta.url),"utf8")) as Table;
  const reference={author,source,license,changes,
    method:"Flat 10 mm FFF pin, 40 mm disc, radius 15 mm, 50 N. Ramp 10–200 mm/s over at most 60 min. One lot per filament. Kinetic coefficient, never static grip.",
    grades:[...new Set(runs.map(r=>r.pin))],speeds_mm_s:[20,30,60,90]};
  if(q.pin===undefined && q.disc===undefined && q.speed_mm_s===undefined)return {status:"catalog",...reference};
  if(!q.pin||!q.disc||q.speed_mm_s===undefined)throw new Error("Provide an ordered pin, disc and speed from sliding {}.");
  const speed=q.speed_mm_s;
  const matches=runs.filter(r=>clean(r.pin)===clean(q.pin!)&&clean(r.disc)===clean(q.disc!));
  const valid=(r:typeof runs[number])=>!r.mount_issue && Number.isFinite(r.mu[speed]);
  const fixture=q.fixture??(matches.some(r=>r.fixture==="revised"&&valid(r))?"revised":"original");
  const selected=matches.filter(r=>r.fixture===fixture);
  const samples=selected.filter(r=>Number.isFinite(r.mu[speed])).map(r=>({id:r.id,mu:r.mu[speed],mount_issue:!!r.mount_issue}));
  const usable=samples.filter(r=>!r.mount_issue);
  const data=usable.map(r=>r.mu);
  const info={...reference,pin:q.pin,disc:q.disc,speed_mm_s:speed,fixture,samples,
    omitted_ids:selected.filter(r=>!Number.isFinite(r.mu[speed])).map(r=>r.id),
    revised_available:matches.some(r=>r.fixture==="revised"),
    fixtures_at_speed:[...new Set(matches.filter(valid).map(r=>r.fixture))]};
  // A run that stopped before this speed is censored. It must not turn into a zero or a lower-speed replacement.
  if(!data.length)return {status:"unknown",...info,next:"No matched, unflagged reading at this speed and fixture. Preserve wear stops. Do not reverse pin and disc."};
  return {status:"test_reference",...info,kinetic_mu:data.reduce((a,b)=>a+b,0)/data.length,
    observed_range:[Math.min(...data),Math.max(...data)],count:data.length,
    limits:"Observed spread only. A single run gives no repeatability. Fixture changes, surface state, load, speed history and wear all limit transfer."};
}

type Restraint = {
  source:string;conditions:string;grade:string;counterface:string;
  fit:Parameters<typeof fit>[0];
  left_n_per_mm:Range;right_n_per_mm:Range;
  static_mu?:Range; residual_force_fraction?:Range;
  demand_n:Range;
  travel_limit_mm?:number;
};
const bounds=(v:Range)=>{if(v[0]>v[1])throw new Error("Expected increasing bounds.");return v;};
/** Parallel jaws, free centering, no bending moment or external normal force. Two effective normal
 * springs in series. Total available static friction is the sum at their two contacts.
 */
export function contact(q:Restraint) {
  const size=fit(q.fit);
  const closure:Range=[Math.max(0,-size.clearance_mm[1]),Math.max(0,-size.clearance_mm[0])];
  const left=bounds(q.left_n_per_mm),right=bounds(q.right_n_per_mm),load=bounds(q.demand_n);
  const residual=bounds(q.residual_force_fraction??[1,1]);
  const stiffness=left.map((k,i)=>1/(1/k+1/right[i]));
  const normal=closure.map((x,i)=>x*stiffness[i]*residual[i]);
  const travel=Math.max(closure[1]*right[1]/(left[0]+right[1]),closure[1]*left[1]/(right[0]+left[1]));
  const facts={grade:q.grade,counterface:q.counterface,source:q.source,conditions:q.conditions,fit:size,
    demand_n:load,total_closure_mm:closure,worst_single_jaw_travel_mm:travel,
    time_basis:q.residual_force_fraction?"stated hold conditions":"initial response only",
    limits:"Opposed flat contacts, same surface pair, freely centered body and prescribed closure. Effective secant stiffness at this travel and rate. No latch, peel, eccentric moment, impact, adhesion or safety factor included."};
  if(q.travel_limit_mm!==undefined&&travel-q.travel_limit_mm>size.numerical_roundoff_mm+8*Number.EPSILON*travel)return {status:"outside_model",...facts,next:"Motion exceeds the supported load–travel segment."};
  const noForce=normal[1]===0;
  const forces={...facts,normal_per_face_n:normal,required_static_mu_for_worst_case:load[1]===0?0:normal[0]>0?load[1]/(2*normal[0]):null};
  if(!noForce&&!q.static_mu)return {status:"unknown",...forces,next:"Use a first-slip bound for this pair. A sliding test or a hardness value cannot supply it."};
  const mu=bounds(q.static_mu??[0,0]);
  const capacity=normal.map((n,i)=>2*n*mu[i]);
  // A difference of two large dimensions can lose precision relative to
  // the jaw closure. Carry that arithmetic scale through force and friction,
  // independently of any physical tolerances supplied by the user.
  const margin=capacity.map((force,i)=>{
    const demand=load[1-i];
    const epsilon=2*mu[i]*stiffness[i]*residual[i]*size.numerical_roundoff_mm+
      16*Number.EPSILON*Math.max(force,demand);
    return Math.abs(force-demand)<=epsilon ? 0 : force-demand;
  });
  return {status:"screen",...forces,friction_capacity_n:capacity,margin_n:margin,
    outcome:margin[1]<0?"insufficient":margin[0]>0?"positive_margin":"uncertain",
    mechanism:noForce?"no_preload":normal[0]===0?"possible_gap":"interference"};
}
