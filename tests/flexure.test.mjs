import assert from "node:assert/strict";
import { test } from "node:test";
import {
  flexure,
  flexureInput,
  circularNotchDimlessEB,
  circularNotchParos,
  circularNotchSchotborgh,
} from "../dist/cad/flexure.js";

const close = (a, b, rel = 1e-4) =>
  assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(b)), `${a} != ${b} (rel tol ${rel})`);

test("flexureInput schema is strict and runtime rejects Shore hardness conversion", () => {
  assert.equal(flexureInput.additionalProperties, false);
  assert.deepEqual(flexureInput.required, ["width_mm", "segments"]);
  assert.throws(
    () =>
      flexure({
        width_mm: 10,
        target_angle_deg: 30,
        segments: [{ length_mm: 5, thickness_mm: 0.8, shore_hardness: 95 }],
      }),
    /Shore/i
  );
  assert.throws(
    () => flexure({ width_mm: 10, segments: [{ length_mm: 5, thickness_mm: 0.8, modulus_mpa: [10, 10] }] }),
    /target_angle_deg|moment_n_mm|end_load_n/
  );
});

test("right-circular notch equations match verified Simpson quadrature and Schotborgh FEA", () => {
  close(circularNotchDimlessEB(0.05), 0.1910, 2e-3);
  close(circularNotchDimlessEB(0.20), 0.3896, 2e-3);
  close(circularNotchDimlessEB(0.50), 0.6412, 2e-3);
  close(circularNotchDimlessEB(0.65), 0.7457, 2e-3);

  close(circularNotchSchotborgh(0.05).k_dimless, 0.1924, 2e-3);
  close(circularNotchSchotborgh(0.20).k_dimless, 0.3675, 2e-3);
  close(circularNotchSchotborgh(0.50).k_dimless, 0.5382, 2e-3);
  close(circularNotchSchotborgh(0.65).k_dimless, 0.5940, 2e-3);

  // Paros simplified matches EB within 3% at t/R=0.20
  const pw20 = circularNotchParos(0.20).k_dimless;
  assert.ok(Math.abs(pw20 - circularNotchDimlessEB(0.20)) / circularNotchDimlessEB(0.20) < 0.03);

  const r = flexure({
    width_mm: 12,
    target_angle_deg: 10,
    segments: [{ label: "notch", kind: "circular_notch", thickness_mm: 1.0, notch_radius_mm: 2.0, modulus_mpa: [1800, 2000] }],
  });
  const seg = r.pure_moment.segments[0];
  assert.equal(seg.circular_notch_check.t_over_r, 0.5);
  assert.equal(seg.circular_notch_check.schotborgh_used, true);
  assert.ok(seg.circular_notch_check.eb_overprediction_pct > 18 && seg.circular_notch_check.eb_overprediction_pct < 20);
  assert.ok(seg.circular_notch_check.off_axis_kx_n_per_mm[0] > 0);
  assert.ok(seg.circular_notch_check.off_axis_ky_n_per_mm[0] > 0);
  assert.ok(r.warnings.some((w) => /Euler-Bernoulli overpredicts/i.test(w)));
});

test("exact finite-rotation circular-arc kinematics at 90 deg and 180 deg", () => {
  const L = 6.0, t = 0.6, b = 10.0, E = 10.0;
  const r90 = flexure({
    width_mm: b,
    target_angle_deg: 90,
    segments: [{ length_mm: L, thickness_mm: t, modulus_mpa: [E, E] }],
  });
  const twoLOverPi = (2 * L) / Math.PI;
  close(r90.pure_moment.extent_soft_bound.tip_x_mm, twoLOverPi, 1e-4);
  close(r90.pure_moment.extent_soft_bound.tip_y_mm, twoLOverPi, 1e-4);
  // eps = t*(pi/2)/(2*L) = 0.6*pi/(4*6) = 0.0785398
  close(r90.pure_moment.segments[0].peak_strain[0], (t * Math.PI) / (4 * L), 1e-4);
  close(r90.pure_moment.segments[0].min_bend_radius_mm[0], L / (Math.PI / 2), 1e-4);
  assert.equal(r90.pure_moment.segments[0].regime, "moderate_nonlinear");

  const r180 = flexure({
    width_mm: b,
    target_angle_deg: 180,
    segments: [{ length_mm: L, thickness_mm: t, modulus_mpa: [E, E], reversible_strain_limit: 0.12 }],
  });
  assert.ok(Math.abs(r180.pure_moment.extent_soft_bound.tip_x_mm) < 1e-4);
  close(r180.pure_moment.extent_soft_bound.tip_y_mm, twoLOverPi, 1e-4);
  assert.equal(r180.pure_moment.segments[0].regime, "high_strain");
  assert.equal(r180.pure_moment.segments[0].reversible_limit_exceeded, true);
  assert.ok(r180.warnings.some((w) => /reversible_strain_limit/i.test(w)));
  assert.ok(r180.warnings.some((w) => /Ultimate break elongation/i.test(w)));
});

