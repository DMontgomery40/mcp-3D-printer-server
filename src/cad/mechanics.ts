/** Bounded analytical screens and paired measurements. mm, N, s, MPa (= N/mm²).
 * Deliberately separate evidence for fit, friction, elastic motion and transfer.
 * None of these results certifies part strength or authorizes a print.
 */
import {printedBeam,sectionDemand,denseControl,measuredBeam,shearRatio,type PrintedLoad} from "./printed-section.js";
import { elastica, fractionAtTime, stack, tipResponse } from "./response.js";
import type { Exposure, Treatment } from "./estimate.js";
import type { Axis, Grade } from "./materials.js";

type Range = [number, number];
type Section = { span_mm: number; width_mm: number; thickness_mm: number };
type Stock = { exposure?:Exposure; treatment?:Treatment; grade: string; family?: string; axis: Axis; sheet_sha256?: string };
type Trace = { source: string; conditions: string };
const unknown = (next: string) => ({ status: "unknown" as const, next });
function ordered([lo, hi]: Range): Range {
  if (lo > hi) throw new Error("Expected [low, high] in increasing order.");
  return [lo, hi];
}
const trace = ({ source, conditions }: Trace) => ({ source, conditions, provenance: "caller-supplied" });
const section = ({ span_mm, width_mm, thickness_mm }: Section) => ({ span_mm, width_mm, thickness_mm });
const stiffness = ({ span_mm, width_mm, thickness_mm }: Section) =>
  width_mm * thickness_mm ** 3 / (4 * span_mm ** 3); // k/E for a clamped rectangular section
const inertia = ({ width_mm, thickness_mm }: Section) => width_mm * thickness_mm ** 3 / 12;
const gravity = 0.00980665; // N per gram

type Resolver = (grade: string) => Grade | undefined;
type Plan = (grade:string, axis:Axis, family?:string, exposure?:Exposure, treatment?:Treatment,
  property?:"flexural_modulus_mpa"|"tensile_modulus_mpa") => ReturnType<typeof import("./estimate.js").planning>;
function modulus(stock: Stock, resolve: Resolver, plan: Plan) {
  const r = resolve(stock.grade);
  const evidence = plan(stock.grade,stock.axis,stock.family,stock.exposure,stock.treatment);
  if(stock.family && evidence.basis==="unspecified") return unknown(evidence.summary);
  const estimate=()=>{
    if(!evidence.flexural_mpa || !evidence.representative) return unknown(evidence.summary);
    const [low,high]=evidence.flexural_mpa;
    return {status:"estimate" as const,grade:stock.grade,axis:stock.axis,low,high,
      coverage:evidence.coverage,modulus_mpa:evidence.representative,evidence};
  };
  if (!r?.reference) return stock.sheet_sha256 ? unknown("No matching sheet for " + stock.grade + ".") : estimate();
  if (r.role === "support") return unknown("Use release and surface evidence on the mating substrate. No service stiffness.");
  if (r.role === "foam") return unknown("Measure the expanded part at the actual temperature, flow and toolpath.");
  if (r.role === "flexible") return unknown("Use a force–displacement branch at the working temperature, rate and dwell. No conversion from Shore or elongation.");
  const options = [r.reference, ...(r.alternate_reference ? [r.alternate_reference] : [])];
  const sheet = stock.sheet_sha256 ? options.find(s => s.sha256 === stock.sheet_sha256) : r.reference;
  if (!sheet) return unknown("No matching sheet hash for " + r.grade + ".");
  const E = sheet[stock.axis]?.flexural_modulus_mpa;
  // One sheet holds one moisture state. Use the damp tests as well when they exist.
  const damp=!stock.sheet_sha256 && (stock.exposure??"indoor")==="indoor" &&
    evidence.witnesses?.some(w=>w.moisture==="wet"||w.moisture==="conditioned");
  const fallback=()=>stock.sheet_sha256 ? unknown("This sheet lacks matched bending data for this axis and exposure.") : estimate();
  if(damp || !E || E.plus_minus===undefined || E.value<=E.plus_minus ||
     !evidence.witnesses?.some(s=>s.sha256===sheet.sha256 && s.grade===r.grade)) return fallback();
  if(!stock.sheet_sha256 && options.some(s=>{
    const other=s[stock.axis]?.flexural_modulus_mpa;
    return other?.value!==E.value || other.plus_minus!==E.plus_minus;
  })) return estimate();
  return {
    status: "reference" as const, grade: r.grade, axis: stock.axis,
    modulus_mpa: E.value, low: E.value - E.plus_minus, high: E.value + E.plus_minus,
    url: sheet.url, sheet_sha256: sheet.sha256, conditioning: sheet.conditioning,
    treatment:evidence.witnesses?.find(w=>w.sha256===sheet.sha256&&w.grade===r.grade)?.treatment??"unreported",
    ...(evidence.room_humidity?{room_humidity:evidence.room_humidity}:{}),
    exposure:stock.exposure??"indoor", ...(evidence.summary.includes("humidity")?{note:evidence.summary}:{}),
  };
}

