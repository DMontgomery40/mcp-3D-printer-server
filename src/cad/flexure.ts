/** Quantitative compliant-bridge and flexure-hinge mechanics. Units: mm, N, MPa (= N/mm²), deg, rad.
 * Models 1..N compliant zones in series (flat strips and right-circular notches) under pure end moment
 * at finite rotation, with optional varying end-load planar elastica check and measured nonlinear curves.
 * Never converts Shore hardness to modulus. Never treats ultimate break elongation as reversible strain.
 */

export type Range = [number, number];
export type StressStrainPoint = { strain: number; stress_mpa: number };
export type MomentAnglePoint = { angle_deg: number; moment_n_mm: number };
export type MeasuredStressStrain = { source: string; conditions: string; points: StressStrainPoint[] };
export type MeasuredMomentAngle = { source: string; conditions: string; points: MomentAnglePoint[] };

export type FlexureSegment = {
  label?: string;
  kind?: "flat" | "circular_notch";
  length_mm?: number;
  thickness_mm: number;
  notch_radius_mm?: number;
  width_mm?: number;
  modulus_mpa?: Range;
  measured_stress_strain?: MeasuredStressStrain;
  measured_moment_angle?: MeasuredMomentAngle;
  reversible_strain_limit?: number;
};

export type Anchorage = {
  kind?: "flat_butt" | "dovetail" | "captive_t" | "through_key" | "interlaced" | "encapsulated";
  embedment_mm?: number;
  rigid_lip_mm?: number;
  pair?: string;
};

export type FlexureRequest = {
  width_mm: number;
  segments: FlexureSegment[];
  target_angle_deg?: number;
  moment_n_mm?: number;
  end_load_n?: number;
  lever_arm_mm?: number;
  sample_angles_deg?: number[];
  anchorage?: Anchorage;
  source?: string;
  conditions?: string;
};

const num = (lo: number, hi: number) => ({ type: "number", minimum: lo, maximum: hi });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", properties, required, additionalProperties: false,
});
const range = (lo: number, hi: number) => ({
  type: "array", minItems: 2, maxItems: 2, items: num(lo, hi),
});

const curveSchema = (xKey: string, yKey: string, xHi: number, yHi: number) => obj({
  source: { type: "string", minLength: 1, maxLength: 256 },
  conditions: { type: "string", minLength: 1, maxLength: 256 },
  points: {
    type: "array", minItems: 2, maxItems: 64,
    items: obj({ [xKey]: num(0, xHi), [yKey]: num(0, yHi) }, [xKey, yKey]),
  },
}, ["source", "conditions", "points"]);

export const flexureSegmentProperties = {
  label: { type: "string", minLength: 1, maxLength: 128 },
  kind: { type: "string", enum: ["flat", "circular_notch"] },
  length_mm: num(0.2, 500),
  thickness_mm: num(0.1, 100),
  notch_radius_mm: num(0.2, 200),
  width_mm: num(0.4, 500),
  modulus_mpa: range(0.1, 5e5),
  measured_stress_strain: curveSchema("strain", "stress_mpa", 5, 1e4),
  measured_moment_angle: curveSchema("angle_deg", "moment_n_mm", 360, 1e7),
  reversible_strain_limit: num(0.001, 1),
};

export const flexureCommonProperties = {
  width_mm: num(0.4, 500),
  target_angle_deg: num(0.01, 360),
  moment_n_mm: num(1e-6, 1e7),
  end_load_n: num(1e-6, 1e5),
  lever_arm_mm: num(0, 500),
  sample_angles_deg: { type: "array", minItems: 1, maxItems: 16, items: num(0.01, 360) },
  anchorage: obj({
    kind: { type: "string", enum: ["flat_butt", "dovetail", "captive_t", "through_key", "interlaced", "encapsulated"] },
    embedment_mm: num(0, 100),
    rigid_lip_mm: num(0.1, 100),
    pair: { type: "string", minLength: 1, maxLength: 128 },
  }),
  source: { type: "string", minLength: 1, maxLength: 256 },
  conditions: { type: "string", minLength: 1, maxLength: 256 },
};

export const flexureInput = {
  ...obj({
    ...flexureCommonProperties,
    segments: { type: "array", minItems: 1, maxItems: 12, items: obj(flexureSegmentProperties, ["thickness_mm"]) },
  }, ["width_mm", "segments"]),
  description: "Series compliant bridge or circular-notch flexure hinge connecting rigid parts. Give 1-12 zones with measured modulus_mpa [low,high], measured_stress_strain, or measured_moment_angle (never Shore hardness). Prescribe target_angle_deg or moment_n_mm. An end_load_n is a separate load case for linear flat segments.",
};

const DEG = Math.PI / 180;
function round(x: number): number {
  if (!Number.isFinite(x)) throw new Error("Non-finite numerical result in flexure calculation.");
  return Number(x.toPrecision(6));
}

// Yong, Lu & Handley (2008), Precision Engineering 32(2):63-70, DOI 10.1016/j.precisioneng.2007.05.002.
const YONG_KX = [0.036343, 0.98683, -1.5469, 3.1152, -3.0831, 1.2031];
const YONG_KY = [1.92e-5, -0.00083463, 0.021734, 0.064783, -0.088075, 0.062278, -0.018781];

function poly(c: number[], x: number): number {
  let s = 0;
  for (let i = c.length - 1; i >= 0; i--) s = s * x + c[i];
  return s;
}

/** Exact 1D Euler-Bernoulli dimensionless rotational stiffness 12*k_theta/(E*b*t^2) for a right-circular notch. */
export function circularNotchDimlessEB(tOverR: number, n = 400): number {
  const dphi = Math.PI / n;
  let sum = 0;
  for (let i = 0; i <= n; i++) {
    const phi = -Math.PI / 2 + i * dphi;
    const w = i === 0 || i === n ? 1 : i % 2 === 1 ? 4 : 2;
    sum += (w * Math.cos(phi)) / (tOverR + 2 * (1 - Math.cos(phi))) ** 3;
  }
  const integral = (sum * dphi) / 3;
  return 1 / (tOverR * tOverR * integral);
}

