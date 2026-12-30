/** Grade-aware compliant-bridge and flexure-hinge layer.
 * Resolves per-zone library grades and axes via estimate.planning and strip-data/tension,
 * while preserving direct laboratory branches (modulus_mpa, measured_stress_strain, measured_moment_angle).
 * Never converts Shore hardness to modulus, never guesses an unreported axis, and never treats
 * uniaxial tension or break elongation as a flexural or reversible-strain certificate.
 */

import {
  flexure,
  flexureCommonProperties,
  flexureSegmentProperties,
  circularNotchDimlessEB,
  circularNotchParos,
  circularNotchSchotborgh,
  type FlexureRequest,
  type FlexureSegment,
  type Range,
} from "./flexure.js";
import {
  exposureInput,
  identity,
  planning,
  type Exposure,
  type Treatment,
} from "./estimate.js";
import { stripGrade, study } from "./strip-data.js";
import type { Axis, Grade } from "./materials.js";

export type StockFlexureSegment = FlexureSegment & {
  grade?: string;
  axis?: Axis;
  family?: string;
  exposure?: Exposure;
  treatment?: Treatment;
};

export type StockFlexureRequest = Omit<FlexureRequest, "segments"> & {
  segments: StockFlexureSegment[];
};

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", properties, required, additionalProperties: false,
});

const stockSegmentSchema = obj({
  ...flexureSegmentProperties,
  grade: { type: "string", minLength: 1, maxLength: 128, description: "Library or third-party filament grade. Mutually exclusive with modulus_mpa, measured_stress_strain, and measured_moment_angle." },
  axis: { type: "string", enum: ["xy", "edge", "z"], description: "Required print orientation when grade is supplied. Never guessed." },
  family: { type: "string", minLength: 1, maxLength: 64, description: "Optional polymer family hint for unlisted engineering stock (e.g. PCTG, ASA)." },
  exposure: exposureInput,
  treatment: { type: "string", enum: ["as_printed", "annealed"] },
}, ["thickness_mm"]);

export const stockFlexureInput = {
  ...obj({
    ...flexureCommonProperties,
    segments: { type: "array", minItems: 1, maxItems: 12, items: stockSegmentSchema },
  }, ["width_mm", "segments"]),
  description: "Series compliant bridge or circular-notch flexure hinge. Each zone takes either direct laboratory inputs (modulus_mpa, measured_stress_strain, measured_moment_angle) or a library grade with explicit axis (xy/edge/z). Never converts Shore hardness to modulus.",
};

const DEG = Math.PI / 180;
const round = (x: number) => Number(x.toPrecision(6));

type SegmentEvidence = {
  label: string;
  resolved: boolean;
  basis: string;
  grade?: string;
  axis?: Axis;
  polymer?: string;
  role?: string;
  property?: string;
  bounds_mpa?: Range;
  underlying_basis?: string;
  coverage?: string;
  representative_grade?: string;
  is_tensile_proxy: boolean;
  summary?: string;
  caution?: string;
  reason?: string;
};