function tensileSmallStrainScenario(
  q: PrintedLoad & Stock & { core?: Stock & { thickness_mm: number } },
  resolve: Resolver,
  plan: Plan,
) {
  if (q.core) return undefined;
  if (q.printed && q.printed.infill_percent !== 100) return undefined;
  if (q.fixture !== undefined && q.fixture !== "cantilever") return undefined;
  if (!(Number.isFinite(q.span_mm) && Number.isFinite(q.width_mm) && Number.isFinite(q.thickness_mm) &&
        q.span_mm > 0 && q.width_mm > 0 && q.thickness_mm > 0 && q.span_mm >= 16 * q.thickness_mm)) {
    return undefined;
  }
  const byForce = q.force_n !== undefined;
  const loadVal = byForce ? q.force_n : q.travel_limit_mm;
  if (loadVal === undefined || !Number.isFinite(loadVal) || loadVal <= 0) return undefined;

  const r = resolve(q.grade);
  if (r?.role === "support" || r?.role === "foam") return undefined;

  const tensile = plan(q.grade, q.axis, q.family, q.exposure, q.treatment, "tensile_modulus_mpa");
  if (tensile.basis !== "grade" || !tensile.range) return undefined;

  const witnesses = tensile.witnesses ?? [];
  const witness = q.sheet_sha256
    ? witnesses.find((w) => w.sha256 === q.sheet_sha256)
    : witnesses[0];
  if (!witness) return undefined;

  // The displayed range and the cited test must refer to the same specimen series.
  let range: Range = [...witness.range];
  if (q.sheet_sha256 && r?.reference) {
    const sheets = [r.reference, ...(r.alternate_reference ? [r.alternate_reference] : [])];
    const exactSheet = sheets.find((s) => s.sha256 === q.sheet_sha256);
    const e = exactSheet?.[q.axis]?.tensile_modulus_mpa;
    if (!e || e.plus_minus === undefined || e.value <= e.plus_minus) return undefined;
    range = [e.value - e.plus_minus, e.value + e.plus_minus];
  }
  if (!(range[0] > 0 && range[1] >= range[0] && Number.isFinite(range[0]) && Number.isFinite(range[1]))) {
    return undefined;
  }

  const el = elastica({
    grade: witness.grade,
    span_mm: q.span_mm,
    thickness_mm: q.thickness_mm,
    width_mm: q.width_mm,
    modulus_mpa: range,
    ...(byForce ? { force_n: loadVal } : { travel_mm: loadVal }),
    source: witness.url ?? witness.grade,
    conditions: [witness.method, witness.axis, witness.conditioning ?? (q.exposure ?? "indoor")].filter(Boolean).join("; "),
  });
  // Strictly stay within response.elastica's 2% small-strain linear-modulus domain.
  if (el.status !== "screen") return undefined;

  const tipDeg = el.bounds.map((b) => b.tip_rotation_deg).sort((a, b) => a - b) as Range;
  return {
    status: "sensitivity_scenario" as const,
    basis: "initial_tensile_modulus_elastica" as const,
    grade: witness.grade,
    axis: q.axis,
    exposure: q.exposure ?? "indoor",
    treatment: witness.treatment ?? "unreported",
    method: witness.method ?? "uniaxial tensile modulus (small-strain elastica)",
    modulus_mpa: range,
    ...(witness.url ? { url: witness.url } : {}),
    ...(witness.sha256 ? { sheet_sha256: witness.sha256 } : {}),
    ...(witness.conditioning ? { conditioning: witness.conditioning } : {}),
    mode: byForce ? ("force_n" as const) : ("travel_limit_mm" as const),
    force_n: el.force_n,
    travel_mm: el.travel_mm,
    max_root_strain: el.max_root_strain,
    tip_rotation_deg: tipDeg,
    limits:
      "Small-strain scenario only (≤2% root strain). The input is an initial tensile modulus, not a flexural measurement. The calculation assumes a symmetric response and omits rate, dwell, creep and softening. It provides no stiffness guarantee or pass rating. Check a printed beam at the intended load and duration for precise force or deflection.",
  };
}

