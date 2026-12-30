/** Cross-section mechanics for a printed strip or prismatic member. Units N, mm, s, MPa.
 * A lamina has uniform properties across its width. Heights start at the first printed face.
 * These are deterministic scenarios. Confidence in the material and process is a separate question.
 */
type Trace = { source: string; conditions: string };
type SheetAxes = {
  along_mpa: number; across_mpa: number; shear_in_plane_mpa: number; nu12: number; angle_deg: number;
};
type Layer = {
  grade: string; thickness_mm: number; width_mm?: number;
  e_mpa?: number; axes?: SheetAxes; shear_mpa?: number; expansion_ppm_k?: number;
  working_strain?: number;
};
type Stack = Trace & {
  span_mm: number; width_mm: number; layers: Layer[];
  load: "cantilever" | "three_point" | "tension"; force_n: number;
  force_direction?: "toward_first_face" | "toward_last_face"; delta_c?: number; load_line_mm?:number;
};
const unknown = (next: string) => ({status:"unknown" as const, next});
const source = ({source,conditions}:Trace) => ({source,conditions});
const positive = (x: number, name:string) => {
  if (!Number.isFinite(x) || x <= 0) throw new Error(name + " must be finite and positive.");
  return x;
};

/** Rotate the in-plane normal compliance for uniaxial plane stress.
 * Through-height shear needs its own input. A raster angle does not supply G13.
 */
export function directionalE(a: SheetAxes) {
  return projectedE(a,Math.cos(a.angle_deg*Math.PI/180)**2);
}

export function projectedE(a:Omit<SheetAxes,"angle_deg">,cosSquared:number) {
  const {along_mpa:e1, across_mpa:e2, shear_in_plane_mpa:g, nu12:v} = a;
  const v21 = v * e2 / e1;
  if (1-v*v21 <= 1e-9) throw new Error("Unstable plane-stress compliance. Require nu12² E2/E1 < 1.");
  const c = Math.min(1,Math.max(0,cosSquared)), s = 1-c;
  return positive(1 / (c*c/e1 + s*s/e2 + (1/g - 2*v/e1)*c*s), "Effective directional modulus");
}

