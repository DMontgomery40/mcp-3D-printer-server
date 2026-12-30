import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { stockFlexure, stockFlexureInput } from "../dist/cad/flexure-stock.js";

const catalog = () => JSON.parse(readFileSync(new URL("../src/cad/materials.json", import.meta.url), "utf8"));
const all = catalog();

function assertAllNumbersFinite(obj, path = "root") {
  if (typeof obj === "number") {
    assert.ok(Number.isFinite(obj), `Non-finite number at ${path}: ${obj}`);
  } else if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertAllNumbersFinite(v, `${path}[${i}]`));
  } else if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) assertAllNumbersFinite(v, `${path}.${k}`);
  }
}

test("stockFlexureInput schema and mutual-exclusivity / explicit-axis guards", () => {
  assert.equal(stockFlexureInput.additionalProperties, false);
  assert.deepEqual(stockFlexureInput.required, ["width_mm", "segments"]);

  // Reject grade without axis (never guess orientation)
  assert.throws(
    () => stockFlexure({ width_mm: 10, target_angle_deg: 10, segments: [{ length_mm: 10, thickness_mm: 1, grade: "Bambu ASA" }] }, all),
    /axis/i
  );
  // Reject grade + modulus_mpa together
  assert.throws(
    () => stockFlexure({ width_mm: 10, target_angle_deg: 10, segments: [{ length_mm: 10, thickness_mm: 1, grade: "Bambu ASA", axis: "xy", modulus_mpa: [1800, 2000] }] }, all),
    /mutually exclusive/i
  );
  // Reject axis without grade
  assert.throws(
    () => stockFlexure({ width_mm: 10, target_angle_deg: 10, segments: [{ length_mm: 10, thickness_mm: 1, axis: "xy", modulus_mpa: [1800, 2000] }] }, all),
    /require grade/i
  );
});

test("mixed rigid ASA + flexible TPU 90A bridge returns clearly-labelled linearised_tension_scenario", () => {
  const r = stockFlexure({
    width_mm: 10,
    segments: [
      { length_mm: 25, thickness_mm: 1, grade: "Bambu ASA", axis: "xy" },
      { length_mm: 5, thickness_mm: 1, grade: "Bambu TPU 90A", axis: "xy" },
    ],
    target_angle_deg: 10,
  }, all);

  assert.equal(r.status, "linearised_tension_scenario");
  assertAllNumbersFinite(r);
  assert.equal(r.segment_evidence[0].basis, "grade");
  assert.equal(r.segment_evidence[0].property, "flexural_modulus_mpa");
  assert.deepEqual(r.segment_evidence[0].bounds_mpa, [1790, 2050]);
  assert.equal(r.segment_evidence[1].basis, "tensile_linearised_scenario");
  assert.equal(r.segment_evidence[1].property, "tensile_modulus_mpa");
  assert.deepEqual(r.segment_evidence[1].bounds_mpa, [4.6, 6.0]);
  assert.equal(r.segment_evidence[1].is_tensile_proxy, true);
  assert.match(r.segment_evidence[1].caution ?? "", /Shore/i);
  assert.equal(r.pure_moment.strain_bounds_basis, "opposing_mixed_stiffness_endpoints");
  // TPU zone absorbs almost all of the 10 deg bend
  assert.ok(r.pure_moment.segments[1].rotation_share[0] > 0.97);
  assert.ok(r.warnings.some((w) => /linearised bending scenario/i.test(w)));
  assert.ok(r.warnings.some((w) => /Severe modulus jump/i.test(w)));
  assert.match(r.limits, /No stack\/laminate bond certificate.*no fatigue-life certificate/i);
});