/** Schotborgh et al. (2005) FEA-fitted dimensionless circular-notch stiffness and rotational stress, x = sqrt(t/(2R)). */
export function circularNotchSchotborgh(tOverR: number) {
  const x = Math.sqrt(tOverR / 2);
  return {
    k_dimless: -0.0089 + 1.3556 * x - 0.5227 * x * x,
    stress_over_psi_e: -0.0028 + 0.6397 * x - 0.0856 * x * x,
  };
}

/** Paros & Weisbord (1965) simplified dimensionless rotational stiffness and Paros/Lobontiu Kt. */
export function circularNotchParos(tOverR: number) {
  return {
    k_dimless: (8 / (3 * Math.PI)) * Math.sqrt(tOverR),
    kt: (2.7 * tOverR + 5.4) / (8 + tOverR) + 0.325,
  };
}

function validateCurve(xs: number[], ys: number[], name: string) {
  if (xs.length < 2) throw new Error(`${name} requires at least two points.`);
  if (xs[0] !== 0 || ys[0] !== 0) throw new Error(`${name} must start at (0, 0).`);
  for (let i = 1; i < xs.length; i++) {
    if (!(xs[i] > xs[i - 1])) throw new Error(`${name} abscissas must strictly increase.`);
    if (ys[i] < ys[i - 1]) throw new Error(`${name} ordinates must be non-decreasing on the loading branch.`);
  }
  if (!(ys[1] > 0)) throw new Error(`${name} must have positive initial stiffness. Resolve slack or preload before using this branch.`);
}

function interpCurve(xs: number[], ys: number[], x: number): number {
  if (x <= 0) return 0;
  const last = xs.length - 1;
  if (x > xs[last] * (1 + 1e-12)) throw new Error("Extrapolation beyond measured curve.");
  const clamped = Math.min(x, xs[last]);
  let lo = 0, hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= clamped) lo = mid; else hi = mid;
  }
  const f = (clamped - xs[lo]) / (xs[hi] - xs[lo]);
  return ys[lo] + f * (ys[hi] - ys[lo]);
}

type SegmentModel = {
  index: number;
  label: string;
  kind: "flat" | "circular_notch";
  span_mm: number;
  thickness_mm: number;
  width_mm: number;
  notch_radius_mm?: number;
  t_over_r?: number;
  constitutive: "linear" | "measured_stress_strain" | "measured_moment_angle";
  modulus_range_mpa?: Range;
  reversible_strain_limit?: number;
  initial_k_n_mm_rad: Range;
  momentAt: (thetaRad: number, bound: 0 | 1) => number;
  maxAngleRad: number;
  maxMoment: (bound: 0 | 1) => number;
  angleAt: (moment: number, bound: 0 | 1) => number;
  peakStrainAt: (thetaRad: number) => number;
  minRadiusAt: (thetaRad: number) => number;
  notch_check?: {
    t_over_r: number;
    schotborgh_used: boolean;
    k_dimless_eb: number;
    k_dimless_paros_simplified: number;
    k_dimless_schotborgh_fea?: number;
    eb_overprediction_pct?: number;
    kt_paros_lobontiu: number;
    off_axis_kx_n_per_mm?: Range;
    off_axis_ky_n_per_mm?: Range;
  };
};

