/** Printed-specimen evidence. A machine preset, a resin family, a measured grade
 * and a calibrated build answer different questions. Never merge moisture states. */
import { readFileSync } from "node:fs";
import {stripGrade} from "./strip-data.js";
import type { Axis, Grade, Sheet } from "./materials.js";

import {key, productKey, otherKey, label, compound, expandedResin, familyIncludes, marketed, qualifiedFamily} from "./grade-labels.js";
export {key};
export type Treatment="as_printed"|"annealed";
type Witness = { treatment?:Treatment; grade:string; polymer:string; url:string; sha256:string; conditioning:string; method:string; moisture?:"dry"|"wet"|"conditioned" };
type Direction = {axis:string;range_mpa:[number,number]};
type Comparator = Witness & Partial<Record<Axis,Direction>> & {
  // Mixed-specimen sheets are shown on request. They supply no axis.
  undirected?:Record<string,unknown>;
  properties?:Partial<Record<Property,{method:string} & Partial<Record<Axis|"as_tested",{axis:string;range:[number,number];conditioning?:string;treatment?:Treatment|null}>>>>;
  other_flexure?:Direction;
  role?:string; axis_unreported_flexural_mpa?:number; hardness_label?:string;
  stress_at_elongation_mpa?:Record<string,Record<string,number>>;
};
let thirdParty:Comparator[] | undefined;
const extra = () => thirdParty ??= JSON.parse(readFileSync(new URL("../../src/cad/comparators.json",import.meta.url),"utf8")) as Comparator[];
const families = JSON.parse(readFileSync(new URL("../../src/cad/families.json",import.meta.url),"utf8")) as {
  aliases:Record<string,string>; families:string[];
};
const alias = new Map(Object.entries(families.aliases).map(([a,b])=>[key(a),b]));
export type Exposure = "indoor"|"dry"|"wet"|"conditioned";
export const exposureInput = {type:"string",enum:["indoor","dry","wet","conditioned"],
  description:"Default indoor (no liquid exposure). Dry, humidity conditioned and water immersed (wet) are distinct. Infer normal use. Ask only if exposure could change the design."};

// Index by the actual published SKU. Multiple documents for a single
// product keep distinct conditions, directions and test methods.
type Index=ReturnType<typeof indexRecords>;
const catalogs=new WeakMap<Grade[],Index>();
function indexRecords(all:Grade[]){
  const map=new Map<string,Grade>();
  const short=new Map<string,Grade>();
  const generic=new Map<string,Grade>();
  const polymers=new Map<string,string>();
  const studies=new Map<string,Comparator[]>();
  for(const p of families.families) polymers.set(key(p),p);
  for(const r of all){
    for(const name of [r.grade,r.id])map.set(key(name),r);
    const plain=key(r.grade.replace(/^(Bambu|Generic) /,""));
    if(!short.has(plain))short.set(plain,r);
    polymers.set(key(r.polymer),r.polymer);
    if(r.grade.startsWith("Generic ")&&!generic.has(r.polymer))generic.set(r.polymer,r);
  }
  for(const r of extra()){
    polymers.set(key(r.polymer),r.polymer);
    const k=key(r.grade);
    studies.set(k,[...(studies.get(k)??[]),r]);
  }
  return {map,short,generic,polymers,studies};
}
function index(all:Grade[]) {
  let idx=catalogs.get(all);
  if(!idx){idx=indexRecords(all);catalogs.set(all,idx);}
  return idx;
}
export function product(value:string,all:Grade[]){
  return index(all).map.get(productKey(value));
}
export function identity(value:string,all:Grade[]) {
  const idx=index(all);
  const exact=product(value,all);
  const name=label(value).replace(/^(bambu(?: lab)?|generic) /,"");
  const comparator=idx.studies.get(otherKey(value))?.[0];
  const short=idx.short.get(name);
  const foam=expandedResin(value);
  const polymer=exact?.polymer ?? comparator?.polymer ?? foam ?? compound(value) ?? (stripGrade(value)?"TPU":undefined) ?? alias.get(name) ?? short?.polymer ?? idx.polymers.get(name) ?? marketed(value) ?? qualifiedFamily(value);
  const recipe=polymer?idx.generic.get(polymer):undefined;
  const role=exact?.role ?? comparator?.role ?? (foam?"foam":undefined) ?? short?.role ?? recipe?.role ??
    (polymer && ["TPE","TPEE","PEBA","TPU","TPU-AMS"].includes(polymer) ? "flexible" : undefined);
  return {exact,comparator,polymer,role,recipe};
}
export function specialProcess(value:string,all:Grade[]) {
  const {polymer,role}=identity(value,all);
  return role==="foam"||role==="support" && polymer!=="HIPS"?role:undefined;
}
export function printedStudies(name:string) {
  return index(empty).studies.get(otherKey(name))?.slice()??[];
}
const empty:Grade[]=[];
const vendors=new Map(Object.entries({
  "3dfuel":["3d fuel"],"prusa":["prusament"],"prusa research":["prusament"],"fiberology":["fiberlogy"],"ninjatek":["fenner drives"],
  "yousu":["guangzhou yousu"],"fiberon":["polymaker fiberon"],
  "basf":["basf forward am ultrafuse","basf ultrafuse","ultrafuse"],"forward am":["basf forward am ultrafuse","basf ultrafuse","ultrafuse"],
  "basf forward am":["basf forward am ultrafuse","basf ultrafuse","ultrafuse"],
  "ultrafuse":["basf forward am ultrafuse","basf ultrafuse"],
}));
export function thirdPartyGrade(vendor:string|undefined,name:string|undefined) {
  if(!name?.trim())return;
  const brand=key(vendor??"");
  const brands=[brand,...(vendors.get(brand)??[])];
  for(const variant of [name,...brands.map(b=>b+" "+name)]){
    const match=printedStudies(variant)[0]?.grade??stripGrade(variant)?.grade;
    if(match && (!brand||brands.some(b=>key(match).startsWith(b+" "))))return match;
  }
}