export function stack(q:Stack) {
  const {span_mm:L, force_n:F, load} = q;
  const axial = load === "tension", cantilever = load === "cantilever";
  const dT = q.delta_c ?? 0;
  let h = 0, weight = 0, first = 0, thermal = 0;
  const layers = q.layers.map(row => {
    if (!!row.axes === (row.e_mpa !== undefined)) throw new Error("Give each layer either a directional E or an orthotropic compliance description.");
    if (dT !== 0 && row.expansion_ppm_k === undefined) throw new Error("Thermal bow requires longitudinal expansion on every layer.");
    const e = row.axes ? directionalE(row.axes) : positive(row.e_mpa!,"Directional E");
    const t = row.thickness_mm, a = h, b = h+t, center = h+t/2, w = row.width_mm ?? q.width_mm;
    const ea = e*w*t;
    const free = (row.expansion_ppm_k ?? 0) * 1e-6 * dT;
    h = b; weight += ea; first += center*ea; thermal += free*ea;
    return {a,b,w,t,e,ea,free,center,row};
  });
  const neutral = first/weight;
  let D = 0, thermalMoment = 0;
  for (const l of layers) {
    D += l.ea*(l.t**2/12 + (l.center-neutral)**2);
    thermalMoment += l.ea*l.free*(l.center-neutral);
  }
  positive(D,"Section rigidity");
  const kThermal = thermalMoment/D, extension = (thermal + (axial ? F : 0))/weight;
  if(q.load_line_mm!==undefined && (!axial || q.load_line_mm<0 || q.load_line_mm>h))
    throw new Error("Specify a load line inside a tension specimen only.");
  const eccentricity=(q.load_line_mm??neutral)-neutral;
  // Positive curvature lengthens the last face. The same downward force
  // bends a cantilever and a simply supported beam in opposite senses.
  if (axial && q.force_direction !== undefined) throw new Error("force_direction applies only to transverse loads.");
  const direction = q.force_direction ?? "toward_first_face";
  const sign = (direction === "toward_first_face" ? 1 : -1) * (cantilever ? 1 : -1);
  const moment = axial ? F*eccentricity : sign*F*L/(cantilever ? 1 : 4);
  const curvature = moment/D, shear = axial ? 0 : F/(cantilever ? 1 : 2);
  const interfaces:{at_mm:number; shear_mpa:number}[] = [];
  const hasShear = layers.every(l => l.row.shear_mpa !== undefined);
  let compliance = 0, Q = 0, maxShear = 0, maxStrain = 0, maxShearStrain = 0;
  const results = layers.map(({a,b,w,t,e,free,row},index) => {
    // Q = ∫ E y dA below this level. Unit shear stress is Q / (EI b).
    // A quadratic Q makes the strain-energy integrand fourth degree. Three-point Gauss is exact.
    const qAt = (y:number) => Q + e*w*(y-a)*((a+y)/2-neutral);
    const stress = (y:number) => shear*Math.abs(qAt(y))/(D*w);
    const layerShear = Math.max(stress(a),stress(b),stress(Math.max(a,Math.min(b,neutral))));
    maxShear = Math.max(maxShear,layerShear);
    // Integrated shear energy can be tiny even when a thin compliant layer
    // shears far outside a small-strain constitutive model.
    const gamma = row.shear_mpa === undefined ? undefined : layerShear/row.shear_mpa;
    if (gamma !== undefined) maxShearStrain = Math.max(maxShearStrain,gamma);
    if (!axial && hasShear) {
      const u = Math.sqrt(.6);
      const sq = (x:number) => (qAt(a + t*(1+x)/2)/D)**2;
      compliance += t*(5*sq(-u)+8*sq(0)+5*sq(u))/(18*w*row.shear_mpa!);
    }
    Q = qAt(b);
    if (!axial && index < layers.length-1) {
      // Adjacent centered widths may differ. Demand is averaged over the overlapping width.
      interfaces.push({at_mm:b, shear_mpa:shear*Math.abs(Q)/(D*Math.min(w,layers[index+1].w))});
    }
    // Positive moment stretches the final face. A reversed load changes the thermal/mechanical sum.
    const strain = (y:number, k:number) => extension + (k+kThermal)*(y-neutral) - free;
    const peak = [strain(a,curvature),strain(b,curvature)];
    // An eccentric tension load has constant moment throughout this span. For
    // transverse loads the moment runs from zero to its peak.
    const demand = Math.max(...peak.map(Math.abs),...(axial?[]:[Math.abs(strain(a,0)),Math.abs(strain(b,0))]));
    maxStrain = Math.max(maxStrain,demand);
    return {grade:row.grade, bottom_mm:a, top_mm:b, width_mm:w, e_mpa:e,
      ...(!axial ? {max_shear_mpa:layerShear,...(gamma===undefined?{}:{max_shear_strain:gamma})} : {}),
      strain_at_max_moment:peak, stress_mpa_at_max_moment:peak.map(v=>v*e), max_abs_strain:demand,
      ...(row.working_strain === undefined ? {} : {working_strain:row.working_strain,
        strain_comparison:demand > row.working_strain ? "exceeds" : "within_input"})};
  });
  const bending = axial ? 0 : F*L**3/(D*(cantilever?3:48));
  const shearMotion = axial ? 0 : F*L*compliance/(cantilever?1:4);
  const freeBow = sign*kThermal*L*L/(cantilever ? 2 : 8);
  const flags:string[] = [];
  if (axial && Math.abs(kThermal+curvature)*L>.1) flags.push("Large rotation under eccentric tension");
  if (Math.abs(kThermal)*L > .1) flags.push("Large thermal rotation");
  if (!axial && L/h < 8) flags.push("Short beam or local indentation");
  if (!axial && (Math.abs(freeBow)+bending+shearMotion)/L > .05) flags.push("Large global displacement");
  if (maxShearStrain > .05) flags.push("Local shear strain above the 5% linear screening domain");
  if (maxStrain > .02) flags.push("Local strain above the 2% linear screening domain");
  if (results.some(r=>r.strain_comparison==="exceeds")) flags.push("Declared working strain exceeded");
  if (layers.some(l=>l.t/h < 1e-7)) flags.push("Ill-scaled lamina");
  if (!Number.isFinite(D+compliance+maxStrain+maxShear+maxShearStrain+extension+freeBow)) throw new Error("Badly scaled section.");
  return {
    status:flags.length ? "outside_model" : axial || hasShear ? "screen" : "bending_only",
    ...source(q), basis:"caller-supplied directional elastic properties", span_mm:L, force_n:F, load, height_mm:h,
    neutral_axis_from_first_face_mm:neutral, rigidity_n_mm2:D, axial_rigidity_n:weight,
    free_curvature_per_mm:kThermal, free_strain:thermal/weight, layers:results, flags,
    ...(axial ? {elongation_at_neutral_axis_mm:L*extension,load_line_mm:q.load_line_mm??neutral,
      eccentricity_mm:eccentricity,axial_bending_moment_n_mm:moment,
      elongation_at_load_line_mm:L*(extension+eccentricity*(curvature+kThermal)),
      load_assumption:q.load_line_mm===undefined?"Through stiffness centroid. No applied bending couple.":
        "Pin offset from stiffness centroid. First-order axial plus constant bending moment, no secondary moment or local grip stresses."} : {
      force_direction:direction, signed_moment_n_mm:moment,
      convention:"Displacement is positive along the applied force. Positive moment and curvature stretch the last face. Layer values run from the first face to the last.",
      peak_moment_n_mm:Math.abs(moment), peak_shear_force_n:shear, bending_mm:bending, thermal_bow_mm:freeBow,
      ...(hasShear ? {shear_mm:shearMotion, shear_compliance_per_n:compliance, max_shear_strain:maxShearStrain} : {}),
      ...(hasShear && !flags.length ? {total_mm:bending+shearMotion+freeBow} : {}),
      nominal_max_shear_mpa:maxShear, interfaces,
    }),
    limits:"Perfect bond, prismatic centered widths, small rotations, linear normal and shear response. Longitudinal plane stress only. No extension–twist coupling, Poisson restraint, peel, strength, creep or local contact solution. A stress is a demand, never a failure prediction. Temperature must match the moduli. Free thermal bow excludes bed restraint and residual printing stress.",
  };
}