export function beam(q: PrintedLoad & Stock & { core?: Stock & { thickness_mm: number } }, resolve: Resolver, plan: Plan) {
  if(q.force_n===undefined && q.travel_limit_mm===undefined)
    throw new Error("Supply force_n, a travel_limit_mm target, or both.");
  if(q.measured_section){
    if(q.printed || q.core || q.sheet_sha256)throw new Error("Measured EI describes the complete section. Do not apply another core, construction or sheet.");
    return measuredBeam(q,q.measured_section);
  }
  if(q.printed && q.core)throw new Error("A layered core and a sparse construction require separate section models.");
  const control=denseControl(q);
  if(control && q.sheet_sha256)throw new Error("Use either a matching solid control or a published sheet.");
  const face=control??modulus(q,resolve,plan);
  if(face.status==="unknown"){
    // Keep an unknown material unknown. For a rectangular single-grade
    // section the design target still gives a useful, testable number, and
    // when exact grade/axis/condition initial tensile data exists inside the
    // small-strain elastica domain, attach a separate sensitivity scenario.
    const scenario=tensileSmallStrainScenario(q,resolve,plan);
    if(q.core||q.sheet_sha256)return scenario?{...face,tensile_small_strain_scenario:scenario}:face;
    return {...face,requirements:sectionDemand(q),optional_test:"section" as const,
      ...(scenario?{tensile_small_strain_scenario:scenario}:{})};
  }
  if(!q.core){
    const result=printedBeam(q,face);
    if(!q.printed && !q.fixture && face.status==="reference" && "bending_only_mm" in result && q.span_mm>=16*q.thickness_mm)
      // Legacy status describes the source of E. The part response is calculated.
      return {...result,status:"reference" as const,prediction_status:"estimate" as const};
    return result;
  }
  const stock={...q.core,exposure:q.core.exposure??q.exposure,treatment:q.core.treatment??q.treatment};
  const core=modulus(stock,resolve,plan);
  if(core.status==="unknown")return core;
  const {span_mm:L,width_mm:b,thickness_mm:t}=q;
  const fraction=q.core.thickness_mm/t;
  if(fraction>=1)throw new Error("The centered core must leave positive thickness in both skins.");
  const w=fraction**3;
  const bending=(s:number,c:number)=>(1-w)*s+w*c;
  const equivalent={low:bending(face.low,core.low),high:bending(face.high,core.high),
    modulus_mpa:bending(face.modulus_mpa,core.modulus_mpa)};
  const same=face.grade===core.grade && face.axis===core.axis && face.low===core.low && face.high===core.high;
  const pairs=same?[[face.low,core.low],[face.high,core.high]]:
    [face.low,face.high].flatMap(s=>[core.low,core.high].map(c=>[s,c]));
  // Unit shear compliance is load-independent. Vary E and transverse G
  // together within each material and keep a repeated grade correlated.
  // At fixed travel a stiffer neighbouring layer drives more force
  // through a compliant layer. Distinct materials can have different G/E.
  const shearCases=same ? [[0,0],[1,1]] : [[0,0],[0,1],[1,0],[1,1]];
  const facePolymer="evidence" in face?face.evidence?.polymer:undefined;
  const corePolymer="evidence" in core?core.evidence?.polymer:undefined;
  const layerCases=pairs.flatMap(([s,c])=>shearCases.map(([i,j])=>{
    const skin={grade:q.grade,thickness_mm:(t-stock.thickness_mm)/2,e_mpa:s,shear_mpa:s*shearRatio(q,facePolymer)[i]};
    const middle={grade:stock.grade,thickness_mm:stock.thickness_mm,e_mpa:c,shear_mpa:c*shearRatio(stock,corePolymer)[j]};
    const value=stack({load:"cantilever",force_n:1,span_mm:L,width_mm:b,layers:[skin,middle,skin],
      source:"Directional sensitivity",conditions:"Uniform bonded layers"});
    if(!("shear_compliance_per_n" in value)||!value.shear_compliance_per_n)throw new Error("Unresolved shear compliance.");
    const K=1/value.shear_compliance_per_n;
    // The unit-load effective stiffness averages shear energy over the section.
    // Keep peak layer shear AND outer bending strain across every realizable
    // (face, core, G/E) combination at the prescribed load or stroke.
    const D=value.rigidity_n_mm2;
    const three=q.fixture==="three_point";
    const tip=three?undefined:tipResponse(L,D,K,t/2,q.force_n,q.force_n===undefined?q.travel_limit_mm:undefined);
    const load=q.force_n??(three?q.travel_limit_mm!/(L**3/(48*D)+L/(4*K)):tip?.force_n);
    const bendStrain=three?(load===undefined?undefined:load*L*t/(8*D)):tip?.root_strain;
    const travel=three?(load===undefined?undefined:load*(L**3/(48*D)+L/(4*K))):tip?.travel_mm;
    return {K,D,skinE:s,coreE:c,
      peak:load===undefined||value.max_shear_strain===undefined?undefined:value.max_shear_strain*load/(three?2:1),
      bendStrain,
      exceedsThree:three&&travel!==undefined&&travel>.05*L};
  }));
  if(layerCases.some(c=>c.peak===undefined || !Number.isFinite(c.peak) || c.peak>.05))
    return {...unknown("Local layer shear exceeds the 5% linear screen or is unresolved. Use a measured section response at this load or stroke."),
      evidence:[face,core]};
  if(layerCases.some(c=>c.bendStrain===undefined || !Number.isFinite(c.bendStrain) || c.bendStrain>.02 || c.exceedsThree))
    return {...unknown("A realizable skin/core stiffness combination exceeds the 2% bending strain screen or small-motion limit. Use a measured section response at this load or stroke."),
      evidence:[face,core]};
  const kga=layerCases.map(c=>c.K);
  const maxLayerShear=Math.max(...layerCases.map(c=>c.peak!));
  const result=printedBeam(q,equivalent,{skin:face,core,shear:[Math.min(...kga),Math.max(...kga)]});
  // Mixed stiffness cases can govern even when the soft/soft and stiff/stiff
  // travel endpoints do not. Strain varies linearly through the bonded stack.
  // Match the reported small-motion strain when present. A split through
  // identical stock must not change the lever arm at a strength threshold.
  const strain=(r:typeof layerCases[number])=>"outer_strain" in result?
    q.force_n!*L*t/((q.fixture==="three_point"?8:2)*r.D):r.bendStrain!;
  const stresses=layerCases.map(r=>strain(r)*r.skinE);
  const coreStresses=layerCases.map(r=>strain(r)*fraction*r.coreE);
  return {...result,evidence:[face,core],max_layer_shear_strain:maxLayerShear,core_thickness_mm:q.core.thickness_mm,core_inertia_fraction:w,
    ...(result.status==="estimate"?{
      nominal_skin_stress_range_mpa:[Math.min(...stresses),Math.max(...stresses)],
      core_stress_range_mpa:[Math.min(...coreStresses),Math.max(...coreStresses)]}:{}),
    interface:"Symmetric skins. Ideal bond. Shear scenarios omit interface slip, separation and thermal curvature. No bond rating."};
}