function buildSegment(seg: FlexureSegment, index: number, defaultWidth: number): SegmentModel {
  if ("shore_hardness" in (seg as Record<string, unknown>) || "shore" in (seg as Record<string, unknown>)) {
    throw new Error("Shore hardness alone cannot establish the printed bending modulus. Supply measured modulus_mpa, measured_stress_strain, or measured_moment_angle.");
  }
  const kind = seg.kind ?? "flat";
  const b = seg.width_mm ?? defaultWidth;
  const t = seg.thickness_mm;
  const label = seg.label ?? `segment_${index + 1}`;
  if (!(Number.isFinite(b) && b > 0 && Number.isFinite(t) && t > 0)) {
    throw new Error(`${label}: width_mm and thickness_mm must be finite and positive.`);
  }

  const sources = [seg.modulus_mpa, seg.measured_stress_strain, seg.measured_moment_angle].filter(Boolean).length;
  if (sources !== 1) {
    throw new Error(`${label}: supply exactly one of modulus_mpa, measured_stress_strain, or measured_moment_angle.`);
  }

  let span: number;
  let notchR: number | undefined;
  let tOverR: number | undefined;
  if (kind === "flat") {
    if (seg.length_mm === undefined || !(Number.isFinite(seg.length_mm) && seg.length_mm > 0)) {
      throw new Error(`${label}: flat segment requires positive length_mm.`);
    }
    if (seg.notch_radius_mm !== undefined) {
      throw new Error(`${label}: notch_radius_mm applies only to kind "circular_notch".`);
    }
    span = seg.length_mm;
  } else {
    if (seg.notch_radius_mm === undefined || !(Number.isFinite(seg.notch_radius_mm) && seg.notch_radius_mm > 0)) {
      throw new Error(`${label}: circular_notch segment requires positive notch_radius_mm.`);
    }
    notchR = seg.notch_radius_mm;
    span = 2 * notchR;
    tOverR = t / notchR;
  }

  if (seg.modulus_mpa) {
    const [eLo, eHi] = seg.modulus_mpa;
    if (!(Number.isFinite(eLo) && Number.isFinite(eHi) && eLo > 0 && eHi >= eLo)) {
      throw new Error(`${label}: modulus_mpa must be an ordered positive finite [low, high] interval.`);
    }
    if (kind === "flat") {
      const I = (b * t ** 3) / 12;
      const k: Range = [(eLo * I) / span, (eHi * I) / span];
      return {
        index, label, kind, span_mm: span, thickness_mm: t, width_mm: b,
        constitutive: "linear", modulus_range_mpa: [eLo, eHi],
        reversible_strain_limit: seg.reversible_strain_limit,
        initial_k_n_mm_rad: k,
        momentAt: (th, idx) => k[idx] * th,
        maxAngleRad: Infinity,
        maxMoment: () => Infinity,
        angleAt: (m, idx) => m / k[idx],
        peakStrainAt: (th) => (t * Math.abs(th)) / (2 * span),
        minRadiusAt: (th) => (Math.abs(th) > 1e-12 ? span / Math.abs(th) : Infinity),
      };
    }
    const tr = tOverR!;
    const eb = circularNotchDimlessEB(tr);
    const pw = circularNotchParos(tr);
    const sch = circularNotchSchotborgh(tr);
    // Yong et al. compare rotation through t/R=0.65. Their 0.80
    // upper bound applies to the separate in-plane stiffness curves.
    const inSchRange = tr >= 0.05 && tr <= 0.65;
    const inYongRange = tr >= 0.05 && tr <= 0.80;
    const kDim = inSchRange ? sch.k_dimless : eb;
    const stressFactor = inSchRange ? sch.stress_over_psi_e : 0.5 * pw.kt * eb;
    const k: Range = [(eLo * b * t * t * kDim) / 12, (eHi * b * t * t * kDim) / 12];
    const kx: Range | undefined = inYongRange ? [eLo * b * poly(YONG_KX, tr), eHi * b * poly(YONG_KX, tr)] : undefined;
    const ky: Range | undefined = inYongRange ? [eLo * b * poly(YONG_KY, tr), eHi * b * poly(YONG_KY, tr)] : undefined;
    return {
      index, label, kind, span_mm: span, thickness_mm: t, width_mm: b,
      notch_radius_mm: notchR, t_over_r: tr,
      constitutive: "linear", modulus_range_mpa: [eLo, eHi],
      reversible_strain_limit: seg.reversible_strain_limit,
      initial_k_n_mm_rad: k,
      momentAt: (th, idx) => k[idx] * th,
      maxAngleRad: Infinity,
      maxMoment: () => Infinity,
      angleAt: (m, idx) => m / k[idx],
      peakStrainAt: (th) => stressFactor * Math.abs(th),
      minRadiusAt: (th) => {
        const eps = stressFactor * Math.abs(th);
        return eps > 1e-12 ? t / (2 * eps) : Infinity;
      },
      notch_check: {
        t_over_r: round(tr),
        schotborgh_used: inSchRange,
        k_dimless_eb: round(eb),
        k_dimless_paros_simplified: round(pw.k_dimless),
        ...(inSchRange ? {k_dimless_schotborgh_fea: round(sch.k_dimless),
          eb_overprediction_pct: round(((eb - sch.k_dimless) / sch.k_dimless) * 100)} : {}),
        kt_paros_lobontiu: round(pw.kt),
        ...(kx ? { off_axis_kx_n_per_mm: [round(kx[0]), round(kx[1])] } : {}),
        ...(ky ? { off_axis_ky_n_per_mm: [round(ky[0]), round(ky[1])] } : {}),
      },
    };
  }

  if (seg.measured_stress_strain) {
    if (kind !== "flat") {
      throw new Error(`${label}: measured_stress_strain is supported for flat segments; use measured_moment_angle for circular notches.`);
    }
    const pts = seg.measured_stress_strain.points;
    const xs = pts.map((p) => p.strain);
    const ys = pts.map((p) => p.stress_mpa);
    validateCurve(xs, ys, `${label} measured_stress_strain`);
    const maxStrain = xs[xs.length - 1];
    const maxAngleRad = (2 * span * maxStrain) / t;
    const eInit = ys[1] / xs[1];
    const I = (b * t ** 3) / 12;
    const kInit = (eInit * I) / span;
    // Integrate sigma(e)*e exactly on each linear piece. A single Gaussian
    // rule over the whole curve can miss a sharp knee near the outer fibre.
    const integral = (a:number,b:number,sa:number,sb:number) =>
      (b-a)*(sa*(2*a+b)+sb*(a+2*b))/6;
    const prefix=[0];
    for(let i=1;i<xs.length;i++)
      prefix.push(prefix[i-1]+integral(xs[i-1],xs[i],ys[i-1],ys[i]));
    const momentAt = (th: number) => {
      if (th <= 0) return 0;
      const e = Math.min(maxStrain, (t * th) / (2 * span));
      let lo=0,hi=xs.length-1;
      while(hi-lo>1){
        const mid=(lo+hi)>>1;
        if(xs[mid]<e)lo=mid;else hi=mid;
      }
      const sigma=ys[lo]+(ys[hi]-ys[lo])*(e-xs[lo])/(xs[hi]-xs[lo]);
      return 0.5*b*t*t*(prefix[lo]+integral(xs[lo],e,ys[lo],sigma))/(e*e);
    };
    const mMax = momentAt(maxAngleRad);
    const angleAt = (m: number) => {
      if (m <= 0) return 0;
      if (m > mMax * (1 + 1e-9)) throw new Error(`${label}: moment exceeds measured stress-strain domain.`);
      let lo = 0, hi = maxAngleRad;
      for (let i = 0; i < 60; i++) {
        const mid = 0.5 * (lo + hi);
        if (momentAt(mid) < m) lo = mid; else hi = mid;
      }
      return 0.5 * (lo + hi);
    };
    return {
      index, label, kind, span_mm: span, thickness_mm: t, width_mm: b,
      constitutive: "measured_stress_strain",
      modulus_range_mpa: [eInit, eInit],
      reversible_strain_limit: seg.reversible_strain_limit,
      initial_k_n_mm_rad: [kInit, kInit],
      momentAt: (th) => momentAt(th),
      maxAngleRad,
      maxMoment: () => mMax,
      angleAt: (m) => angleAt(m),
      peakStrainAt: (th) => (t * Math.abs(th)) / (2 * span),
      minRadiusAt: (th) => (Math.abs(th) > 1e-12 ? span / Math.abs(th) : Infinity),
    };
  }

  // measured_moment_angle
  const pts = seg.measured_moment_angle!.points;
  const xs = pts.map((p) => p.angle_deg * DEG);
  const ys = pts.map((p) => p.moment_n_mm);
  validateCurve(xs, ys, `${label} measured_moment_angle`);
  if (ys.some((v,i) => i && v === ys[i-1]))
    throw new Error(`${label}: require strictly increasing moment for a unique angle. A plateau does not identify rotation at that moment.`);
  const maxAngleRad = xs[xs.length - 1];
  const mMax = ys[ys.length - 1];
  const kInit = ys[1] / xs[1];
  const tr = tOverR;
  const stressFactor = kind === "circular_notch"
    ? (tr! >= 0.05 && tr! <= 0.65 ? circularNotchSchotborgh(tr!).stress_over_psi_e : 0.5 * circularNotchParos(tr!).kt * circularNotchDimlessEB(tr!))
    : t / (2 * span);
  return {
    index, label, kind, span_mm: span, thickness_mm: t, width_mm: b,
    notch_radius_mm: notchR, t_over_r: tr,
    constitutive: "measured_moment_angle",
    reversible_strain_limit: seg.reversible_strain_limit,
    initial_k_n_mm_rad: [kInit, kInit],
    momentAt: (th) => interpCurve(xs, ys, th),
    maxAngleRad,
    maxMoment: () => mMax,
    angleAt: (m) => {
      if (m <= 0) return 0;
      if (m > mMax * (1 + 1e-9)) throw new Error(`${label}: moment exceeds measured moment-angle domain.`);
      return interpCurve(ys, xs, Math.min(m, mMax));
    },
    peakStrainAt: (th) => stressFactor * Math.abs(th),
    minRadiusAt: (th) => {
      const eps = stressFactor * Math.abs(th);
      return eps > 1e-12 ? t / (2 * eps) : Infinity;
    },
  };
}