function resolveSegment(seg: StockFlexureSegment, index: number, all: Grade[]): {
  segment?: FlexureSegment;
  evidence: SegmentEvidence;
  warnings: string[];
} {
  const label = seg.label ?? `segment_${index + 1}`;
  const hasDirect = [seg.modulus_mpa, seg.measured_stress_strain, seg.measured_moment_angle].filter(Boolean).length;
  const hasStockMeta = [seg.axis, seg.family, seg.exposure, seg.treatment].some((v) => v !== undefined);

  if (!seg.grade) {
    if (hasStockMeta) {
      throw new Error(`${label}: axis, family, exposure, and treatment require grade.`);
    }
    const directBasis = seg.modulus_mpa ? "caller_modulus_mpa" : seg.measured_stress_strain ? "caller_stress_strain" : "caller_moment_angle";
    return {
      segment: seg,
      evidence: {
        label,
        resolved: true,
        basis: directBasis,
        ...(seg.modulus_mpa ? { bounds_mpa: seg.modulus_mpa } : {}),
        is_tensile_proxy: false,
      },
      warnings: [],
    };
  }

  if (hasDirect > 0) {
    throw new Error(`${label}: grade is mutually exclusive with modulus_mpa, measured_stress_strain, and measured_moment_angle.`);
  }
  if (!seg.axis) {
    throw new Error(`${label}: supply explicit axis ("xy", "edge", or "z") when using grade; never guess orientation.`);
  }

  const { grade, axis, family, exposure = "indoor", treatment } = seg;
  const { grade: _g, axis: _a, family: _f, exposure: _e, treatment: _t, ...geom } = seg;
  const id = identity(grade, all);
  const declared = family ? identity(family, all) : undefined;
  const role = id.role ?? declared?.role;
  const caution = id.exact?.reference?.caution;
  const flexPlan = planning(grade, axis, all, family, exposure, "flexural_modulus_mpa", treatment);

  if (flexPlan.basis === "unspecified" || role === "foam" || (role === "support" && flexPlan.polymer !== "HIPS")) {
    return {
      evidence: {
        label,
        resolved: false,
        basis: "unknown",
        grade,
        axis,
        polymer: flexPlan.polymer,
        role,
        is_tensile_proxy: false,
        reason: flexPlan.summary,
        ...(caution ? { caution } : {}),
      },
      warnings: [],
    };
  }

  // 1. Rigid / filled / standard stock: prefer matched flexural modulus on the exact axis.
  if (role !== "flexible") {
    if (flexPlan.flexural_mpa) {
      const w: string[] = [];
      if (flexPlan.basis === "family") {
        w.push(`${label} (${grade}, ${axis.toUpperCase()}): using family-proxy flexural modulus [${flexPlan.flexural_mpa[0]}, ${flexPlan.flexural_mpa[1]}] MPa (coverage: ${flexPlan.coverage ?? "unspecified"}); verify on the actual spool.`);
      }
      if (caution) w.push(`${label}: ${caution}`);
      return {
        segment: { ...geom, label, modulus_mpa: flexPlan.flexural_mpa },
        evidence: {
          label,
          resolved: true,
          basis: flexPlan.basis,
          grade,
          axis,
          polymer: flexPlan.polymer,
          role,
          property: "flexural_modulus_mpa",
          bounds_mpa: flexPlan.flexural_mpa,
          coverage: flexPlan.coverage,
          representative_grade: flexPlan.representative_grade,
          is_tensile_proxy: false,
          summary: flexPlan.summary,
          ...(caution ? { caution } : {}),
        },
        warnings: w,
      };
    }

    // Fallback to matched tensile modulus on the exact same axis only, clearly labelled as a linearised tensile scenario.
    const tensPlan = planning(grade, axis, all, family, exposure, "tensile_modulus_mpa", treatment);
    if (tensPlan.range) {
      const w = [
        `${label} (${grade}, ${axis.toUpperCase()}): no matched flexural modulus; using tensile modulus [${tensPlan.range[0]}, ${tensPlan.range[1]}] MPa as a linearised scenario only (not flexural stiffness, not large-strain bending).`,
      ];
      if (caution) w.push(`${label}: ${caution}`);
      return {
        segment: { ...geom, label, modulus_mpa: tensPlan.range },
        evidence: {
          label,
          resolved: true,
          basis: "tensile_linearised_scenario",
          underlying_basis: tensPlan.basis,
          grade,
          axis,
          polymer: tensPlan.polymer,
          role,
          property: "tensile_modulus_mpa",
          bounds_mpa: tensPlan.range,
          coverage: tensPlan.coverage,
          representative_grade: tensPlan.representative_grade,
          is_tensile_proxy: true,
          summary: tensPlan.summary,
          ...(caution ? { caution } : {}),
        },
        warnings: w,
      };
    }

    return {
      evidence: {
        label,
        resolved: false,
        basis: "unknown",
        grade,
        axis,
        polymer: flexPlan.polymer,
        role,
        is_tensile_proxy: false,
        reason: flexPlan.summary,
        ...(caution ? { caution } : {}),
      },
      warnings: [],
    };
  }

  // 2. Flexible / elastomeric stock: never convert Shore to modulus.
  const kind = seg.kind ?? "flat";
  const strip = axis === "xy" && exposure === "indoor" && kind === "flat" && treatment !== "annealed" ? stripGrade(grade) : undefined;
  if (strip) {
    const data = study();
    // Detect unzeroed tensile-tester preload at the first strain knot so prepending
    // (0, 0) never fabricates an artificially steep initial modulus cliff.
    let preload = 0;
    if (data.strain_pct.length >= 2) {
      const e0 = data.strain_pct[0] / 100, e1 = data.strain_pct[1] / 100;
      const s0 = strip.stress_mpa[0], s1 = strip.stress_mpa[1];
      const slope = e1 > e0 ? (s1 - s0) / (e1 - e0) : 0;
      if (slope > 0 && s0 > 1.5 * slope * e0) {
        preload = Math.max(0, s0 - slope * e0);
      }
    }
    const points = [{ strain: 0, stress_mpa: 0 }];
    let prev = 0;
    for (let i = 0; i < data.strain_pct.length; i++) {
      const s = Math.max(0, strip.stress_mpa[i] - preload);
      if (s < prev) continue;
      prev = s;
      points.push({ strain: data.strain_pct[i] / 100, stress_mpa: s });
    }
    const w = [
      `${label} (${strip.grade}, XY): using published uniaxial tensile strip trace as a nonlinear bending scenario; distinct from flexural test, cyclic hysteresis, and reversible strain limit.`,
    ];
    if (preload > 0) {
      w.push(`${label} (${strip.grade}, XY): subtracted ${preload.toFixed(2)} MPa extrapolated zero-strain fixture preload before integrating bending from (0, 0).`);
    }
    return {
      segment: {
        ...geom,
        label,
        measured_stress_strain: { source: data.paper, conditions: data.conditions, points },
      },
      evidence: {
        label,
        resolved: true,
        basis: "published_strip_tension_trace",
        grade: strip.grade,
        axis,
        polymer: flexPlan.polymer ?? "TPU",
        role: "flexible",
        property: "uniaxial_tension_branch",
        is_tensile_proxy: true,
        ...(preload > 0 ? { zeroed_preload_mpa: Number(preload.toFixed(4)) } : {}),
        summary: `Published XY strip tensile trace (${strip.grade}, ${data.paper}); uniaxial tension scenario, not flexural test or reversible strain limit.`,
      },
      warnings: w,
    };
  }

  // Check matched initial tensile modulus on exact axis first (e.g. Bambu TPU 85A/90A/95A HF/TPU-AMS,
  // BASF Ultrafuse TPU 85A/95A), so a coarse 50%-elongation point never overwrites an ISO 527 modulus
  // and explicit heat-treatment filters (as_printed vs annealed) are always respected.
  const tensPlan = planning(grade, axis, all, family, exposure, "tensile_modulus_mpa", treatment);
  const axisKey = axis === "xy" ? "XY" : axis === "edge" ? "XZ" : "ZX";
  const compTreatment = id.comparator?.treatment;
  const treatmentMatches = !treatment || compTreatment === treatment;
  const stressPts = exposure === "indoor" && kind === "flat" && treatmentMatches
    ? id.comparator?.stress_at_elongation_mpa?.[axisKey]
    : undefined;
  if (stressPts && !tensPlan.range) {
    const sorted = Object.entries(stressPts)
      .map(([pct, mpa]) => ({ strain: Number(pct) / 100, stress_mpa: mpa }))
      .filter((p) => Number.isFinite(p.strain) && p.strain > 0 && Number.isFinite(p.stress_mpa) && p.stress_mpa > 0)
      .sort((a, b) => a.strain - b.strain);
    // Never invent a straight-line chord across 0 -> 50% strain when no small-strain
    // point (< 10%) or initial modulus is published.
    if (sorted.length >= 1 && sorted[0].strain < 0.10) {
      const points = [{ strain: 0, stress_mpa: 0 }, ...sorted];
      return {
        segment: {
          ...geom,
          label,
          measured_stress_strain: {
            source: id.comparator!.url,
            conditions: id.comparator!.conditioning,
            points,
          },
        },
        evidence: {
          label,
          resolved: true,
          basis: "grade_tension_points",
          grade: id.comparator!.grade,
          axis,
          polymer: flexPlan.polymer ?? id.comparator!.polymer,
          role: "flexible",
          property: "uniaxial_tension_branch",
          is_tensile_proxy: true,
          summary: `Published stress-at-elongation points (${id.comparator!.grade}, ${axisKey}); uniaxial tension scenario only.`,
        },
        warnings: [
          `${label} (${id.comparator!.grade}, ${axisKey}): using published uniaxial stress-at-elongation points as a bending scenario; not a flexural or reversible-strain measurement.`,
        ],
      };
    }
  }

  if (tensPlan.range) {
    const w = [
      `${label} (${grade}, ${axis.toUpperCase()}): using published initial tensile modulus [${tensPlan.range[0]}, ${tensPlan.range[1]}] MPa as a linearised bending scenario only; distinct from flexural modulus, large-strain hyperelastic softening, and reversible working strain.`,
    ];
    if (caution) w.push(`${label}: ${caution}`);
    return {
      segment: { ...geom, label, modulus_mpa: tensPlan.range },
      evidence: {
        label,
        resolved: true,
        basis: "tensile_linearised_scenario",
        underlying_basis: tensPlan.basis,
        grade,
        axis,
        polymer: tensPlan.polymer,
        role: "flexible",
        property: "tensile_modulus_mpa",
        bounds_mpa: tensPlan.range,
        coverage: tensPlan.coverage,
        representative_grade: tensPlan.representative_grade,
        is_tensile_proxy: true,
        summary: tensPlan.summary,
        ...(caution ? { caution } : {}),
      },
      warnings: w,
    };
  }

  return {
    evidence: {
      label,
      resolved: false,
      basis: "unknown",
      grade,
      axis,
      polymer: flexPlan.polymer,
      role: "flexible",
      is_tensile_proxy: false,
      reason: tensPlan.summary,
      ...(caution ? { caution } : {}),
    },
    warnings: [],
  };
}