function rigidity(q: Section, force: number, deflection: Range): Range {
  const [lo,hi] = ordered(deflection);
  const scale = force * q.span_mm ** 3 / 3;
  return [scale / hi, scale / lo];
}
function small(q: Section, deflection: Range) {
  return q.span_mm >= 16 * q.thickness_mm && deflection[1] <= 0.05 * q.span_mm;
}
export function coupon(q: Section & Trace & { grade: string; mass_g: number; deflection_mm: Range }) {
  const force = q.mass_g * gravity;
  const [lo,hi] = ordered(q.deflection_mm);
  const raw = { grade: q.grade, ...trace(q), ...section(q), force_n: force, stiffness_n_mm: [force / hi, force / lo] };
  if (!small(q,q.deflection_mm))
    return { ...unknown("Keep only the observed secant stiffness for this configuration. Large or short bends need a response curve."), ...raw };
  const EI = rigidity(q,force,q.deflection_mm);
  return { status: "observed", ...raw, apparent_ei_n_mm2: EI, apparent_flexural_mpa: EI.map(n => n / inertia(q)),
    limits: "At this load, dwell and section only. Deflection range only. Length and thickness errors enter the apparent modulus cubically." };
}

export function transfer(q: Section & Trace & {
  mass_g: number; grade_a: string; grade_b: string; a_mm: Range; b_mm: Range; c_mm?: Range; d_mm?: Range;
}) {
  const a = ordered(q.a_mm), b = ordered(q.b_mm);
  if (!small(q, a) || !small(q, b)) return unknown("Match span, process, dwell and force on both controls inside the small-bend regime.");
  const predict = (skin: Range, core: Range, observed?: Range) => {
    // Same section and load. The centered half-thickness core carries 1/8 of the second moment.
    const d = (i: number) => 8 / (7 / skin[i] + 1 / core[i]);
    const predicted_mm = [d(0), d(1)];
    if (!observed) return { predicted_mm };
    const [lo,hi] = ordered(observed);
    // Controls include shear. Check a transparent isotropic shear scenario by
    // inverting each control's combined compliance, then integrating the actual
    // layered section. It is a sensitivity check, never an inferred bond strength.
    const force=q.mass_g*gravity;
    const check=(s:number,c:number)=>{
      const layer=(d:number,f:number)=>{
        const e=force/d*(1/stiffness(q)+3*1.2*q.span_mm/(q.width_mm*q.thickness_mm));
        return {grade:"control",thickness_mm:f*q.thickness_mm,e_mpa:e,shear_mpa:e/3};
      };
      const result=stack({...trace(q),load:"cantilever",force_n:force,span_mm:q.span_mm,width_mm:q.width_mm,
        layers:[layer(s,.25),layer(c,.5),layer(s,.25)]});
      return "total_mm" in result ? result.total_mm : undefined;
    };
    const values=skin.flatMap(s=>core.map(c=>check(s,c)));
    const valid=values.filter((v):v is number=>v!==undefined);
    const shear_mm=valid.length===4?[Math.min(...valid),Math.max(...valid)]:undefined;
    const comparison = !small(q, observed)||!shear_mm ? "outside_model" :
      hi < Math.min(predicted_mm[0],shear_mm[0]) ? "stiffer" :
      lo > Math.max(predicted_mm[1],shear_mm[1]) ? "softer" :
      hi < predicted_mm[0] || lo>predicted_mm[1] ? "shear_sensitive" : "overlap";
    return {predicted_mm,observed_mm:observed,comparison,with_shear_scenario_mm:shear_mm,
      scenario:"G = E/3 in each control and each bonded layer. Four endpoint combinations. Actual transverse shear requires measurement."};
  };
  return { status: "hypothesis", ...trace(q), ...section(q), force_n: q.mass_g * gravity,
    grade_a: q.grade_a, grade_b: q.grade_b, a_mm: a, b_mm: b, c_b_skins: predict(b,a,q.c_mm), d_a_skins: predict(a,b,q.d_mm),
    limits: "Ideal symmetric sandwich with equal sections and no slip or core shear. A miss can reflect shear, bond, pores, cooling, clamp motion or scale error. No peel strength follows." };
}