/** Exact circular-arc kinematics for flat strips. Notches use a central pivot. */
function traceExtent(models: SegmentModel[], anglesRad: number[]) {
  let x = 0, y = 0, psi = 0;
  let flatLen = 0;
  const segExtents = models.map((m, i) => {
    const th = anglesRad[i];
    const start = { x_mm: round(x), y_mm: round(y), angle_deg: round(psi / DEG) };
    flatLen += m.span_mm;
    if (m.kind === "flat") {
      if (Math.abs(th) < 1e-6) {
        x += m.span_mm * Math.cos(psi + 0.5 * th);
        y += m.span_mm * Math.sin(psi + 0.5 * th);
      } else {
        x += (m.span_mm / th) * (Math.sin(psi + th) - Math.sin(psi));
        y += (m.span_mm / th) * (Math.cos(psi) - Math.cos(psi + th));
      }
    } else {
      const half = 0.5 * m.span_mm;
      x += half * (Math.cos(psi) + Math.cos(psi + th));
      y += half * (Math.sin(psi) + Math.sin(psi + th));
    }
    psi += th;
    return {
      start,
      end: { x_mm: round(x), y_mm: round(y), angle_deg: round(psi / DEG) },
    };
  });
  return {
    flat_length_mm: round(flatLen),
    tip_x_mm: round(x),
    tip_y_mm: round(y),
    chord_mm: round(Math.hypot(x, y)),
    foreshortening_mm: round(flatLen - x),
    segments: segExtents,
  };
}

type SeriesSolveResult =
  | { ok: true; moment: number; angles: number[] }
  | { ok: false; maxMoment: number; maxReachableRad?: number };

/** Solves series equilibrium M_1(theta_1) = ... = M_n(theta_n) = M for a per-segment bound vector (0=soft, 1=stiff). */
function solveSeriesByAngle(models: SegmentModel[], targetRad: number, bounds: (0 | 1)[]): SeriesSolveResult {
  const allLinear = models.every((m) => m.constitutive === "linear");
  if (allLinear) {
    const cTotal = models.reduce((s, m, i) => s + 1 / m.initial_k_n_mm_rad[bounds[i]], 0);
    const M = targetRad / cTotal;
    const angles = models.map((m, i) => M / m.initial_k_n_mm_rad[bounds[i]]);
    return { ok: true, moment: M, angles };
  }
  const mCap = Math.min(...models.map((m, i) => m.maxMoment(bounds[i])));
  const maxReachable = models.reduce((s, m, i) => s + m.angleAt(mCap, bounds[i]), 0);
  if (targetRad > maxReachable * (1 + 1e-9)) {
    return { ok: false, maxReachableRad: maxReachable, maxMoment: mCap };
  }
  let lo = 0, hi = mCap;
  for (let iter = 0; iter < 64; iter++) {
    const mid = 0.5 * (lo + hi);
    const sum = models.reduce((s, m, i) => s + m.angleAt(mid, bounds[i]), 0);
    if (sum < targetRad) lo = mid; else hi = mid;
  }
  const M = 0.5 * (lo + hi);
  return { ok: true, moment: M, angles: models.map((m, i) => m.angleAt(M, bounds[i])) };
}

function solveSeriesByMoment(models: SegmentModel[], moment: number, bound: 0 | 1): SeriesSolveResult {
  const mCap = Math.min(...models.map((m) => m.maxMoment(bound)));
  if (moment > mCap * (1 + 1e-9)) {
    return { ok: false, maxMoment: mCap };
  }
  const angles = models.map((m) => m.angleAt(moment, bound));
  return { ok: true, moment, angles };
}

/** Optional multi-segment planar elastica ODE solver for varying bending moment under transverse dead end load F.
 * Backward RK4 shooting from tip (u=0, psi=phi, dx=0) to clamped root (u=L, psi=0).
 */