/** Pure geometry-only kinematics when one or more segments lack material stiffness data. No force or moment inferred. */
function conditionalKinematics(segments: StockFlexureSegment[], targetAngleDeg: number) {
  const th = targetAngleDeg * DEG;
  let totalSpan = 0;
  const perSegment = segments.map((s, i) => {
    const label = s.label ?? `segment_${i + 1}`;
    const kind = s.kind ?? "flat";
    const span = kind === "flat" ? (s.length_mm ?? 0) : 2 * (s.notch_radius_mm ?? 0);
    if (!(span > 0)) throw new Error(`${label}: supply positive length_mm (flat) or notch_radius_mm (circular_notch).`);
    totalSpan += span;
    let strainIfConcentrated: number;
    if (kind === "flat") {
      strainIfConcentrated = (s.thickness_mm * th) / (2 * span);
    } else {
      const tr = s.thickness_mm / s.notch_radius_mm!;
      const factor = tr >= 0.05 && tr <= 0.65
        ? circularNotchSchotborgh(tr).stress_over_psi_e
        : 0.5 * circularNotchParos(tr).kt * circularNotchDimlessEB(tr);
      strainIfConcentrated = factor * th;
    }
    const minRadius = strainIfConcentrated > 1e-12 ? s.thickness_mm / (2 * strainIfConcentrated) : null;
    return {
      label,
      kind,
      span_mm: round(span),
      thickness_mm: round(s.thickness_mm),
      if_full_angle_concentrates_here: {
        peak_strain: round(strainIfConcentrated),
        peak_strain_pct: round(strainIfConcentrated * 100),
        min_bend_radius_mm: minRadius !== null && Number.isFinite(minRadius) ? round(minRadius) : null,
      },
    };
  });
  const tipX = Math.abs(th) < 1e-6 ? totalSpan : (totalSpan / th) * Math.sin(th);
  const tipY = Math.abs(th) < 1e-6 ? 0 : (totalSpan / th) * (1 - Math.cos(th));
  return {
    basis: "geometry_only_conditional",
    target_angle_deg: round(targetAngleDeg),
    total_flat_span_mm: round(totalSpan),
    if_uniform_curvature_tip_mm: { x_mm: round(tipX), y_mm: round(tipY), chord_mm: round(Math.hypot(tipX, tipY)) },
    segments: perSegment,
    note: "Pure geometry only. Because at least one zone lacks matched stiffness data, load sharing, moment, and actual per-zone rotation are unresolved.",
  };
}