test("multi-zone series bridge splits rotation by compliance and flags modulus jumps & anchorage risks", () => {
  const r = flexure({
    width_mm: 12,
    target_angle_deg: 90,
    segments: [
      { label: "transition_root", length_mm: 2.0, thickness_mm: 1.2, modulus_mpa: [1100, 1200] },
      { label: "soft_core_95a", length_mm: 5.0, thickness_mm: 0.8, modulus_mpa: [9.1, 10.5], reversible_strain_limit: 0.15 },
      { label: "transition_tip", length_mm: 2.0, thickness_mm: 1.2, modulus_mpa: [1100, 1200] },
    ],
    anchorage: { kind: "dovetail", embedment_mm: 3.0, rigid_lip_mm: 1.6, pair: "ASA/TPU 95A" },
  });
  // Soft core takes >99% of the 90 deg rotation
  assert.ok(r.pure_moment.segments[1].rotation_share[0] > 0.99);
  assert.ok(r.pure_moment.segments[0].rotation_deg[1] < 0.5);
  // Check exact series stiffness
  const I1 = (12 * 1.2 ** 3) / 12, I2 = (12 * 0.8 ** 3) / 12;
  const kSoftExpected = 1 / (2 * (2 / (1100 * I1)) + 5 / (9.1 * I2));
  close(r.initial_rotational_stiffness_n_mm_per_rad[0], kSoftExpected, 1e-4);
  // Warnings: severe modulus jump (~117x), dovetail squeeze-out, joint-specific embedment and rigid lip checks
  assert.ok(r.warnings.some((w) => /Severe modulus jump/i.test(w)));
  assert.ok(r.warnings.some((w) => /squeeze-out/i.test(w)));
  assert.ok(r.warnings.some((w) => /embedment 3 mm.*pull-out/i.test(w)));
  assert.ok(r.warnings.some((w) => /lip 1\.6 mm.*fracture/i.test(w)));
});