export function fit(q: {
  opening_mm: number; insert_mm: number; opening_error_mm: Range; insert_error_mm: Range; source: string;
  thermal?: { shared_coefficient?:boolean; delta_c: number; opening_ppm_per_c: Range; insert_ppm_per_c: Range; source: string };
}) {
  function extent(size: number, errors: Range, alpha?: Range): Range {
    const [lo,hi] = ordered(errors);
    const scale = alpha ? ordered(alpha).map(a => 1 + a * 1e-6 * q.thermal!.delta_c) : [1];
    if (lo + size <= 0 || Math.min(...scale) <= 0) throw new Error("Every corrected dimension must be positive.");
    return [(size + lo) * Math.min(...scale), (size + hi) * Math.max(...scale)];
  }
  const a = extent(q.opening_mm,q.opening_error_mm,q.thermal?.opening_ppm_per_c);
  const b = extent(q.insert_mm,q.insert_error_mm,q.thermal?.insert_ppm_per_c);
  let lo=a[0]-b[1],hi=a[1]-b[0];
  if(q.thermal?.shared_coefficient) {
    const {opening_ppm_per_c:alpha,insert_ppm_per_c:beta,delta_c}=q.thermal;
    if(alpha[0]!==beta[0] || alpha[1]!==beta[1]) throw new Error("A shared coefficient requires the same range on both parts.");
    const baseA=extent(q.opening_mm,q.opening_error_mm),baseB=extent(q.insert_mm,q.insert_error_mm);
    const all=[baseA[0]-baseB[1],baseA[1]-baseB[0]].flatMap(v=>alpha.map(k=>v*(1+k*1e-6*delta_c)));
    lo=Math.min(...all);hi=Math.max(...all);
  }
  const rounding=16*Number.EPSILON*Math.max(...a,...b);
  if(Math.abs(lo)<rounding) lo=0;
  if(Math.abs(hi)<rounding) hi=0;
  return { status: "screen", source: q.source, nominal_mm: q.opening_mm - q.insert_mm, clearance_mm: [lo,hi], numerical_roundoff_mm:rounding,
    ...(q.thermal ? { thermal: q.thermal } : {}),
    regime: lo > 0 ? "gap" : hi < 0 ? "interference" : "indeterminate",
    limits: "Worst-case full dimensions, unconstrained expansion. No local warp, centering, deformation or normal force inferred." };
}

