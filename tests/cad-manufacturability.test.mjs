import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cadDir = fileURLToPath(new URL("../src/cad/", import.meta.url));
const python =
  process.env.CAD_PYTHON ??
  (process.env.CAD_E2E_DATA_DIR
    ? path.join(process.env.CAD_E2E_DATA_DIR, "runtime", "bin", "python")
    : undefined);

const runtime = {
  skip:
    !python ||
    spawnSync(python, ["-I", "-c", "import build123d, manifold3d, trimesh"], { timeout: 60000 }).status !== 0
      ? "set CAD_PYTHON (or CAD_E2E_DATA_DIR) to a Python with the pinned CAD runtime"
      : false,
  timeout: 120000,
};

function runPython(code) {
  const r = spawnSync(python, ["-I", "-B", "-c", code], {
    env: { ...process.env, PYTHONPATH: cadDir },
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0, `Python failed:\n${r.stderr}\n${r.stdout}`);
  return JSON.parse(r.stdout.trim());
}

test("detects broad open-mouth dovetail roof in PETG while passing narrow slots and 45/68/70-deg progressive slopes, and catches 75 deg", runtime, () => {
  const res = runPython(`
import json, math, sys, tempfile, os
sys.path.insert(0, ${JSON.stringify(cadDir)})
from build123d import Box, Pos, Plane, Polygon, BuildPart, BuildSketch, extrude, export_stl, Align
import geometry, manufacturability

def eval_shape(shape, material="PETG"):
    with tempfile.TemporaryDirectory() as d:
        stl = os.path.join(d, "part.stl")
        export_stl(shape, stl)
        m = geometry.mesh(stl)
        return manufacturability.check_manufacturability(geometry.manifold(m), m, material=material)

def slope_shape(deg):
    h = 20.0
    dx = h * math.tan(math.radians(deg))
    pts = [(0, 0), (15, 0), (15 + dx, h), (15 + dx, h + 4), (0, h + 4)]
    with BuildPart() as bp:
        with BuildSketch(Plane.XZ):
            Polygon(*pts)
        extrude(amount=180)
    return bp.part

block = Pos(0, 25, 4) * Box(50, 60, 8)
part_bad = block - (Pos(0, 20, 2.5) * Box(30, 50, 5.02))
part_ok = block - (Pos(0, 20, 2.5) * Box(6, 50, 5.02))

print(json.dumps({
    "bad": eval_shape(part_bad),
    "ok": eval_shape(part_ok),
    "s45": eval_shape(slope_shape(45)),
    "s68": eval_shape(slope_shape(68)),
    "s70": eval_shape(slope_shape(70)),
    "s75": eval_shape(slope_shape(75)),
}))
`);

  assert.equal(res.bad.checked, true);
  assert.equal(res.bad.complete, true);
  assert.equal(res.bad.regions.length, 1);
  assert.equal(res.bad.regions[0].kind, "open_mouth_roof");
  assert.ok(Math.abs(res.bad.regions[0].z_mm - 5.0) <= 0.2);
  assert.ok(res.bad.regions[0].max_span_mm >= 28 && res.bad.regions[0].max_span_mm <= 31);
  assert.equal(res.bad.issues.length, 1);
  assert.match(res.bad.issues[0], /open-mouth unsupported roof/i);

  assert.equal(res.ok.checked, true);
  assert.equal(res.ok.issues.length, 0, "narrow 6 mm slot must not trigger a printability issue");

  for (const key of ["s45", "s68", "s70"]) {
    assert.equal(res[key].checked, true);
    assert.equal(res[key].issues.length, 0, `${key} progressive slope must not false-positive`);
    assert.equal(res[key].regions.length, 0, `${key} progressive slope must not emit bridge/roof regions`);
  }
  // A 0.2 mm layer steps out 0.75 mm at 75 degrees, so the whole outer bead of every layer lies on air. The sliced-toolpath check flags the same shape.
  assert.equal(res.s75.issues.length, 1);
});

test("Astra #10: measures cantilever projection depth normal to wall, catches 0.1 mm thin roofs, and prioritizes large roofs over lower steps", runtime, () => {
  const res = runPython(`
import json, sys, tempfile, os
sys.path.insert(0, ${JSON.stringify(cadDir)})
from build123d import Box, Pos, Align, export_stl
import geometry, manufacturability

def eval_shape(shape, material="PETG"):
    with tempfile.TemporaryDirectory() as d:
        stl = os.path.join(d, "part.stl")
        export_stl(shape, stl)
        m = geometry.mesh(stl)
        return manufacturability.check_manufacturability(geometry.manifold(m), m, material=material)

def ledge(proj):
    base = Pos(0, 0, 0) * Box(10, 120, 20, align=(Align.MIN, Align.MIN, Align.MIN))
    lip = Pos(10, 0, 14) * Box(proj, 120, 6, align=(Align.MIN, Align.MIN, Align.MIN))
    return base + lip

w1 = Pos(0, 0, 0) * Box(5, 30, 15, align=(Align.MIN, Align.MIN, Align.MIN))
w2 = Pos(55, 0, 0) * Box(5, 30, 15, align=(Align.MIN, Align.MIN, Align.MIN))
thin_roof = w1 + w2 + (Pos(0, 0, 15) * Box(60, 30, 0.1, align=(Align.MIN, Align.MIN, Align.MIN)))

parts = [
    Pos(0, 0, 0) * Box(5, 30, 40, align=(Align.MIN, Align.MIN, Align.MIN)),
    Pos(55, 0, 0) * Box(5, 30, 40, align=(Align.MIN, Align.MIN, Align.MIN)),
    Pos(0, 0, 40) * Box(60, 30, 3, align=(Align.MIN, Align.MIN, Align.MIN)),
]
for k in range(25):
    parts.append(Pos(-2.5, 0, 1.0 + k * 1.2) * Box(2.5, 20, 0.6, align=(Align.MIN, Align.MIN, Align.MIN)))
stepped = parts[0]
for p in parts[1:]:
    stepped = stepped + p

print(json.dumps({
    "l4": eval_shape(ledge(4.0)),
    "l7": eval_shape(ledge(7.0)),
    "l12": eval_shape(ledge(12.0)),
    "thin": eval_shape(thin_roof),
    "stepped": eval_shape(stepped),
}))
`);

  // 4, 7 and 12 mm ledges (120 mm long) measure their projection. Bambu Studio itself warns of a "floating cantilever" at 7 mm and not at 4 mm.
  assert.equal(res.l4.issues.length, 0);
  assert.ok(res.l4.regions[0].max_span_mm <= 4.5, `expected ~4 mm projection, got ${res.l4.regions[0].max_span_mm}`);
  assert.equal(res.l7.issues.length, 1);
  assert.ok(res.l7.regions[0].max_span_mm <= 7.5, `expected ~7 mm projection, got ${res.l7.regions[0].max_span_mm}`);

  // 12 mm ledge (120 mm long) must flag ~12 mm cantilever (NOT 120 mm!).
  assert.equal(res.l12.issues.length, 1);
  assert.equal(res.l12.regions[0].kind, "cantilever");
  assert.ok(res.l12.regions[0].max_span_mm >= 11.5 && res.l12.regions[0].max_span_mm <= 12.5, `expected ~12 mm projection, got ${res.l12.regions[0].max_span_mm}`);

  // 0.1 mm thin 50 mm roof must be caught!
  assert.equal(res.thin.issues.length, 1);
  assert.ok(res.thin.regions[0].max_span_mm >= 48);

  // 25 lower steps + 50 mm roof: must prioritize and catch the 50 mm roof AND explicitly report complete: false!
  assert.equal(res.stepped.complete, false);
  assert.ok(res.stepped.incomplete_reason);
  assert.equal(res.stepped.issues.length, 1);
  assert.match(res.stepped.issues[0], /Z=40\.0 mm/);
});

test("Astra Round-2 #6: two independent 50 mm roofs separated by 0.05-0.14 mm are BOTH detected (never averaged out)", runtime, () => {
  const res = runPython(`
import json, sys, tempfile, os
sys.path.insert(0, ${JSON.stringify(cadDir)})
from build123d import Box, Pos, Align, Compound, export_stl
import geometry, manufacturability

def two_roofs(dz):
    def arch(x0, z_roof):
        w1 = Pos(x0, 0, 0) * Box(5, 30, z_roof, align=(Align.MIN, Align.MIN, Align.MIN))
        w2 = Pos(x0 + 55, 0, 0) * Box(5, 30, z_roof, align=(Align.MIN, Align.MIN, Align.MIN))
        r = Pos(x0, 0, z_roof) * Box(60, 30, 3.0, align=(Align.MIN, Align.MIN, Align.MIN))
        return w1 + w2 + r
    shape = Compound(children=[arch(0, 15.0), arch(80, 15.0 + dz)])
    with tempfile.TemporaryDirectory() as d:
        stl = os.path.join(d, "two.stl")
        export_stl(shape, stl)
        m = geometry.mesh(stl)
        return manufacturability.check_manufacturability(geometry.manifold(m), m, material="PETG")

out = {str(dz): len(two_roofs(dz)["issues"]) for dz in (0.0, 0.05, 0.09, 0.10, 0.14, 0.18)}
print(json.dumps(out))
`);
  for (const [dz, count] of Object.entries(res)) {
    assert.equal(count, 2, `expected 2 detected roofs at dz=${dz} mm, got ${count}`);
  }
});

test("real Forester Phone Holder v2 STL catches ONLY the Z=5.0 mm open-mouth dovetail roof (no hub Z=24.5 degeneracy false positive)", runtime, t => {
  const realStl = "/Users/davidmontgomery/Library/Application Support/Scan to Make/capture/objects/c38c3083-57eb-4fb3-8537-e9bf1c75bd00/versions/f07a0ac1-8b7d-859d-a51b-ee03e2225153/model.stl";
  if (!fs.existsSync(realStl)) {
    t.skip("local Forester Phone Holder v2 STL not present");
    return;
  }
  const res = runPython(`
import json, sys
sys.path.insert(0, ${JSON.stringify(cadDir)})
import geometry, manufacturability
m = geometry.mesh(${JSON.stringify(realStl)})
print(json.dumps(manufacturability.check_manufacturability(geometry.manifold(m), m, material="PETG")))
`);
  assert.equal(res.checked, true);
  assert.equal(res.complete, true);
  assert.equal(res.regions.length, 1, `expected exactly 1 region (Z=5.0), got ${JSON.stringify(res.regions)}`);
  assert.equal(res.regions[0].kind, "open_mouth_roof");
  assert.equal(res.regions[0].z_mm, 5.0);
  assert.ok(res.regions[0].max_span_mm >= 29 && res.regions[0].max_span_mm <= 32);
  assert.ok(res.regions[0].max_free_edge_mm >= 29 && res.regions[0].max_free_edge_mm <= 32);
  assert.equal(res.issues.length, 1);
});

test("a post under one percent of a roof or a nearby body centre cannot clear the whole unsupported region", runtime,()=>{
  const res=runPython(`
import json,sys
sys.path.insert(0,${JSON.stringify(cadDir)})
import geometry, manufacturability, trimesh
from build123d import Box, Compound, Pos
def check(w,foreign=False):
 parts=[(w,w,10),(40,40,2)]
 heights=[5,11.4]
 bodies=Compound(children=[Pos(0,0,h)*Box(*p) for p,h in zip(parts,heights)])
 assembly=geometry.bodies(bodies,{})
 mesh=trimesh.util.concatenate([trimesh.creation.box(p).apply_translation([0,0,h]) for p,h in zip(parts,heights)])
 if foreign:
  assembly["above_bed"]=[{"at":[0,0,10.4],"starts_mm_above_bed":10.4,"solid":"elsewhere","bounds_xy_mm":[-5,-5,5,5]}]
 return manufacturability.check_manufacturability(geometry.manifold(mesh),mesh,material="PETG",assembly=assembly)
print(json.dumps([check(2),check(40),check(2,True)]))
`);
  assert.ok(res[0].issues.length);
  assert.match(res[0].issues[0],/partial|projection|projected/i);
  assert.equal(res[1].issues.length,0);
  assert.ok(res[2].issues.length);
  assert.equal(res[0].scope.min_area_mm2,25);
  assert.match(res[0].scope.basis,/heuristic/);
});