test("nonlinear measured stress-strain and moment-angle curves integrate accurately without extrapolation", () => {
  // 1. Linear stress-strain recovery check: sigma = 10 * eps must match linear E=10 to < 1e-5
  const linPts = [
    { strain: 0, stress_mpa: 0 },
    { strain: 0.05, stress_mpa: 0.5 },
    { strain: 0.20, stress_mpa: 2.0 },
  ];
  const rMeasLin = flexure({
    width_mm: 10,
    target_angle_deg: 60,
    segments: [{
      label: "check_linear",
      length_mm: 4.0,
      thickness_mm: 0.8,
      measured_stress_strain: { source: "coupon", conditions: "23C 5mm/min", points: linPts },
    }],
  });
  const rExactLin = flexure({
    width_mm: 10,
    target_angle_deg: 60,
    segments: [{ label: "exact_linear", length_mm: 4.0, thickness_mm: 0.8, modulus_mpa: [10, 10] }],
  });
  close(rMeasLin.pure_moment.moment_n_mm[0], rExactLin.pure_moment.moment_n_mm[0], 1e-5);

  // 2. Concave-downward elastomer curve in series with measured moment-angle zone
  const softPts = [
    { strain: 0, stress_mpa: 0 },
    { strain: 0.02, stress_mpa: 0.30 }, // E_init = 15 MPa
    { strain: 0.08, stress_mpa: 0.72 }, // softening
    { strain: 0.20, stress_mpa: 1.20 },
  ];
  const rMixed = flexure({
    width_mm: 10,
    target_angle_deg: 90,
    segments: [
      {
        label: "tpu_coupon",
        length_mm: 4.0,
        thickness_mm: 0.8,
        measured_stress_strain: { source: "tensile_bar", conditions: "23C XY", points: softPts },
      },
      {
        label: "notch_measured",
        kind: "circular_notch",
        thickness_mm: 1.0,
        notch_radius_mm: 2.5,
        measured_moment_angle: {
          source: "torque_rig",
          conditions: "23C 1deg/s",
          points: [
            { angle_deg: 0, moment_n_mm: 0 },
            { angle_deg: 15, moment_n_mm: 0.6 },
            { angle_deg: 30, moment_n_mm: 1.0 },
            { angle_deg: 45, moment_n_mm: 1.3 },
          ],
        },
      },
    ],
  });
  assert.equal(rMixed.status, "screen");
  const sumAngle = rMixed.pure_moment.segments.reduce((s, x) => s + x.rotation_deg[0], 0);
  close(sumAngle, 90, 1e-3);
  // Softened moment must be strictly less than initial-tangent linear estimate
  assert.ok(rMixed.pure_moment.moment_n_mm[0] < rMixed.initial_rotational_stiffness_n_mm_per_deg[0] * 90);

  // 3. Refuses to extrapolate past measured curve
  const rOver = flexure({
    width_mm: 10,
    target_angle_deg: 220,
    segments: [{
      label: "tpu_coupon",
      length_mm: 4.0,
      thickness_mm: 0.8,
      measured_stress_strain: { source: "tensile_bar", conditions: "23C XY", points: softPts },
    }],
  });
  assert.equal(rOver.status, "outside_measured_curve");
  assert.ok(rOver.pure_moment.max_measured_angle_deg < 220);
});

test("varying end-load planar elastica matches exact elliptic-integral benchmarks and multi-segment equilibrium", () => {
  // Exact single-segment planar elastica benchmark: alpha = F*L^2/(EI) = 1.0 and 2.0
  const L = 20.0, t = 1.0, b = 12.0, E = 100.0; // I = 1.0 mm^4, EI = 100 N*mm^2
  const EI = (E * b * t ** 3) / 12;
  const f1 = (1.0 * EI) / (L * L);
  const f2 = (2.0 * EI) / (L * L);

  const r1 = flexure({
    width_mm: b,
    end_load_n: f1,
    segments: [{ length_mm: L, thickness_mm: t, modulus_mpa: [E, E] }],
  });
  const e1 = r1.varying_end_load.soft_bound;
  assert.equal(e1.status, "ok");
  close(e1.tip_x_mm / L, 0.943567, 1e-4);
  close(e1.tip_y_mm / L, 0.301721, 1e-4);
  close(e1.tip_angle_deg, 26.4335, 1e-4);
  assert.ok(e1.root_angle_residual_rad < 1e-6);

  const r2 = flexure({
    width_mm: b,
    end_load_n: f2,
    segments: [{ length_mm: L, thickness_mm: t, modulus_mpa: [E, E] }],
  });
  const e2 = r2.varying_end_load.soft_bound;
  assert.equal(e2.status, "ok");
  close(e2.tip_x_mm / L, 0.839358, 1e-4);
  close(e2.tip_y_mm / L, 0.493457, 1e-4);
  close(e2.tip_angle_deg, 44.7910, 1e-4);

  // Two-segment bridge with rigid lever arm: verify root moment equilibrium & bound ordering
  const rMulti = flexure({
    width_mm: 10,
    end_load_n: 0.08,
    lever_arm_mm: 15,
    segments: [
      { label: "root", length_mm: 4, thickness_mm: 1.0, modulus_mpa: [15, 20] },
      { label: "mid", length_mm: 6, thickness_mm: 0.8, modulus_mpa: [8, 10] },
    ],
  });
  const sb = rMulti.varying_end_load.soft_bound;
  const hb = rMulti.varying_end_load.stiff_bound;
  assert.equal(sb.status, "ok");
  assert.equal(hb.status, "ok");
  assert.ok(sb.tip_angle_deg > hb.tip_angle_deg);
  assert.ok(sb.tip_y_mm > hb.tip_y_mm);
  const expectedM = 0.08 * (sb.tip_x_mm + 15 * Math.cos((sb.tip_angle_deg * Math.PI) / 180));
  close(sb.root_moment_n_mm, expectedM, 1e-3);
});