export function friction(q: Trace & {
  grade: string; counterface: string; normal_n: Range; static_tilt_deg?: number[];
  kinetic_pull_n?: number[]; test_normal_n?: number; demand_n?: number;
}) {
  const [lo,hi] = ordered(q.normal_n);
  if (!!q.static_tilt_deg === !!q.kinetic_pull_n || !!q.kinetic_pull_n !== (q.test_normal_n !== undefined))
    throw new Error("Use first-slip angles alone or steady horizontal pulls with their positive test_normal_n.");
  const mu = q.static_tilt_deg ? q.static_tilt_deg.map(a => Math.tan(a * Math.PI / 180)) :
    q.kinetic_pull_n!.map(f => f / q.test_normal_n!);
  const min = Math.min(...mu), max = Math.max(...mu);
  const range = [lo * min, hi * max];
  if (!q.static_tilt_deg && q.demand_n !== undefined) throw new Error("Holding demand requires static first-slip evidence.");
  // tan(pi/4) is just below one in binary floating point. Treat a tie as
  // unresolved. Keep the tolerance local to each end of the interval.
  const above=(x:number,y:number)=>x-y>64*Number.EPSILON*Math.max(x,y);
  return { status: "screen", ...trace(q), grade: q.grade, counterface: q.counterface,
    kind: q.static_tilt_deg ? "static" : "kinetic", observed_mu: [min,max], normal_n: q.normal_n, friction_n: range,
    ...(q.demand_n === undefined ? {} : { demand_n: q.demand_n, comparison:
      above(q.demand_n,range[1]) ? "above_range" : above(range[0],q.demand_n) ? "below_range" : "overlap" }),
    limits: "Coulomb model. Match face, direction, load, rate and conditioning. Observed extremes are not confidence bounds. Adhesion, preload decay and mechanical capture excluded." };
}

export function curve(q: Trace & {
  grade: string; kind: "creep" | "relaxation" | "loading" | "unloading"; points: {x: number; y: number}[]; at: number;
}) {
  const { points, at, kind } = q;
  if (points.some((v,i) => i && v.x <= points[i-1].x)) throw new Error("Use strictly increasing abscissas on one branch.");
  const i = points.findIndex(v => v.x >= at);
  if (i < 0 || at < points[0].x) return unknown("Outside the observed range. Extend the matched trace. No extrapolation.");
  const a = points[Math.max(0,i-1)], b = points[i];
  const timed=kind==="creep" || kind==="relaxation";
  const y = at===b.x ? b.y : a.y+(b.y-a.y)*(timed?fractionAtTime(at,a.x,b.x):(at-a.x)/(b.x-a.x));
  return { status: at === b.x ? "observed" : "interpolated", ...trace(q), grade: q.grade, kind, at,
    bracket:at===b.x?[b]:[a,b],
    interpolation:at===b.x?"observed":timed&&a.x>0?"log-time":"linear",
    x_unit: kind === "creep" || kind === "relaxation" ? "s" : "mm", y, y_unit: kind === "creep" ? "mm" : "N",
    limits: "One measured branch at the stated conditions. No extrapolation to a different time, geometry, load, speed or temperature." };
}