test("rigid-only flexural stock and arbitrary engineering stock with family proxy", () => {
  const rigid = stockFlexure({
    width_mm: 10,
    target_angle_deg: 5,
    segments: [
      { length_mm: 20, thickness_mm: 1.2, grade: "Bambu ASA", axis: "xy" },
      { length_mm: 20, thickness_mm: 1.2, grade: "Bambu ABS", axis: "z" },
    ],
  }, all);
  assert.equal(rigid.status, "screen");
  assertAllNumbersFinite(rigid);
  assert.equal(rigid.segment_evidence[0].is_tensile_proxy, false);
  assert.equal(rigid.segment_evidence[1].is_tensile_proxy, false);

  // Arbitrary unlisted engineering stock resolved via family proxy
  const proxy = stockFlexure({
    width_mm: 10,
    target_angle_deg: 5,
    segments: [
      { length_mm: 20, thickness_mm: 1.0, grade: "Other brand", family: "PCTG", axis: "xy" },
      { length_mm: 20, thickness_mm: 1.0, grade: "Unlisted spool", family: "ASA", axis: "xy" },
    ],
  }, all);
  assert.equal(proxy.status, "screen");
  assertAllNumbersFinite(proxy);
  assert.equal(proxy.segment_evidence[0].basis, "family");
  assert.equal(proxy.segment_evidence[1].basis, "family");
  assert.ok(proxy.warnings.some((w) => /family-proxy/i.test(w)));
});

test("published strip tension trace works on XY and refuses Z axis substitution", () => {
  const xy = stockFlexure({
    width_mm: 10,
    target_angle_deg: 30,
    segments: [
      { length_mm: 15, thickness_mm: 1.2, grade: "Bambu ASA", axis: "xy" },
      { length_mm: 6, thickness_mm: 0.8, grade: "NinjaFlex 85A", axis: "xy" },
    ],
  }, all);
  assert.equal(xy.status, "linearised_tension_scenario");
  assertAllNumbersFinite(xy);
  assert.equal(xy.segment_evidence[1].basis, "published_strip_tension_trace");
  assert.equal(xy.pure_moment.segments[1].constitutive, "measured_stress_strain");

  // Same grade on Z axis must NOT guess XY trace
  const z = stockFlexure({
    width_mm: 10,
    target_angle_deg: 30,
    segments: [{ length_mm: 6, thickness_mm: 0.8, grade: "NinjaFlex 85A", axis: "z" }],
  }, all);
  assert.equal(z.status, "unknown");
  assert.equal(z.segment_evidence[0].resolved, false);
  assert.ok(z.conditional_kinematics);
  assertAllNumbersFinite(z);
});

test("unsupported roles (support, foam), missing axis, unknown polymer, and Shore-only TPU return unknown + conditional kinematics", () => {
  const cases = [
    { grade: "Bambu Support For PLA", axis: "xy" },
    { grade: "Bambu ASA-Aero", axis: "xy" },
    { grade: "Bambu TPU 75A(2.85mm)", axis: "xy" },
    { grade: "Generic TPU", axis: "xy" },
    { grade: "Bambu TPU 90A", axis: "edge" },
    { grade: "Mystery Polymer", axis: "xy" },
    { grade: "Bambu ASA", family: "PLA", axis: "xy" },
  ];
  for (const c of cases) {
    const r = stockFlexure({
      width_mm: 10,
      target_angle_deg: 20,
      segments: [
        { length_mm: 20, thickness_mm: 1, grade: "Bambu ASA", axis: "xy" },
        { length_mm: 5, thickness_mm: 1, ...c },
      ],
    }, all);
    assert.equal(r.status, "unknown", `Expected unknown for ${JSON.stringify(c)}`);
    assert.equal(r.segment_evidence[1].resolved, false);
    assert.equal(r.conditional_kinematics.basis, "geometry_only_conditional");
    assert.equal(r.conditional_kinematics.total_flat_span_mm, 25);
    assert.equal(r.pure_moment, undefined);
    assertAllNumbersFinite(r);
  }
});

test("preserves laboratory branches alongside stock zones", () => {
  const r = stockFlexure({
    width_mm: 10,
    target_angle_deg: 20,
    segments: [
      { label: "rigid_stock", length_mm: 20, thickness_mm: 1.2, grade: "Bambu ASA", axis: "xy" },
      {
        label: "lab_elastomer",
        length_mm: 5,
        thickness_mm: 0.8,
        measured_stress_strain: {
          source: "lab_coupon",
          conditions: "23C 5mm/min",
          points: [
            { strain: 0, stress_mpa: 0 },
            { strain: 0.05, stress_mpa: 0.45 },
            { strain: 0.15, stress_mpa: 1.1 },
          ],
        },
      },
    ],
  }, all);
  assert.equal(r.status, "screen");
  assertAllNumbersFinite(r);
  assert.equal(r.segment_evidence[0].basis, "grade");
  assert.equal(r.segment_evidence[1].basis, "caller_stress_strain");
});