/** Transverse dead load, inextensible centreline with optional material
 * shear. Angle theta is measured from the horizontal. Stationarity gives
 * gamma = (F/K) cos(theta), where K is the effective section kGA.
 * x' = cos(theta) - gamma sin(theta), y' = sin(theta) + gamma cos(theta).
 * With tip angle phi and zero tip moment the first integral is
 * EI theta'^2 / 2 = F (sin(phi) - sin(theta))
 *                 * (1 - F/(2K) (sin(phi) + sin(theta))).
 * theta = phi (1-u²) removes the integrable tip singularity. K=Infinity
 * reduces to the unshearable planar elastica.
 */
function shape(phi:number,n:number,ratio:number) {
  let sum=0,x=0,y=0,slip=0;
  const tip=Math.sin(phi);
  for(let i=0;i<=n;i++){
    const u=i/n,z=phi*u*u/2;
    const s=Math.sin(phi-2*z),c=Math.cos(phi-2*z);
    const w=(i===0||i===n?1:i%2?4:2)/Math.sqrt(
      Math.cos(phi-z)*(z===0?1:Math.sin(z)/z)*(1-ratio*(tip+s)/2));
    sum+=w;x+=w*c*(1-ratio*s);y+=w*s;slip+=w*ratio*c*c;
  }
  return {phi,alpha:2*phi*(sum/(3*n))**2,x:x/sum,y:(y+slip)/sum,shear:slip/sum};
}