export function stockFlexure(q: StockFlexureRequest, all: Grade[]) {
  if (!q.segments || q.segments.length === 0) throw new Error("Supply at least one compliant segment.");
  const resolved = q.segments.map((s, i) => resolveSegment(s, i, all));
  const segment_evidence = resolved.map((r) => r.evidence);
  const stockWarnings = resolved.flatMap((r) => r.warnings);
  const unresolved = segment_evidence.filter((e) => !e.resolved);

  const limits = "Compliant-bridge screening scenario only. No stack/laminate bond certificate, no fatigue-life certificate, no reversible-strain guarantee from tensile elongation, and no Shore-to-modulus conversion.";

  if (unresolved.length > 0) {
    return {
      status: "unknown" as const,
      width_mm: q.width_mm,
      segment_count: q.segments.length,
      segment_evidence,
      ...(q.target_angle_deg !== undefined ? { conditional_kinematics: conditionalKinematics(q.segments, q.target_angle_deg) } : {}),
      warnings: stockWarnings,
      limits,
      next: `Unresolved material data for: ${unresolved.map((u) => `${u.label}${u.grade ? ` (${u.grade}, ${u.axis})` : ""}`).join(", ")}. Supply measured modulus_mpa, measured_stress_strain, or measured_moment_angle for those zones.`,
    };
  }

  const { segments: _orig, ...rest } = q;
  const core = flexure({ ...rest, segments: resolved.map((r) => r.segment!) });
  const anyTensileProxy = segment_evidence.some((e) => e.is_tensile_proxy);
  const status = core.status==="screen" && anyTensileProxy ? "linearised_tension_scenario" as const : core.status;

  return {
    ...core,
    status,
    segment_evidence,
    warnings: [...stockWarnings, ...core.warnings],
    limits,
  };
}
