import assert from "node:assert/strict";
import test from "node:test";
import { cadMaterials } from "../dist/cad/materials.js";

const runBeam = (beam) => cadMaterials({ beam });

test("beam returns separate small-strain tensile sensitivity scenario while preserving status=unknown for applicable grades", async () => {
  // 1. Bambu TPU 90A, xy, 50x12x1.6 mm, small dead load (0.005 N -> ~1% root strain)
  const tpu90 = await runBeam({
    grade: "Bambu TPU 90A",
    axis: "xy",
    span_mm: 50,
    width_mm: 12,
    thickness_mm: 1.6,
    force_n: 0.005,
  });
  assert.equal(tpu90.status, "unknown");
  assert.ok(tpu90.requirements, "existing sectionDemand preserved");
  assert.equal(tpu90.optional_test, "section");
  const sc = tpu90.tensile_small_strain_scenario;
  assert.ok(sc, "expected tensile_small_strain_scenario");
  assert.equal(sc.status, "sensitivity_scenario");
  assert.equal(sc.basis, "initial_tensile_modulus_elastica");
  assert.equal(sc.grade, "Bambu TPU 90A");
  assert.equal(sc.axis, "xy");
  assert.equal(sc.exposure, "indoor");
  assert.equal(sc.mode, "force_n");
  assert.deepEqual(sc.modulus_mpa, [4.6, 6.0]);
  assert.match(sc.url, /^https:\/\//);
  assert.match(sc.sheet_sha256, /^[0-9a-f]{64}$/);
  assert.ok(sc.travel_mm[0] > 0 && sc.travel_mm[1] > sc.travel_mm[0]);
  assert.ok(sc.max_root_strain > 0 && sc.max_root_strain <= 0.02);
  assert.ok(sc.tip_rotation_deg[0] > 0 && sc.tip_rotation_deg[1] > sc.tip_rotation_deg[0]);
  assert.match(sc.limits, /NOT a flexural measurement/i);

  // 2. Z-axis + travel_limit_mm mode on Bambu TPU 90A (different modulus 4.4 +/- 0.6 MPa)
  const tpu90Z = await runBeam({
    grade: "Bambu TPU 90A",
    axis: "z",
    span_mm: 50,
    width_mm: 12,
    thickness_mm: 1.6,
    travel_limit_mm: 5,
  });
  assert.equal(tpu90Z.status, "unknown");
  assert.ok(tpu90Z.tensile_small_strain_scenario);
  assert.equal(tpu90Z.tensile_small_strain_scenario.axis, "z");
  assert.equal(tpu90Z.tensile_small_strain_scenario.mode, "travel_limit_mm");
  assert.ok(Math.abs(tpu90Z.tensile_small_strain_scenario.modulus_mpa[0] - 3.8) < 1e-12);
  assert.ok(Math.abs(tpu90Z.tensile_small_strain_scenario.modulus_mpa[1] - 5.0) < 1e-12);
  assert.ok(tpu90Z.tensile_small_strain_scenario.force_n[0] > 0);
  assert.ok(tpu90Z.tensile_small_strain_scenario.max_root_strain <= 0.02);

  // 3. Other grades/chemistries: TPU for AMS (1190 MPa), solid printed 100%
  const tpuAms = await runBeam({
    grade: "Bambu TPU for AMS",
    axis: "xy",
    span_mm: 50,
    width_mm: 12,
    thickness_mm: 1.6,
    force_n: 0.5,
    printed: { infill_percent: 100 },
  });
  assert.equal(tpuAms.status, "unknown");
  assert.ok(tpuAms.tensile_small_strain_scenario);
  assert.equal(tpuAms.tensile_small_strain_scenario.grade, "Bambu TPU for AMS");
  assert.ok(tpuAms.tensile_small_strain_scenario.modulus_mpa[0] > 1100);

  // 4. Matching exact sheet_sha256 still produces scenario while preserving status=unknown
  const withHash = await runBeam({
    grade: "Bambu TPU 90A",
    axis: "xy",
    span_mm: 50,
    width_mm: 12,
    thickness_mm: 1.6,
    force_n: 0.005,
    sheet_sha256: sc.sheet_sha256,
  });
  assert.equal(withHash.status, "unknown");
  assert.equal(withHash.tensile_small_strain_scenario?.sheet_sha256, sc.sheet_sha256);

  // 5. Rigid exact flexural path is completely preserved (no tensile scenario attached)
  const rigid = await runBeam({
    grade: "Bambu PLA Basic",
    axis: "xy",
    span_mm: 50,
    width_mm: 12,
    thickness_mm: 1.6,
    force_n: 0.5,
  });
  assert.equal(rigid.status, "reference");
  assert.equal(rigid.tensile_small_strain_scenario, undefined);
});

test("beam omits tensile_small_strain_scenario on missing tensile data, family imputation, wrong axis/exposure/treatment, non-small strain, short/sparse/core/three-point sections, foam/support", async () => {
  const base = { grade: "Bambu TPU 90A", axis: "xy", span_mm: 50, width_mm: 12, thickness_mm: 1.6, force_n: 0.005 };

  const negatives = [
    // No tensile modulus (only strength + >800% break elongation): no Shore/elongation conversion
    { ...base, grade: "Bambu TPU 75A(2.85mm)" },
    // Generic / third-party without exact grade tensile modulus: no family imputation
    { ...base, grade: "Generic TPU" },
    { ...base, grade: "Inland TPU 90A Black" },
    // Wrong axis (edge not reported on TPU 90A)
    { ...base, axis: "edge" },
    // Wrong exposure
    { ...base, exposure: "wet" },
    // Wrong treatment
    { ...base, treatment: "annealed" },
    // Wrong sheet hash
    { ...base, sheet_sha256: "0".repeat(64) },
    // Unconstrained non-small strain (>2% root strain at 0.05 N on 1.6 mm TPU 90A)
    { ...base, force_n: 0.05 },
    // Short/non-slender geometry (L/t = 5 < 16)
    { ...base, span_mm: 10, thickness_mm: 2 },
    // Sparse printed section (unsupported for solid elastica scenario)
    { ...base, printed: { infill_percent: 25 } },
    // Three-point fixture (not cantilever)
    { ...base, fixture: "three_point" },
    // Layered core
    { ...base, core: { grade: "Bambu PLA Basic", axis: "xy", thickness_mm: 0.6 } },
    // Support and foam roles
    { ...base, grade: "Bambu Support for PLA" },
    { ...base, grade: "Bambu PLA Aero" },
  ];

  for (const q of negatives) {
    const out = await runBeam(q);
    assert.equal(out.status, "unknown", `expected unknown for ${JSON.stringify(q)}`);
    assert.equal(
      out.tensile_small_strain_scenario,
      undefined,
      `expected no tensile_small_strain_scenario for ${JSON.stringify(q)}`,
    );
  }
});