function solveVaryingEndLoad(models: SegmentModel[], forceN: number, leverArmMm: number, bound: 0 | 1 | (0 | 1)[]) {
  if (models.some((m) => m.kind !== "flat" || m.constitutive !== "linear")) {
    return { status: "unsupported" as const, reason: "Varying end-load planar elastica check currently applies to linear-elastic flat segment chains." };
  }
  const totalL = models.reduce((s, m) => s + m.span_mm, 0);
  const segs = models.map((m,i) => ({
    L: m.span_mm,
    t: m.thickness_mm,
    EI: m.initial_k_n_mm_rad[typeof bound === "number" ? bound : bound[i]] * m.span_mm,
  }));

  function shoot(phi: number, stepsPerSeg: number) {
    let psi = phi;
    let dx = 0;
    let dy = 0;
    const armProj = leverArmMm * Math.cos(phi);
    let maxStrain = 0;
    const strains = new Array<number>(segs.length).fill(0);
    for (let idx = segs.length - 1; idx >= 0; idx--) {
      const { L, t, EI } = segs[idx];
      const h = L / stepsPerSeg;
      for (let k = 0; k < stepsPerSeg; k++) {
        const kappa = (d: number) => (forceN * (d + armProj)) / EI;
        const k1_dx = Math.cos(psi), k1_dy = Math.sin(psi), k1_p = -kappa(dx);
        const p2 = psi + 0.5 * h * k1_p, dx2 = dx + 0.5 * h * k1_dx;
        const k2_dx = Math.cos(p2), k2_dy = Math.sin(p2), k2_p = -kappa(dx2);
        const p3 = psi + 0.5 * h * k2_p, dx3 = dx + 0.5 * h * k2_dx;
        const k3_dx = Math.cos(p3), k3_dy = Math.sin(p3), k3_p = -kappa(dx3);
        const p4 = psi + h * k3_p, dx4 = dx + h * k3_dx;
        const k4_dx = Math.cos(p4), k4_dy = Math.sin(p4), k4_p = -kappa(dx4);
        psi += (h / 6) * (k1_p + 2 * k2_p + 2 * k3_p + k4_p);
        dx += (h / 6) * (k1_dx + 2 * k2_dx + 2 * k3_dx + k4_dx);
        dy += (h / 6) * (k1_dy + 2 * k2_dy + 2 * k3_dy + k4_dy);
        // On the fundamental branch the tangent angle never crosses zero
        // before the clamp. A folded or oscillatory continuation is not a solution.
        if (psi < -1e-6 || psi > phi+1e-6 || dx < 0)
          return {rootPsi:-1,tipX:dx,tipY:dy,rootMoment:0,maxStrain,strains};
        const strain = (0.5 * t * forceN * (dx + armProj)) / EI;
        strains[idx] = Math.max(strains[idx], strain);
        if (strain > maxStrain) maxStrain = strain;
      }
    }
    return { rootPsi: psi, tipX: dx, tipY: dy, rootMoment: forceN * (dx + armProj), maxStrain, strains };
  }

  const phiMax = 1.55;
  if (shoot(phiMax, 120).rootPsi < 0) {
    return { status: "outside_branch" as const, reason: "End load exceeds principal planar elastica branch (tip angle > 88.8 deg)." };
  }
  let lo = 0, hi = phiMax;
  for (let i = 0; i < 52; i++) {
    const mid = 0.5 * (lo + hi);
    if (shoot(mid, 120).rootPsi < 0) lo = mid; else hi = mid;
  }
  const phi = 0.5 * (lo + hi);
  const fine = shoot(phi, 240);
  const residual = Math.abs(fine.rootPsi);
  if (!Number.isFinite(residual) || residual > 1e-6) {
    return { status: "outside_branch" as const, reason: "Planar elastica shooting residual exceeded 1e-6 rad." };
  }
  return {
    status: "ok" as const,
    force_n: forceN,
    lever_arm_mm: leverArmMm,
    bridge_length_mm: round(totalL),
    tip_angle_deg: round(phi / DEG),
    tip_x_mm: round(fine.tipX),
    tip_y_mm: round(fine.tipY),
    root_moment_n_mm: round(fine.rootMoment),
    peak_strain: round(fine.maxStrain),
    outside_linear_screen: fine.maxStrain > .02,
    segments: models.map((m,i)=>({label:m.label,peak_strain:round(fine.strains[i]),outside_linear_screen:fine.strains[i]>.02,
      ...(m.reversible_strain_limit===undefined?{}:{reversible_strain_limit:m.reversible_strain_limit,
        reversible_limit_exceeded:fine.strains[i]>m.reversible_strain_limit})})),
    root_angle_residual_rad: Number(residual.toExponential(2)),
  };
}

function strainRegime(eps: number): "linear_small_strain" | "moderate_nonlinear" | "high_strain" {
  return eps <= 0.02 ? "linear_small_strain" : eps <= 0.10 ? "moderate_nonlinear" : "high_strain";
}