test("opposing mixed-stiffness endpoints bound individual segment strain wider than all-low/all-high", () => {
  // Two identical-nominal segments with +-20% modulus spread [80, 120] MPa in series under 20 deg target.
  // All-low [80,80] and all-high [120,120] BOTH split 10 deg / 10 deg!
  // Only opposing endpoints [80,120] and [120,80] reveal the true per-segment range: 8 deg to 12 deg.
  const r = flexure({
    width_mm: 10,
    target_angle_deg: 20,
    segments: [
      { label: "zone_a", length_mm: 5, thickness_mm: 1, modulus_mpa: [80, 120] },
      { label: "zone_b", length_mm: 5, thickness_mm: 1, modulus_mpa: [80, 120] },
    ],
  });
  assert.equal(r.pure_moment.strain_bounds_basis, "opposing_mixed_stiffness_endpoints");
  const a = r.pure_moment.segments[0];
  close(a.rotation_deg[0], 8.0, 1e-4);
  close(a.rotation_deg[1], 12.0, 1e-4);
  close(a.rotation_share[0], 0.4, 1e-4);
  close(a.rotation_share[1], 0.6, 1e-4);
  // Small-strain flat bridge without notch/anchorage/jump omits irrelevant boilerplate references
  assert.equal(r.references, undefined);
});

test("a sharp stress-strain knee between quadrature nodes contributes its full bending moment",()=>{
  const pts=[{strain:0,stress_mpa:0},{strain:.099,stress_mpa:.099},{strain:.1,stress_mpa:1.1}];
  const segment={length_mm:10,thickness_mm:2,measured_stress_strain:{source:"synthetic",conditions:"symmetric",points:pts}};
  const input={width_mm:10,segments:[segment]};
  // M = 20 integral_0^1 sigma(.1u) u du, linear baseline plus a triangular ramp on [.99,1].
  const moment=20*(.1/3+.01*(.99/2+.01/3));
  const forward=flexure({...input,target_angle_deg:180/Math.PI});
  close(forward.pure_moment.moment_n_mm[0],moment,1e-5);
  const inverse=flexure({...input,moment_n_mm:moment});
  assert.equal(inverse.status,"screen");
  close(inverse.pure_moment.total_angle_deg[0],180/Math.PI,1e-5);
});

test("a plateau in measured torque has no unique inverse and two simultaneous controls cannot be ignored",()=>{
  const input={width_mm:10,target_angle_deg:30};
  assert.throws(()=>flexure({...input,segments:[{length_mm:8,thickness_mm:1,
    measured_moment_angle:{source:"synthetic",conditions:"slipping",points:[
      {angle_deg:0,moment_n_mm:0},{angle_deg:10,moment_n_mm:1},{angle_deg:40,moment_n_mm:1}]}}]}),/strict|unique/i);
  const segments=[{length_mm:8,thickness_mm:1,modulus_mpa:[100,100]}];
  assert.throws(()=>flexure({...input,segments,moment_n_mm:1000}),/angle.*moment|moment.*angle/i);
  assert.throws(()=>flexure({...input,segments,lever_arm_mm:20}),/end_load_n/i);
});

test("a fixed moment still gives a range of rotation shares, and the strain curve covers mixed stiffness",()=>{
  const segments=Array.from({length:2},()=>({length_mm:5,thickness_mm:1,modulus_mpa:[80,120]}));
  const r=flexure({width_mm:10,segments,moment_n_mm:1,sample_angles_deg:[20]});
  assert.deepEqual(r.pure_moment.segments[0].rotation_share,[.4,.6]);
  close(r.pure_moment.moment_angle_curve[0].max_peak_strain,12*Math.PI/180/10,1e-6);
});