export type Property = "flexural_modulus_mpa"|"flexural_strength_mpa"|"tensile_modulus_mpa"|"tensile_strength_mpa"|
  "tensile_yield_mpa"|"tensile_break_mpa"|"flexural_at_5pct_mpa"|"flexural_break_mpa"|
  "impact_kj_m2"|"notched_impact_kj_m2"|"hdt_0_45_mpa_c"|"hdt_1_8_mpa_c";
export const methods:Record<Property,string>={
  flexural_modulus_mpa:"ISO 178", flexural_strength_mpa:"ISO 178",
  tensile_modulus_mpa:"ISO 527",tensile_strength_mpa:"ISO 527",
  tensile_yield_mpa:"ISO 527 at yield",tensile_break_mpa:"ISO 527 at break",
  flexural_at_5pct_mpa:"ISO 178 at 5% strain",flexural_break_mpa:"ISO 178 at break",
  impact_kj_m2:"ISO 179 unnotched",notched_impact_kj_m2:"ISO 179 notched",
  hdt_0_45_mpa_c:"ISO 75, 0.45 MPa",hdt_1_8_mpa_c:"ISO 75, 1.8 MPa",
};
// A laboratory filament series answers the effect of loading in one process.
// Keeping it separate prevents use as a commercial or directional modulus.
const hdpeSeries = {
  source:"Pandit et al. (2023), Tables 1–4",
  url:"https://doi.org/10.3390/ma16010180",
  sha256:"9197fa89a9b348b5a2f35df0df3e3b0201a9c654f9253ad13b7b7a453f4c0364",
  method:"ASTM D638 type I shape, 5 mm/min. In-house HDPE with 50–200 µm CF. CreatBot F430, 90% infill, 0.2 mm layers, 20 mm/s, hotend 260 °C, bed 120 °C.",
  axis:"unreported",
  columns:["carbon_wt_pct","tensile_strength_mpa","plus_minus_mpa","tensile_modulus_mpa","plus_minus_modulus_mpa","elongation_pct","plus_minus_elongation_pct"],
  rows:[[0,5.33,.12,95,5,150,10],[2,6.61,.24,145,5,102,6],[6,9.03,.31,180,5,97,5],[10,9.23,.28,220,5,89,5],[14,8.97,.35,310,5,62,3]],
  dynamic:{method:"DMA storage modulus at 23 °C, 1 Hz and 0.03% strain. Dynamic response only, not static bending.",
    carbon_wt_pct:[0,2,6,10,14],storage_mpa:[149.36,157.10,183.03,207.85,313.36]},
  limits:"Comparison within this experiment only. The 0% control is neat HDPE. At 14% the modulus rises but strength levels off and elongation falls. Test spread as reported. Different grade, process and unknown direction. No flexural conversion or H3C preset."
};
type PropertyRow = Witness & {axis:string;range:[number,number];value:number};
export type Estimate = {
  basis:string; grade:string; axis:Axis; polymer?:string; slicer_density_g_cm3?:number; summary:string; limits?:string;
  exposure?: Exposure; flexural_mpa?: [number, number]; property?:Property; unit?:string;
  representative_grade?:string; representative_treatment?:Treatment|"unreported";representative_conditioning?:string;
  representative?:number; range?:[number,number]; coverage?:"single_point"|"one_formulation"|"multiple_formulations";
  room_humidity?:"not_measured"; peer_check?:ReturnType<typeof peerCheck>; witnesses?:PropertyRow[]; comparison_only?:PropertyRow[]; extra_data?:Comparator[]; experimental_comparison?:typeof hdpeSeries;
};
// For an unidentified spool, prefer a peer that did not require a reported
// anneal. Missing treatment metadata remains unreported, never "as printed".
// The overall range still exposes all currently eligible reference tests.
function referenceCenter(rows:PropertyRow[],family:boolean){
  const ordinary=family?rows.filter(w=>w.treatment!=="annealed"):[];
  const pool=ordinary.length?ordinary:rows;
  return [...pool].sort((a,b)=>a.value-b.value)[Math.floor((pool.length-1)/2)];
}
// Estimate how much family substitution mattered in these actual records.
// Withhold the entire grade, every revision, and any shared source. Compare
// representative values only. No normal-distribution or independence claim.
function peerCheck(rows:PropertyRow[],heat:boolean) {
  const grades=new Set(rows.map(w=>w.grade));
  if(grades.size<2)return;
  const errors:number[]=[];
  let inside=0;
  for(const g of grades){
    const hidden=rows.filter(w=>w.grade===g);
    const hashes=new Set(hidden.map(w=>w.sha256));
    const train=rows.filter(w=>w.grade!==g && !hashes.has(w.sha256));
    if(!train.length)continue;
    const actual=referenceCenter(hidden,false).value;
    const prediction=referenceCenter(train,true).value;
    const covered=actual>=Math.min(...train.map(w=>w.range[0]))&&actual<=Math.max(...train.map(w=>w.range[1]));
    if(covered)inside++;
    // A ratio on the Celsius scale is meaningless. Preserve absolute errors.
    errors.push(heat?Math.abs(prediction-actual):Math.max(actual/prediction,prediction/actual));
  }
  if(!errors.length)return;
  const sorted=errors.sort((a,b)=>a-b);
  const median=(sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2;
  const round=(x:number)=>Number(x.toPrecision(4));
  return {
    grades_held_out:errors.length,within_remaining_spread:inside,
    ...(heat?{median_absolute_error_c:round(median),worst_absolute_error_c:round(sorted.at(-1)!)}:
      {median_factor:round(median),worst_factor:round(sorted.at(-1)!)}),
    meaning:"Hide one grade and all editions of that source. Predict its published test center from other grades with this property, orientation and exposure. Small samples and different methods. This describes transfer between references, not your print."
  };
}

function sheetValue(s:Sheet,axis:Axis,property:Property) {
  const block=property.startsWith("hdt_")?s:s[axis];
  const v=(block as unknown as Record<string,number|{value?:number;plus_minus?:number}>|undefined)?.[property];
  return typeof v==="number"?{value:v}:v;
}
function sheetState(s:Sheet) {
  return /(?:\bdried\b|\bdry\b)/i.test(s.conditioning)?"dry" as const:undefined;
}

export function planning(grade:string, axis:Axis, all:Grade[], family?:string,
                         exposure:Exposure="indoor",property:Property="flexural_modulus_mpa",treatment?:Treatment): Estimate {
  const id=identity(grade,all);
  const declared=family ? identity(family,all):undefined;
  const polymer=id.polymer??declared?.polymer;
  if (!polymer || declared?.polymer && !familyIncludes(declared.polymer,polymer)) return {basis:"unspecified",grade,axis,
    summary: polymer?"The stated family conflicts with this grade. Resolve the identity before using its properties.":
      "No reliable polymer match. Keep this spool available and use its declared material or a measured response."};
  const {exact}=id;
  const role=id.role??declared?.role;
  const recipe=exact??id.recipe??declared?.recipe;
  const overview={grade,polymer,axis,exposure,...(recipe?{slicer_density_g_cm3:recipe.profile_density_g_cm3}:{})};
  const directOther=printedStudies(grade);
  const supports=(role==="support" || declared?.role==="support") && polymer!=="HIPS";
  if (supports || role==="foam" || declared?.role==="foam" ||
      (role==="flexible" && property.startsWith("flexural"))) {
    const initial = role==="flexible" && !["foam","support"].includes(declared?.role??"") && property==="flexural_modulus_mpa"
      ? planning(grade,axis,all,family,exposure,"tensile_modulus_mpa",treatment) : undefined;
    const tensile=initial?.range;
    const matchedStrip=stripGrade(grade);
    const initialInfo=matchedStrip ? "Printed strip trace available. " : tensile ? "Initial tensile modulus "+tensile.join("–")+" MPa ("+axis.toUpperCase()+"). No bend conversion. " : "";
    return {...overview,basis:"process",...(directOther.length?{extra_data:directOther}:{}),
      ...(initial?.comparison_only?{comparison_only:initial.comparison_only,limits:"Initial tension examples only, from other grades or conditions. No conversion to flexural stiffness."}:{}),
      summary:role==="support"||declared?.role==="support"?"Use this support for release and surface planning only." :
      role==="foam"||declared?.role==="foam"?"Expansion depends on settings. Compare mass and stiffness on the actual construction.":
      initialInfo+"Use tension at the working elongation or a measured branch for actual motion. Hardness alone cannot predict it."+
        (exact?.reference?.caution?" "+exact.reference.caution:"")};
  }

  const rows:PropertyRow[]=[];
  const heat=property.startsWith("hdt_");
  for(const r of all) {
    if(r.polymer!==polymer || r.role==="support" || r.role==="foam") continue;
    // Different elastomers or hardness grades are not interchangeable.
    if(r.role==="flexible" && r.id!==exact?.id) continue;
    for(const s of [r.reference,r.alternate_reference]) {
      if(!s) continue;
      const v=sheetValue(s,axis,property), val=v?.value;
      const spread=v?.plus_minus??0;
      if(val===undefined || !Number.isFinite(val) || val<=spread) continue;
      rows.push({grade:r.grade,polymer,method:methods[property],axis:heat?"as tested":axis.toUpperCase(),
        url:s.url,sha256:s.sha256,conditioning:s.conditioning,moisture:sheetState(s),
        ...(/\b(?:not annealed|unannealed|as[- ]printed)\b/i.test(s.conditioning)?{treatment:"as_printed" as const}:
          /\bannealed\b/i.test(s.conditioning)?{treatment:"annealed" as const}:{}),value:val,range:[val-spread,val+spread]});
    }
  }
  for(const {xy,z,properties,other_flexure: _other,...source} of extra()) {
    if(source.polymer!==polymer || source.role==="support")continue;
    // Preserve hardness/formulation boundaries even if a flexible comparator
    // publishes an initial slope for the same base resin.
    if(source.role==="flexible" && key(source.grade)!==otherKey(grade))continue;
    const edge=_other && /(?:xz|yz)/i.test(_other.axis)?_other:undefined;
    const v=axis==="z"?z:axis==="edge"?edge:xy;
    const prop=properties?.[property];
    const inferTreatment=(cond?:string)=>cond
      ? (/\b(?:not annealed|unannealed|as[- ]printed)\b/i.test(cond) ? "as_printed" as const : undefined)
      : undefined;
    const inferMoisture=(cond?:string, fallback?:Witness["moisture"]):Witness["moisture"]=>cond
      ? (/\b(?:immersed|water[- ]conditioned|wet)\b/i.test(cond) ? "wet"
        : /\b(?:50%\s*rh|conditioned\b|equilibrated)\b/i.test(cond) ? "conditioned"
        : /\b(?:dried|dry)\b/i.test(cond) ? "dry"
        : fallback)
      : fallback;
    const sourceTreatment=source.treatment??inferTreatment(source.conditioning);
    const directMeasured=prop ? (prop[axis] ?? (heat ? prop.as_tested : undefined)) : undefined;
    const measuredList=directMeasured
      ? [directMeasured]
      : (heat && prop ? [prop.xy,prop.edge,prop.z].filter((m):m is NonNullable<typeof m>=>!!m) : []);
    if(property==="flexural_modulus_mpa" && v) rows.push({...source,treatment:sourceTreatment,axis:v.axis,range:v.range_mpa,
      value:(v.range_mpa[0]+v.range_mpa[1])/2});
    else if(prop&&measuredList.length) {
      for(const measured of measuredList){
        const tr=measured.treatment===null?undefined:measured.treatment??inferTreatment(measured.conditioning)??sourceTreatment;
        rows.push({...source,method:prop.method,axis:measured.axis,range:measured.range,treatment:tr,
          conditioning:measured.conditioning??source.conditioning,
          moisture:inferMoisture(measured.conditioning,source.moisture),
          value:(measured.range[0]+measured.range[1])/2});
      }
    }
  }
  // Nylon at room humidity sits between dried and soaked, so an indoor range
  // takes conditioned specimens, and soaked ones where a grade has no
  // conditioned test. Other resins barely move, so soaked tests stay out.
  const nylon=/^(?:PA|PPA)/.test(polymer);
  const suitable=rows.filter(r=>exposure!=="indoor"?r.moisture===exposure:
    nylon&&!heat?r.moisture!=="wet"||!rows.some(a=>a.grade===r.grade&&a.moisture==="conditioned"):
    r.moisture!=="wet" && r.moisture!=="conditioned");
  // Prefer the as-printed series when the same grade/source also reports annealing.
  const possible=suitable.filter(r=>treatment?r.treatment===treatment:
    r.treatment!=="annealed" || !suitable.some(a=>a.grade===r.grade && a.treatment==="as_printed"));
  const direct=possible.filter(r=>key(r.grade)===otherKey(exact?.grade??grade));
  const matches=direct.length?direct:possible;
  if(!matches.length){
    // Comparisons are visible, but do not become the answer to a question about
    // a different conditioning state, axis, PA matrix or Shore grade.
    const names=polymer==="PA-CF"?["Polymaker Fiberon PA6-CF20","Polymaker Fiberon PA612-CF15","Polymaker Fiberon PA12-CF10"]:
      polymer==="TPU" && !directOther.length && !exact?.reference && !stripGrade(grade)?
        ["Bambu TPU 85A","Bambu TPU 90A","Bambu TPU 95A HF"]: [];
    const examples=names.flatMap(n=>{
      const ref=identity(n,all);
      if((!ref.exact?.reference&&!ref.comparator)||otherKey(n)===otherKey(grade))return [];
      const value=planning(n,axis,all,undefined,exposure,property,treatment);
      return value.witnesses?.filter(r=>key(r.grade)===key(n))??[];
    });
    const offCondition=exposure!=="indoor"||treatment?rows:[];
    const near=offCondition.filter(r=>key(r.grade)===otherKey(exact?.grade??grade));
    const scenarios=examples.length?examples:(near.length?near:offCondition).slice(0,3);
    const noAxis=extra().filter(r=>r.polymer===polymer && r.role!=="flexible" && (r.properties?.[property]?.as_tested?.axis==="unreported"||
      (property==="flexural_modulus_mpa" && r.axis_unreported_flexural_mpa)));
    const related=directOther.length?directOther:noAxis;
    if(polymer==="PE-CF" || polymer==="HDPE-CF") return {...overview,property,basis:"process",
      experimental_comparison:hdpeSeries,
      summary:"Experimental HDPE-CF tension and dynamic storage data only. No matching "+property.replace(/_/g," ")+" for this direction and material. Use a spool measurement for a close decision."};
    return {...overview,property,basis:"process",...(related.length?{extra_data:related}:{}),
      ...(scenarios.length?{comparison_only:scenarios,
        limits:"Separate comparison scenarios only. Resolve the formulation and test conditions before transferring values."}:{}),
      summary:"No matched "+property.replace(/_(mpa|kj_m2)$/,"").replace(/_/g," ")+" for "+polymer+" ("+axis.toUpperCase()+", "+exposure+"). "+
        (scenarios.length?"Comparable tests are available under different grades or conditions.":noAxis.length?"Reported values lack a matching test direction.":"Use a conditional estimate from explicit inputs.")};
  }
  const min=Math.min(...matches.map(r=>r.range[0])),max=Math.max(...matches.map(r=>r.range[1]));
  const variants=new Set(matches.map(m=>m.grade)).size;
  const basis=direct.length?(direct.length===1?"grade":"editions_or_conditions"):"family";
  const label=basis==="grade"?"Published grade":basis==="family"?"Family analogue":"Multiple editions or conditions";
  const unit=heat?"°C":property.endsWith("kj_m2")?"kJ/m²":"MPa";
  const title=property==="flexural_at_5pct_mpa"?"flexural stress at 5%":property==="flexural_modulus_mpa"?"bending modulus":heat?[...new Set(matches.map(m=>m.method))].join(" / "):property.replace(/_(mpa|kj_m2)$/,"").replace(/_/g," ");
  // A real specimen centre nearest the median, never a mean between grades or states.
  const selected=referenceCenter(matches,basis==="family");
  const representative=selected.value;
  const humid=matches.some(r=>r.moisture==="wet"||r.moisture==="conditioned");
  const dryOnly=nylon && exposure==="indoor" && !heat && !humid;
  const note=!nylon || exposure!=="indoor"?"":
    humid && !heat?" Nylon softens as it takes up moisture. The range spans the dried and damp specimens, and normal room humidity falls between them.":
    " Normal indoor service assumed. Nylon softens at room humidity and these specimens were dried or do not state their moisture, so the real part can be much softer.";
  const state=matches.every(r=>r.treatment==="annealed")?" Annealed specimens only.":
    matches.some(r=>r.treatment==="annealed")?" Some specimens were annealed. Inspect the individual records.":
    matches.every(r=>r.treatment==="as_printed")?" As printed.":"";
  const mixed=directOther.some(r=>r.undirected);
  const summary=(mixed?"Grade sheet combines molded and printed samples without a direction. ":"")+label+" · "+(heat?"":axis.toUpperCase()+" ")+title+" "+(min===max?"≈ "+min:min+"–"+max)+" "+unit+"."+note+state;
  const check=basis==="family"?peerCheck(matches,heat):undefined;
  return {...overview,basis,property,unit,representative,representative_grade:selected.grade,
    representative_treatment:selected.treatment??"unreported",representative_conditioning:selected.conditioning,range:[min,max],witnesses:matches,
    ...(dryOnly?{room_humidity:"not_measured" as const}:{}),
    ...(check?{peer_check:check}:{}),
    ...(directOther.some(r=>r.undirected || r.stress_at_elongation_mpa || (r.other_flexure && property==="flexural_modulus_mpa"))?{extra_data:directOther}:{}),
    ...(property==="flexural_modulus_mpa"?{flexural_mpa:[min,max] as [number,number]}:{}),summary,
    coverage:min===max?"single_point":variants===1?"one_formulation":"multiple_formulations",
    limits:"Observed test spread only. A reference point has no reported spread. One formulation cannot bound a family. The representative value comes from one reported test. No design allowable, service-temperature rating, or calibrated confidence interval."};
}