export function tipResponse(L:number,D:number,K:number,far:number,F?:number,stroke?:number){
  if(!(L>0&&D>0&&K>0&&far>0) || (F===undefined)===(stroke===undefined))return;
  function direct(force:number){
    const ratio=force/K,alpha=force*L*L/D;
    if(!(alpha>0)||ratio>.05+1e-12)return;
    let a=0,b=Math.min(1.55,alpha/2);
    const n=b<.6?48:b<1.35?96:256;
    if(b===1.55 && shape(b,n,ratio).alpha<alpha)return;
    for(let i=0;i<46;i++){
      const mid=(a+b)/2;
      if(shape(mid,n,ratio).alpha<alpha)a=mid;else b=mid;
    }
    const r=shape((a+b)/2,n*4,ratio);
    const residual=Math.abs(r.alpha/alpha-1);
    if(!Number.isFinite(residual)||residual>1e-7)return;
    return {force_n:force,travel_mm:r.y*L,shear_mm:r.shear*L,projected_length_mm:r.x*L,
      tip_rotation_deg:r.phi*180/Math.PI,root_moment_n_mm:force*r.x*L,
      root_strain:far*alpha*r.x/L,peak_shear_strain:ratio,
      linear_baseline_mm:L*(alpha/3+ratio),relative_residual:residual};
  }
  if(F!==undefined)return direct(F);
  // Solve the same coupled equations for the specified stroke. Do not
  // invert a linear secant or use a trial load as the reported force.
  const t=stroke!;
  if(!(t>0&&t<=1.05*L))return;
  const linear=t/(L**3/(3*D)+L/K);
  let a=0,b=Math.min(.05*K,linear*2);
  for(let i=0;i<24;i++){
    const probe=direct(b);
    if(!probe||probe.travel_mm>=t||b>=.05*K)break;
    a=b;b=Math.min(.05*K,2*b);
  }
  for(let i=0;i<43;i++){
    const mid=(a+b)/2,r=direct(mid);
    if(r&&r.travel_mm<t)a=mid;else b=mid;
  }
  const r=direct((a+b)/2);
  if(!r||Math.abs(r.travel_mm/t-1)>1e-7)return;
  return {...r,relative_residual:Math.max(r.relative_residual,Math.abs(r.travel_mm/t-1))};
}
export function elastica(q:Trace & {
  grade:string; span_mm:number; thickness_mm:number; width_mm:number; modulus_mpa:[number,number];
  force_n?:number; travel_mm?:number; working_strain?:number;
}, outerFiberMm=q.thickness_mm/2) {
  if ((q.force_n===undefined) === (q.travel_mm===undefined)) throw new Error("Supply a transverse end load or a target travel.");
  const {span_mm:L, thickness_mm:t, width_mm:b} = q;
  if (L/t<16) return unknown("Use section shear compliance or a loaded specimen for a short strip.");
  const [lo,hi] = q.modulus_mpa;
  if (lo>hi) throw new Error("Use an ordered directional modulus interval.");
  function solve(e:number) {
    const D = e*b*t**3/12;
    const r=tipResponse(L,D,Infinity,outerFiberMm,q.force_n,q.travel_mm);
    return r&&{e_mpa:e,...r};

  }
  const left=solve(lo), right=solve(hi);
  if (!left || !right) return unknown("Outside the principal elastica branch or quadrature accuracy. Use a measured force curve.");
  const strain=Math.max(left.root_strain,right.root_strain);
  const exceed=q.working_strain!==undefined && strain>q.working_strain;
  return {status:exceed || strain>.02 ? "outside_model" : "screen", ...source(q),grade:q.grade,
    bounds:[left,right], force_n:[left.force_n,right.force_n].sort((a,b)=>a-b), travel_mm:[right.travel_mm,left.travel_mm].sort((a,b)=>a-b),
    max_root_strain:strain, ...(q.working_strain!==undefined?{working_strain_exceeded:exceed}:{}),
    limits:"Geometric nonlinearity only. Thin, straight strip, free horizontal tip slip, transverse dead load. Requires a matched bending modulus over the full predicted strain. No stretching, local yielding, rate, friction, fatigue or sustained behavior. The 2% domain check is numerical, not a working allowance."};
}

/** Step creep and stress relaxation at constant temperature. A tabulated kernel avoids
 * silently inventing a lifetime. Use Boltzmann superposition only under declared linearity.
 */