export function flexure(q: FlexureRequest) {
  if (!q.segments || q.segments.length === 0) throw new Error("Supply at least one compliant segment.");
  if (q.target_angle_deg === undefined && q.moment_n_mm === undefined && q.end_load_n === undefined) {
    throw new Error("Supply target_angle_deg, moment_n_mm or end_load_n.");
  }
  if (q.target_angle_deg !== undefined && q.moment_n_mm !== undefined)
    throw new Error("Choose target_angle_deg or moment_n_mm for the pure moment case. They cannot both prescribe the solution.");
  if (q.lever_arm_mm !== undefined && q.end_load_n === undefined)
    throw new Error("lever_arm_mm requires end_load_n.");
  if (q.sample_angles_deg && q.target_angle_deg===undefined && q.moment_n_mm===undefined)
    throw new Error("sample_angles_deg requires a pure moment or target angle case.");
  const models = q.segments.map((s, i) => buildSegment(s, i, q.width_mm));
  const cLow = models.reduce((s, m) => s + 1 / m.initial_k_n_mm_rad[1], 0);
  const cHigh = models.reduce((s, m) => s + 1 / m.initial_k_n_mm_rad[0], 0);
  const kTotalRad: Range = [1 / cHigh, 1 / cLow];
  const kTotalDeg: Range = [kTotalRad[0] * DEG, kTotalRad[1] * DEG];

  const warnings: string[] = [];
  const references: Record<string, string> = {};

  for (let i = 0; i + 1 < models.length; i++) {
    const a = models[i].modulus_range_mpa, b = models[i + 1].modulus_range_mpa;
    if (a && b) {
      const ma = 0.5 * (a[0] + a[1]), mb = 0.5 * (b[0] + b[1]);
      const ratio = Math.max(ma / mb, mb / ma);
      if (ratio >= 50) {
        warnings.push(`Severe modulus jump (${round(ratio)}x) between ${models[i].label} and ${models[i + 1].label}: high peel/shear concentration at the transition; require positive mechanical interlock or graded wall/infill transition.`);
      } else if (ratio >= 10) {
        warnings.push(`Large modulus jump (${round(ratio)}x) between ${models[i].label} and ${models[i + 1].label}: check transition fillet and bond peel.`);
      }
    }
  }
  if (models.some((m) => m.notch_check)) {
    references.circular_notch = "Schotborgh et al. (2005) Precision Eng. 29(1):41-47 [10.1016/j.precisioneng.2004.04.003]. Yong, Lu & Handley (2008) Precision Eng. 32(2):63-70 [10.1016/j.precisioneng.2007.05.002].";
  }
  for (const m of models) {
    if (m.notch_check) {
      if (!m.notch_check.schotborgh_used) {
        warnings.push(`${m.label}: t/R=${m.notch_check.t_over_r} is outside the rotational comparison range [0.05, 0.65]. Using a 1D Euler-Bernoulli approximation.`);
      } else if (m.notch_check.t_over_r > 0.15) {
        warnings.push(`${m.label}: circular notch t/R=${m.notch_check.t_over_r} (>0.15); 1D Euler-Bernoulli overpredicts stiffness by ${m.notch_check.eb_overprediction_pct}%. Using Schotborgh FEA-corrected stiffness and stress.`);
      }
    }
  }
  if (q.anchorage) {
    const { kind, embedment_mm, rigid_lip_mm } = q.anchorage;
    if (kind === "flat_butt") {
      warnings.push("A flat butt joint relies on adhesion. Check shear and peel on the printed pair or provide positive capture.");
    } else if (kind === "dovetail") {
      warnings.push("Anchorage dovetail: shallow dovetails in soft TPU can fail by elastic squeeze-out well below TPU neck tensile capacity; prefer 90-deg captive-T, through-key, or 3D encapsulation.");
    }
    if (embedment_mm !== undefined) {
      warnings.push(`Anchorage embedment ${embedment_mm} mm. Check pull-out, root peel and local strain for this material pair and joint geometry.`);
    }
    if (rigid_lip_mm !== undefined) {
      warnings.push(`Rigid pocket lip ${rigid_lip_mm} mm. Lip bending and fracture across printed layers are unverified.`);
    }
  } else {
    warnings.push("No anchorage specified: compliant bridge predictions assume rigid-to-flexible ends do not peel, slip, or crack the rigid pocket lip.");
  }

  let pureMomentResult: Record<string, unknown> | undefined;
  let status: "screen" | "outside_measured_curve" | "outside_model" | "unknown" = "screen";

  if (q.target_angle_deg !== undefined || q.moment_n_mm !== undefined) {
    const allSoftBounds: (0 | 1)[] = models.map(() => 0);
    const allStiffBounds: (0 | 1)[] = models.map(() => 1);
    const soft = q.target_angle_deg !== undefined
      ? solveSeriesByAngle(models, q.target_angle_deg * DEG, allSoftBounds)
      : solveSeriesByMoment(models, q.moment_n_mm!, 0);
    const stiff = q.target_angle_deg !== undefined
      ? solveSeriesByAngle(models, q.target_angle_deg * DEG, allStiffBounds)
      : solveSeriesByMoment(models, q.moment_n_mm!, 1);

    if (!soft.ok || !stiff.ok) {
      status = "outside_measured_curve";
      const limitRad = !soft.ok && soft.maxReachableRad !== undefined ? soft.maxReachableRad : !stiff.ok ? stiff.maxReachableRad : undefined;
      pureMomentResult = {
        status,
        next: "Requested angle or moment exceeds the caller-supplied measured curve. Extend the measured branch; no extrapolation.",
        ...(limitRad !== undefined ? { max_measured_angle_deg: round(limitRad / DEG) } : {}),
        max_measured_moment_n_mm: round(Math.min(!soft.ok ? soft.maxMoment : Infinity, !stiff.ok ? stiff.maxMoment : Infinity)),
      };
    } else {
      const totalAngleDeg: Range = [
        round(Math.min(soft.angles.reduce((a, b) => a + b, 0), stiff.angles.reduce((a, b) => a + b, 0)) / DEG),
        round(Math.max(soft.angles.reduce((a, b) => a + b, 0), stiff.angles.reduce((a, b) => a + b, 0)) / DEG),
      ];
      const momentRange: Range = [round(Math.min(soft.moment, stiff.moment)), round(Math.max(soft.moment, stiff.moment))];
      const extSoft = traceExtent(models, soft.angles);
      const extStiff = traceExtent(models, stiff.angles);

      // Under prescribed total angle with >=2 segments, all-soft/all-stiff bound total moment
      // but DO NOT bound individual segment rotation/strain. Evaluate opposing mixed-stiffness
      // endpoints (segment i soft + others stiff for max strain; i stiff + others soft for min strain).
      const useMixedEndpoints = models.length > 1 &&
        models.some((m) => m.initial_k_n_mm_rad[0] !== m.initial_k_n_mm_rad[1]);

      let maxOverallStrain = 0;
      const segReports = models.map((m, i) => {
        const candidates = [soft.angles[i], stiff.angles[i]];
        const shareCandidates = [
          soft.angles[i] / soft.angles.reduce((a, b) => a + b, 0),
          stiff.angles[i] / stiff.angles.reduce((a, b) => a + b, 0),
        ];
        if (useMixedEndpoints) {
          const maxBounds: (0 | 1)[] = models.map((_, j) => (j === i ? 0 : 1));
          const minBounds: (0 | 1)[] = models.map((_, j) => (j === i ? 1 : 0));
          for (const bVec of [maxBounds, minBounds]) {
            const mixed = q.target_angle_deg===undefined
              ? {ok:true,angles:models.map((other,j)=>other.angleAt(q.moment_n_mm!,bVec[j]))}
              : solveSeriesByAngle(models, q.target_angle_deg * DEG, bVec);
            if (mixed.ok) {
              candidates.push(mixed.angles[i]);
              const tot = mixed.angles.reduce((a, b) => a + b, 0);
              if (tot > 0) shareCandidates.push(mixed.angles[i] / tot);
            }
          }
        }
        const aLo = Math.min(...candidates);
        const aHi = Math.max(...candidates);
        const eLo = m.peakStrainAt(aLo);
        const eHi = m.peakStrainAt(aHi);
        if (eHi > maxOverallStrain) maxOverallStrain = eHi;
        const rLo = m.minRadiusAt(aHi);
        const rHi = m.minRadiusAt(aLo);
        const regime = strainRegime(eHi);
        const selfInversion = m.kind === "flat" && eHi >= 1.0;
        const revExceeded = m.reversible_strain_limit !== undefined && eHi > m.reversible_strain_limit;
        if (selfInversion || revExceeded || m.constitutive==="linear" && eHi>.02) status="outside_model";
        if (selfInversion) {
          warnings.push(`${m.label}: bend radius R <= t/2 (outer strain ${(eHi * 100).toFixed(1)}% >= 100%): inner surface collapses to zero or negative radius; continuum beam bending kinematics are invalid.`);
        }
        if (revExceeded) {
          warnings.push(`${m.label}: peak strain ${(eHi * 100).toFixed(1)}% exceeds declared reversible_strain_limit ${(m.reversible_strain_limit! * 100).toFixed(1)}%.`);
        }
        if (regime === "high_strain") {
          warnings.push(`${m.label}: peak outer-fiber strain ${(eHi * 100).toFixed(1)}% (>10%): check for yield, cyclic softening, hysteresis and permanent set on the specific print. Ultimate break elongation is not reversible working strain.`);
        } else if (regime === "moderate_nonlinear") {
          warnings.push(`${m.label}: peak strain ${(eHi * 100).toFixed(1)}% (2%-10%): beyond the 2% linear elastic screen; verify with a matched cyclic bend test.`);
        }
        return {
          label: m.label,
          kind: m.kind,
          constitutive: m.constitutive,
          span_mm: round(m.span_mm),
          thickness_mm: round(m.thickness_mm),
          width_mm: round(m.width_mm),
          initial_stiffness_n_mm_per_rad: [round(m.initial_k_n_mm_rad[0]), round(m.initial_k_n_mm_rad[1])],
          rotation_deg: [round(aLo / DEG), round(aHi / DEG)],
          rotation_share: [round(Math.min(...shareCandidates)), round(Math.max(...shareCandidates))],
          peak_strain: [round(eLo), round(eHi)],
          peak_strain_pct: [round(eLo * 100), round(eHi * 100)],
          min_bend_radius_mm: [Number.isFinite(rLo) ? round(rLo) : null, Number.isFinite(rHi) ? round(rHi) : null],
          regime,
          ...(m.reversible_strain_limit !== undefined ? { reversible_strain_limit: m.reversible_strain_limit, reversible_limit_exceeded: revExceeded } : {}),
          extent_soft_bound: extSoft.segments[i],
          ...(m.notch_check ? { circular_notch_check: m.notch_check } : {}),
        };
      });

      if (maxOverallStrain > 0.10 || totalAngleDeg[1] >= 60) {
        references.living_hinge_fatigue = "Balderrama-Armendariz et al. (2019) Int. J. Adv. Manuf. Technol. 105:233-245 [10.1007/s00170-019-04196-x]: folding endurance on specific printed specimens. No cycle count transfers to this hinge.";
      }

      // Evaluate at the raw endpoint. Rounding a measured angle upwards
      // before this solve can move a valid last point outside its domain.
      const refMaxDeg = q.target_angle_deg ?? soft.angles.reduce((a,b)=>a+b,0)/DEG;
      const sampleAngles = q.sample_angles_deg ?? [0.25, 0.5, 0.75, 1].map((f) => refMaxDeg * f);
      const moment_angle_curve = sampleAngles.map((deg) => {
        const r0 = solveSeriesByAngle(models, deg * DEG, allSoftBounds);
        const r1 = solveSeriesByAngle(models, deg * DEG, allStiffBounds);
        const angle_deg = round(deg);
        if (!r0.ok || !r1.ok) return { angle_deg, status: "outside_measured_curve" as const };
        let worstStrain = 0, outside_linear_screen = false, reversible_limit_exceeded = false;
        for (const [i,m] of models.entries()) {
          let rotation = Math.max(r0.angles[i], r1.angles[i]);
          if (useMixedEndpoints) {
            const mixed = solveSeriesByAngle(models, deg * DEG, models.map((_, j) => (j === i ? 0 : 1)));
            if (!mixed.ok) return {angle_deg, status: "outside_measured_curve" as const};
            rotation = Math.max(rotation, mixed.angles[i]);
          }
          const strain = m.peakStrainAt(rotation);
          worstStrain = Math.max(worstStrain, strain);
          outside_linear_screen ||= (m.kind === "flat" && strain >= 1.0) || (m.constitutive === "linear" && strain > .02);
          reversible_limit_exceeded ||= m.reversible_strain_limit !== undefined && strain > m.reversible_strain_limit;
        }
        return {
          angle_deg,
          status: outside_linear_screen || reversible_limit_exceeded ? "outside_model" as const : "screen" as const,
          outside_linear_screen, reversible_limit_exceeded,
          moment_n_mm: [round(Math.min(r0.moment, r1.moment)), round(Math.max(r0.moment, r1.moment))],
          max_peak_strain: round(worstStrain),
        };
      });

      if (moment_angle_curve.some(p => p.status !== "screen"))
        warnings.push("One or more sampled angles exceed a model, measured or reversible strain limit. Check each sample separately from the requested load or angle.");
      pureMomentResult = {
        mode: "pure_end_moment_finite_rotation",
        extent_basis: "The two extents show matched soft and stiff cases. They do not bound shape for independent segment stiffnesses.",
        total_angle_deg: totalAngleDeg,
        moment_n_mm: momentRange,
        strain_bounds_basis: useMixedEndpoints ? "opposing_mixed_stiffness_endpoints" : "matched_endpoints",
        overall_regime: strainRegime(maxOverallStrain),
        max_peak_strain: round(maxOverallStrain),
        extent_soft_bound: {
          flat_length_mm: extSoft.flat_length_mm,
          tip_x_mm: extSoft.tip_x_mm,
          tip_y_mm: extSoft.tip_y_mm,
          chord_mm: extSoft.chord_mm,
          foreshortening_mm: extSoft.foreshortening_mm,
        },
        extent_stiff_bound: {
          flat_length_mm: extStiff.flat_length_mm,
          tip_x_mm: extStiff.tip_x_mm,
          tip_y_mm: extStiff.tip_y_mm,
          chord_mm: extStiff.chord_mm,
          foreshortening_mm: extStiff.foreshortening_mm,
        },
        segments: segReports,
        moment_angle_curve,
      };
    }
  }

  let varyingEndLoad: Record<string, unknown> | undefined;
  if (q.end_load_n !== undefined) {
    const arm = q.lever_arm_mm ?? 0;
    const soft = solveVaryingEndLoad(models, q.end_load_n, arm, 0);
    const stiff = solveVaryingEndLoad(models, q.end_load_n, arm, 1);
    const cases = [soft, stiff];
    const uncertain = models.some(m => m.initial_k_n_mm_rad[0] !== m.initial_k_n_mm_rad[1]);
    if (soft.status === "ok" && stiff.status === "ok" && uncertain && models.length > 1) {
      // Softening a downstream zone shortens the moment arm. A soft root
      // and stiff tip can therefore have more strain than the all-soft case.
      for (const [i,m] of models.entries()) {
        if (m.initial_k_n_mm_rad[0] === m.initial_k_n_mm_rad[1]) continue;
        const bounds = models.map((_,j) => i === j ? 0 as const : 1 as const);
        cases.push(solveVaryingEndLoad(models, q.end_load_n, arm, bounds));
      }
    }
    const resolved = cases.filter(c => c.status === "ok");
    for (const solution of cases) {
      if (solution.status !== "ok") {
        if (status === "screen") status = solution.status === "unsupported" ? "unknown" : "outside_model";
        if (!warnings.includes(solution.reason)) warnings.push(solution.reason);
      }
    }
    // Mixed samples are still just samples. For each section the projected
    // moment arm is bounded by the remaining arc length plus the rigid arm.
    // Pair this with its lowest EI to cover the whole uncertainty interval.
    const strain_screen = resolved.length ? models.map((m,i) => {
      const reach = arm + models.slice(i).reduce((s,v) => s + v.span_mm, 0);
      const upper_bound = q.end_load_n! * reach * m.thickness_mm / (2 * m.initial_k_n_mm_rad[0] * m.span_mm);
      const limit = Math.min(.02, m.reversible_strain_limit ?? Infinity);
      const sampled_peak_strain = Math.max(...resolved.map(c => c.segments[i].peak_strain));
      const eLow = m.modulus_range_mpa?.[0];
      // Screen transverse shear on short/deep segments: Euler-Bernoulli elastica omits
      // Timoshenko shear deflection (dominant for L/t < 4) and interlayer shear strain
      // (peak tau = 1.5*F/(b*t), conservative FDM G/E = 0.08 -> gamma = tau/(0.08*E_low)).
      const shear_strain_upper = eLow && eLow > 0 ? (1.5 * q.end_load_n!) / (m.width_mm * m.thickness_mm * 0.08 * eLow) : 0;
      const short_span = m.span_mm / m.thickness_mm < 4 && arm === 0 && models.length === 1;
      const shear_exceeded = shear_strain_upper > 0.05 || short_span;
      const exceeded = resolved.some(c => c.segments[i].outside_linear_screen || c.segments[i].reversible_limit_exceeded) || shear_exceeded;
      const unresolved = resolved.length !== cases.length || (uncertain && upper_bound > limit);
      return {label:m.label, sampled_peak_strain, upper_bound, limit,
        ...(shear_strain_upper > 0 ? {shear_strain_upper_bound: round(shear_strain_upper)} : {}),
        ...(shear_exceeded ? {shear_screen_exceeded: true} : {}),
        status:exceeded ? "outside_model" : unresolved ? "unresolved" : "screen"};
    }) : [];
    if (strain_screen.some(c => c.status === "outside_model")) {
      if (status === "screen" || status === "unknown") status = "outside_model";
      if (strain_screen.some(c => (c as {shear_screen_exceeded?: boolean}).shear_screen_exceeded)) {
        warnings.push("Short span or transverse shear exceeds Euler-Bernoulli planar elastica assumptions (L/t < 4 or conservative FDM shear strain > 5%). Use a shear-inclusive section check or measured test.");
      } else {
        warnings.push("The end load exceeds the 2% linear screen or a segment’s declared reversible strain. Treat the computed shape as diagnostic only.");
      }
    } else if (strain_screen.some(c => c.status === "unresolved")) {
      if (status === "screen") status = "unknown";
      warnings.push("Sampled end loads did not establish the strain limit across the stiffness range. The full-length lever bound is conservative.");
    }
    varyingEndLoad = {
      mode: "varying_end_load_planar_elastica",
      soft_bound: soft,
      stiff_bound: stiff,
      strain_screen,
      note: "Separate transverse dead load. Numerical inextensible planar elastica with a rigid lever. Tip coordinates end at the compliant strip. Soft and stiff cases are scenarios. Shear, viscoelasticity and anchorage slip are excluded.",
    };
  }

  return {
    status,
    ...(q.source ? { source: q.source } : {}),
    ...(q.conditions ? { conditions: q.conditions } : {}),
    width_mm: q.width_mm,
    segment_count: models.length,
    initial_rotational_stiffness_n_mm_per_rad: [round(kTotalRad[0]), round(kTotalRad[1])],
    initial_rotational_stiffness_n_mm_per_deg: [round(kTotalDeg[0]), round(kTotalDeg[1])],
    ...(pureMomentResult ? { pure_moment: pureMomentResult } : {}),
    ...(varyingEndLoad ? { varying_end_load: varyingEndLoad } : {}),
    warnings,
    assumptions: [
      "Inextensible neutral axis, plane sections remain plane, uniform properties within each segment, isothermal immediate response.",
      "Pure moment uses circular arcs for uniform strips and a pivot approximation for notches. Tension and compression are assumed symmetric for stress curves. Check self-contact separately. Linear response is screened to 2% strain.",
      "No viscoelastic creep/relaxation, Mullins hysteresis, interlayer delamination, stack/fatigue certification, or Shore-to-modulus conversion. Ultimate break elongation is never reversible working strain.",
    ],
    ...(Object.keys(references).length ? { references } : {}),
  };
}
