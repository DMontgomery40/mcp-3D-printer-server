import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CAD_DIR = fileURLToPath(new URL("../src/cad", import.meta.url));
const CAD_PYTHON = process.env.CAD_PYTHON || "python3";
const HAS_PY = (() => {
  try {
    execFileSync(CAD_PYTHON, ["-c", "import numpy"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function runPy(code) {
  const full = `import sys; sys.path.insert(0, ${JSON.stringify(CAD_DIR)})\n` + code;
  const out = execFileSync(CAD_PYTHON, ["-I", "-B", "-c", full], {
    env: process.env,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(out.trim().split("\n").at(-1));
}

test(
  "purpose.py resolves maker/colour-qualified stock to family estimates without guessing SKUs or leaking calibrations",
  { skip: !HAS_PY && "Python with numpy required" },
  () => {
    const out = runPy(`
import json
import purpose as P

cases = [
    "Inland PETG Translucent Clear",
    "Bambu TPU 90A",
    "Bambu Lab TPU for AMS Gray (53102)",
    "Polymaker PolyLite ASA Army Green",
    "3D-Fuel Pro PCTG Clear",
    "Overture TPU 95A Black",
    "Siraya Tech TPU 85A",
    "eSUN ePLA+ Cold White",
    "Fiberon PA6-CF20",
    "Prusament PETG Jet Black",
    "PLA Metal",
]
pos = {c: {"key": P._filament(c), "ident": P._identity(c), "basis": P._mass_basis(c, {})} for c in cases}

neg_cases = [
    "PLA-AERO",
    "ColorFabb LW-PLA Black",
    "Foaming TPU",
    "Support for PLA",
    "Bambu PVA",
    "3D-Fuel PCTG-CF10",
    "Prusament PC Blend Carbon Fiber",
    "Polymaker PolyLite ABS-CF",
    "ASA-GF",
    "Stratasys PC-ABS",
    "Polymaker PolyMax PC-PBT",
    "PLA/PHA",
    "Protopasta Stainless Steel PLA",
    "ColorFabb BronzeFill PLA",
    "Ceramic PETG",
    "ColorFabb nGen Clear",
    "Taulman Alloy 910",
    "Mystery Fil 3000",
    "PHA-B",
    "PE-CFnylon",
]
neg = {c: {"key": P._filament(c), "basis": P._mass_basis(c, {})} for c in neg_cases}

# Scoped material_densities: opaque alias becomes weighable without leaking to other colours or grades
meas = P._measurements({
    "material_densities": [
        {"name": "ColorFabb nGen Clear", "g_cm3": 1.20, "source": "manufacturer TDS"},
        {"name": "Inland PETG Translucent Clear", "g_cm3": 1.26, "source": "weighed coupon"},
    ]
})
scoped = {
    "ngen_clear": P._mass_basis("ColorFabb nGen Clear", meas),
    "ngen_black": P._mass_basis("ColorFabb nGen Black", meas),
    "inland_petg": P._mass_basis("Inland PETG Translucent Clear", meas),
    "generic_petg": P._mass_basis("PETG", meas),
    "bambu_petg_hf": P._mass_basis("Bambu PETG HF", meas),
}

# Material matching directionality
proj_keys = {P._stock_key("Inland PETG Translucent Clear", {}), P._stock_key("Bambu TPU 90A", {})}
matches = {
    "petg_matches": P._material_matches(P._stock_key("PETG", {}), proj_keys),
    "tpu_matches": P._material_matches(P._stock_key("TPU", {}), proj_keys),
    "bambu_tpu90a_matches": P._material_matches(P._stock_key("Bambu TPU 90A", {}), proj_keys),
    "bambu_petg_hf_rejected": P._material_matches(P._stock_key("Bambu PETG HF", {}), proj_keys),
    "pla_rejected": P._material_matches(P._stock_key("PLA", {}), proj_keys),
}

# Direct _stock check on two-material piece with library labels
class DummySolid:
    def __init__(self, vol):
        self.volume = vol
    def fuse(self, *others):
        return self
    def solids(self):
        return [self]

mats = {
    1: ("Inland PETG Translucent Clear", P._stock_key("Inland PETG Translucent Clear", {})),
    2: ("Bambu TPU 90A", P._stock_key("Bambu TPU 90A", {})),
}
piece = {"object": "Guard_shell", "volume": 1000.0, "com": [0.0, 0.0, 0.0]}
stock_single = P._stock(piece, [("Shell", DummySolid(1000.0), 1)], mats, {})

mats_bad = {1: ("ColorFabb nGen Clear", P._stock_key("ColorFabb nGen Clear", {}))}
stock_unknown = P._stock(piece, [("Shell", DummySolid(1000.0), 1)], mats_bad, {})

mats_measured = {1: ("ColorFabb nGen Clear", P._stock_key("ColorFabb nGen Clear", meas))}
stock_measured = P._stock(piece, [("Shell", DummySolid(1000.0), 1)], mats_measured, meas)

print(json.dumps({
    "pos": pos,
    "neg": neg,
    "scoped": scoped,
    "matches": matches,
    "stock_single_mass": stock_single.get("mass"),
    "stock_single_wrong": stock_single.get("wrong"),
    "stock_unknown_wrong": stock_unknown.get("wrong"),
    "stock_measured_mass": stock_measured.get("mass"),
}))
`);

    // 1. Positive maker/colour-qualified stock
    assert.equal(out.pos["Inland PETG Translucent Clear"].key, "petg");
    assert.equal(out.pos["Inland PETG Translucent Clear"].ident, "inland-petg-translucent-clear");
    assert.equal(out.pos["Inland PETG Translucent Clear"].basis.name, "Inland PETG Translucent Clear");
    assert.equal(out.pos["Inland PETG Translucent Clear"].basis.basis, "family_estimate");
    assert.equal(out.pos["Inland PETG Translucent Clear"].basis.resolved_family, "PETG");
    assert.equal(out.pos["Inland PETG Translucent Clear"].basis.sheet_sha256, undefined);

    assert.equal(out.pos["Bambu TPU 90A"].key, "bambu-tpu-90a");
    assert.equal(out.pos["Bambu TPU 90A"].basis.basis, "sheet_solid");
    assert.ok(out.pos["Bambu TPU 90A"].basis.sheet_sha256);

    assert.equal(out.pos["Bambu Lab TPU for AMS Gray (53102)"].key, "bambu-tpu-for-ams");
    assert.equal(out.pos["Bambu Lab TPU for AMS Gray (53102)"].basis.basis, "sheet_solid");

    assert.equal(out.pos["Polymaker PolyLite ASA Army Green"].key, "asa");
    assert.equal(out.pos["Polymaker PolyLite ASA Army Green"].basis.basis, "family_estimate");
    assert.equal(out.pos["3D-Fuel Pro PCTG Clear"].key, "pctg");
    assert.equal(out.pos["Overture TPU 95A Black"].key, "tpu-95a");
    assert.equal(out.pos["Siraya Tech TPU 85A"].key, "tpu-85a");
    assert.equal(out.pos["eSUN ePLA+ Cold White"].key, "pla");
    assert.equal(out.pos["Fiberon PA6-CF20"].key, "pa6-cf");
    assert.equal(out.pos["Prusament PETG Jet Black"].key, "petg");
    assert.equal(out.pos["PLA Metal"].basis.basis, "family_estimate");

    // 2. Negative cases: foams, supports, uncatalogued reinforcements, blends, heavy fillers, opaque aliases
    for (const [label, row] of Object.entries(out.neg)) {
      assert.equal(row.key, null, `Expected ${label} to stay unresolved, got ${row.key}`);
      assert.notEqual(row.basis.basis, "family_estimate", `${label} must not fall back to family_estimate`);
      assert.notEqual(row.basis.basis, "sheet_solid", `${label} must not claim sheet_solid`);
    }

    // 3. Scoped material_densities
    assert.equal(out.scoped.ngen_clear.basis, "declared_effective");
    assert.equal(out.scoped.ngen_clear.g_cm3, 1.2);
    assert.equal(out.scoped.ngen_black.basis, "unknown");
    assert.equal(out.scoped.inland_petg.basis, "declared_effective");
    assert.equal(out.scoped.inland_petg.g_cm3, 1.26);
    assert.equal(out.scoped.generic_petg.basis, "family_estimate");
    assert.equal(out.scoped.generic_petg.g_cm3, 1.27);
    assert.equal(out.scoped.bambu_petg_hf.basis, "sheet_solid");

    // 4. Material matching directionality
    assert.equal(out.matches.petg_matches, true);
    assert.equal(out.matches.tpu_matches, true);
    assert.equal(out.matches.bambu_tpu90a_matches, true);
    assert.equal(out.matches.bambu_petg_hf_rejected, false);
    assert.equal(out.matches.pla_rejected, false);

    // 5. _stock weighing behavior
    assert.equal(out.stock_single_wrong, null);
    assert.ok(Math.abs(out.stock_single_mass - 1.27) < 1e-6);
    assert.ok(Array.isArray(out.stock_unknown_wrong));
    assert.match(out.stock_unknown_wrong[1], /PURPOSE\["material_densities"\]/);
    assert.ok(Math.abs(out.stock_measured_mass - 1.20) < 1e-6);
  },
);