type Hold = Trace & {
  grade:string; kind:"creep"|"relaxation"; reference_input:number; linear_superposition?:boolean;
  times_s:number[]; response:number[]; changes:{at_s:number; input:number}[]; evaluate_s:number[];
};
export function fractionAtTime(t:number,a:number,b:number) {
  if(a===0)return t/b;
  const logRatio=(x:number)=>Number.isFinite(x/a)?Math.log1p((x-a)/a):Math.log(x)-Math.log(a);
  return logRatio(t)/logRatio(b);
}
export function history(q:Hold) {
  const {times_s:t,response:r,changes:c,reference_input:ref,kind}=q;
  if (t.length!==r.length || t[0]!==0 || t.some((s,i)=>i && s<=t[i-1]) || r[0]<=0)
    throw new Error("Supply one response for each increasing time including a positive response at 0 s.");
  if (c[0].at_s!==0 || c.some((a,i)=>a.input>ref || (i && a.at_s<=c[i-1].at_s)))
    throw new Error("First step at zero, strictly increasing transition times, and no amplitude above the reference.");
  if (!q.linear_superposition && (c.length>1 || c[0].input!==ref))
    return unknown("Scaling or unloading needs support for linear viscoelasticity over this load range.");
  if (q.evaluate_s.some(s=>s>t[t.length-1]) || c[c.length-1].at_s>t[t.length-1])
    return unknown("Requested time exceeds the recorded history. No long-term extrapolation.");
  if (r.some((v,i)=>i && (kind==="creep" ? v<r[i-1] : v>r[i-1])))
    throw new Error("Use a monotone isothermal step response. Preserve raw traces separately and check drift or conditioning.");
  function kernel(s:number) {
    let i=0,last=t.length-1;
    while(i<last){
      const mid=Math.floor((i+last)/2);
      if(t[mid]<s)i=mid+1;else last=mid;
    }
    if (t[i]===s) return r[i]/ref;
    const a=t[i-1], b=t[i];
    const f=fractionAtTime(s,a,b);
    return (r[i-1]+(r[i]-r[i-1])*f)/ref;
  }
  const sample=(s:number)=>{
    let input=0,value=0,scale=0;
    for (const step of c) {
      if (step.at_s>s) break;
      const increment=(step.input-input)*kernel(s-step.at_s);
      value+=increment;
      scale+=Math.abs(increment);
      input=step.input;
    }
    return {time_s:s,input,response:Math.abs(value)<=scale*Number.EPSILON*(c.length+4)?0:value};
  };
  // Between jumps, every positive input increment contributes a
  // nonincreasing force and each withdrawal contributes a nondecreasing
  // one. Bound each term at its own worst endpoint. The sum can dip
  // below zero between two positive samples, even before reloading.
  let firstPull:number|undefined,unresolved:number|undefined;
  if(kind==="relaxation" && c.some((step,i)=>i>0 && step.input<c[i-1].input)){
    const horizon=Math.max(...q.evaluate_s);
    const events=[...new Set([...q.evaluate_s,...c.map(step=>step.at_s)])]
      .filter(at=>at<=horizon).sort((a,b)=>a-b);
    let budget=4096;
    function checkInterval(a:number,b:number,depth:number):void {
      let input=0,lower=0,scale=0;
      for(const step of c){
        if(step.at_s>a)break; // a change exactly at b is checked separately
        const delta=step.input-input;
        const term=delta*kernel((delta>0?b:a)-step.at_s);
        lower+=term;
        scale+=Math.abs(term);
        input=step.input;
      }
      if(lower>=-scale*Number.EPSILON*(c.length+4))return;
      const mid=a+(b-a)/2;
      if(depth>=32 || mid===a || mid===b || budget--<=0){
        unresolved??=a;
        return;
      }
      if(sample(mid).response<0){firstPull=mid;return;}
      checkInterval(a,mid,depth+1);
      if(firstPull===undefined)checkInterval(mid,b,depth+1);
    }
    for(let i=0;i<events.length && firstPull===undefined;i++){
      const at=events[i];
      if(sample(at).response<0){firstPull=at;break;}
      if(i+1<events.length)checkInterval(at,events[i+1],0);
    }
  }
  const samples=q.evaluate_s.map(s=>({...sample(s),
    ...(firstPull!==undefined&&s>=firstPull?{requires_bilateral_history:true}:
      unresolved!==undefined&&s>unresolved?{unilateral_history_unresolved:true}:{})}));
  return {status:q.linear_superposition ? "linear_superposition":"matched_hold", ...source(q),grade:q.grade,kind,
    input_unit:kind==="creep"?"N":"mm",response_unit:kind==="creep"?"mm":"N",samples,
    ...(firstPull===undefined?{}:{first_tensile_check_s:firstPull}),
    ...(unresolved===undefined?{}:{unresolved_contact_from_s:unresolved}),
    limits:"Tested assembly and temperature only. Linear time in the first interval, log-time thereafter. Steps require linear time-invariant material behavior. A negative reaction requires a pull. A unilateral contact opens instead, invalidating subsequent steps. The tensile check time is a negative-force witness within the interpolated history. It need not be the onset. Unresolved intervals cannot establish continuous contact."};
}