test("an end load cannot return a successful overall screen after solver refusal or a strain overrun",()=>{
  const segment={length_mm:10,thickness_mm:1,modulus_mpa:[100,100],reversible_strain_limit:.001};
  const calc=(end_load_n,seg=segment)=>flexure({width_mm:12,segments:[seg],end_load_n});
  assert.equal(calc(100).status,"outside_model");
  assert.equal(calc(.1,{kind:"circular_notch",notch_radius_mm:4,thickness_mm:1,modulus_mpa:[100,100]}).status,"unknown");
  const r=calc(.1);
  assert.equal(r.status,"outside_model");
  assert.ok(r.varying_end_load.soft_bound.segments[0].reversible_limit_exceeded);
  assert.equal(calc(.1,{...segment,reversible_strain_limit:.01}).status,"screen");
  assert.equal(calc(1,{...segment,reversible_strain_limit:.2}).status,"outside_model");
});

test("rotation and translation fits have different published comparison ranges",()=>{
  const input={width_mm:12,target_angle_deg:1};
  const check=thickness_mm=>flexure({...input,segments:[{kind:"circular_notch",thickness_mm,notch_radius_mm:2,modulus_mpa:[1800,2000]}]});
  const r=check(1.5);
  const info=r.pure_moment.segments[0].circular_notch_check;
  assert.equal(info.schotborgh_used,false);
  assert.ok(info.off_axis_kx_n_per_mm[0]>0);
  assert.equal(info.k_dimless_schotborgh_fea,undefined);
  assert.equal(check(1.3).pure_moment.segments[0].circular_notch_check.schotborgh_used,true);
  assert.match(r.references.circular_notch,/precisioneng\.2004\.04\.003/);
});

test("a soft root and stiff tip can leave the linear range even when both matched cases pass",()=>{
  const check=(end_load_n,a=[100,1000],b=[100,1000])=>flexure({width_mm:10,end_load_n,segments:[
    {length_mm:20,thickness_mm:1,modulus_mpa:a},
    {length_mm:40,thickness_mm:1,modulus_mpa:b},
  ]});
  const mixed=check(.07,[100,100],[1000,1000]).varying_end_load.soft_bound;
  const r=check(.07), load=r.varying_end_load;
  assert.ok(load.soft_bound.peak_strain<.02&&load.stiff_bound.peak_strain<.02);
  assert.ok(mixed.peak_strain>.02);
  assert.equal(r.status,"outside_model");
  assert.equal(load.strain_screen[0].sampled_peak_strain,mixed.peak_strain);
  // F L t / (2 EI) is an upper bound even when all cases shorten.
  close(load.strain_screen[0].upper_bound,.07*60*6/(10*100),1e-9);
  const uncertain=check(.06);
  assert.equal(uncertain.status,"unknown");
  assert.equal(uncertain.varying_end_load.strain_screen[0].status,"unresolved");
  assert.equal(check(.02).status,"screen");
});

test("a seating angle does not validate arbitrary samples on the moment curve",()=>{
  const strip={length_mm:10,thickness_mm:1,modulus_mpa:[100,100],reversible_strain_limit:.01};
  const r=flexure({width_mm:10,segments:[strip],target_angle_deg:5,sample_angles_deg:[5,15,40]});
  assert.equal(r.status,"screen");
  const curve=r.pure_moment.moment_angle_curve;
  assert.deepEqual(curve.map(p=>p.status),["screen","outside_model","outside_model"]);
  assert.equal(curve[1].reversible_limit_exceeded,true);
  assert.equal(curve[1].outside_linear_screen,false);
  assert.equal(curve[2].outside_linear_screen,true);
  const m=flexure({width_mm:10,segments:[{length_mm:10,thickness_mm:1,
    measured_moment_angle:{source:"fixture",conditions:"bench",points:[{angle_deg:0,moment_n_mm:0},{angle_deg:30,moment_n_mm:1}]}}],
    target_angle_deg:10,sample_angles_deg:[20,31]});
  assert.equal(m.pure_moment.moment_angle_curve[1].status,"outside_measured_curve");
  assert.equal(m.pure_moment.moment_angle_curve[1].moment_n_mm,undefined);
});
