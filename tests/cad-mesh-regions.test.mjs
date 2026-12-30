import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CAD_DIR = path.join(REPO_ROOT, "src", "cad");

const py =
  process.env.CAD_PYTHON ??
  (process.env.CAD_E2E_DATA_DIR && path.join(process.env.CAD_E2E_DATA_DIR, "runtime", "bin", "python")) ??
  process.env.CAD_TEST_PYTHON;

const available =
  Boolean(py) &&
  spawnSync(py, ["-I", "-c", "import build123d, trimesh, manifold3d, numpy"], { timeout: 60000 }).status === 0;

function runPy(script) {
  const res = spawnSync(py, ["-B", "-I", "-"], {
    input: `import sys, json\nsys.path.insert(0, ${JSON.stringify(CAD_DIR)})\n${script}`,
    encoding: "utf8",
    timeout: 120000,
  });
  if (res.status !== 0) {
    throw new Error(`Python exited ${res.status}:\nSTDERR:\n${res.stderr}\nSTDOUT:\n${res.stdout}`);
  }
  return JSON.parse(res.stdout.trim().split("\n").at(-1));
}

test(
  "mesh_regions separates material bodies from enclosed internal cavities across hollow, multi-body, captive-in-void, non-convex, and magnetic_catch shapes",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import tempfile, importlib.util
from pathlib import Path
import build123d as cad
import geometry as G

def check_shape(shape, tmp, name):
    stl = Path(tmp) / f"{name}.stl"
    cad.export_stl(shape, str(stl))
    m = G.mesh(str(stl))
    reg = G.mesh_regions(m)
    reg["step_solids"] = len(list(shape.solids()))
    return reg

with tempfile.TemporaryDirectory() as tmp:
    # 1. Plain single solid (0 cavities)
    plain = check_shape(cad.Box(16, 16, 16), tmp, "plain")

    # 2. Unrelated hollow box (1 solid, 1 enclosed void -> 2 surface shells)
    hollow = check_shape(cad.Box(20, 20, 20) - cad.Box(8, 8, 8), tmp, "hollow")

    # 3. Unrelated multi-body with enclosed voids (2 solids, 3 voids -> 5 surface shells)
    multi = check_shape(cad.Compound(children=[
        cad.Pos(-18, 0, 10) * (cad.Box(20, 20, 20) - cad.Pos(-4, 0, 0) * cad.Box(4, 4, 4) - cad.Pos(4, 0, 0) * cad.Box(4, 4, 4)),
        cad.Pos(18, 0, 10) * (cad.Box(20, 20, 20) - cad.Box(6, 6, 6)),
    ]), tmp, "multi")

    # 4. Detached rattle ball floating inside a hollow shell (2 material bodies, 1 cavity -> 3 surface shells)
    captive = check_shape(cad.Compound(children=[
        cad.Box(24, 24, 24) - cad.Box(14, 14, 14),
        cad.Box(5, 5, 5),
    ]), tmp, "captive")

    # 5. Non-convex C-shaped hollow solid (tests exact solid-angle winding on non-convex containment)
    outer_c = cad.Box(24, 24, 20) - cad.Pos(8, 0, 0) * cad.Box(14, 10, 22)
    void_c = cad.Pos(-6, 0, 0) * cad.Box(4, 12, 8)
    nonconvex = check_shape(outer_c - void_c, tmp, "nonconvex")

    # 6. Actual shipped magnetic_catch example (2 solids, 4 enclosed magnet cavities -> 6 surface shells)
    from project3mf import export as export_3mf, project_factory
    spec = importlib.util.spec_from_file_location("mc", Path(${JSON.stringify(CAD_DIR)}) / "examples" / "magnetic_catch.py")
    mc = importlib.util.module_from_spec(spec)
    mc.project_3mf = project_factory({})
    spec.loader.exec_module(mc)
    mc_base = Path(tmp) / "magnetic_catch"
    export_3mf(mc.build(), mc_base, "solid")
    mc_m = G.mesh(str(mc_base) + ".stl")
    mc_step = cad.import_step(str(mc_base) + ".step")
    mc_res = G.mesh_regions(mc_m)
    mc_res["step_solids"] = len(list(mc_step.solids()))

print(json.dumps({
    "plain": plain,
    "hollow": hollow,
    "multi": multi,
    "captive": captive,
    "nonconvex": nonconvex,
    "magnetic_catch": mc_res,
}))
`);

    assert.equal(out.plain.mesh_components, 1);
    assert.equal(out.plain.mesh_solids, 1);
    assert.equal(out.plain.internal_cavities, 0);
    assert.equal(out.plain.invalid_shells, 0);

    assert.equal(out.hollow.mesh_components, 2);
    assert.equal(out.hollow.mesh_solids, 1);
    assert.equal(out.hollow.internal_cavities, 1);
    assert.equal(out.hollow.step_solids, 1);

    assert.equal(out.multi.mesh_components, 5);
    assert.equal(out.multi.mesh_solids, 2);
    assert.equal(out.multi.internal_cavities, 3);
    assert.equal(out.multi.step_solids, 2);

    assert.equal(out.captive.mesh_components, 3);
    assert.equal(out.captive.mesh_solids, 2);
    assert.equal(out.captive.internal_cavities, 1);
    assert.equal(out.captive.step_solids, 2);

    assert.equal(out.nonconvex.mesh_components, 2);
    assert.equal(out.nonconvex.mesh_solids, 1);
    assert.equal(out.nonconvex.internal_cavities, 1);
    assert.equal(out.nonconvex.step_solids, 1);

    assert.equal(out.magnetic_catch.step_solids, 2);
    assert.equal(out.magnetic_catch.mesh_solids, 2);
    assert.equal(out.magnetic_catch.internal_cavities, 4);
    assert.equal(out.magnetic_catch.mesh_components, 6);
    assert.equal(out.magnetic_catch.invalid_shells, 0);
  }
);

test(
  "mesh_regions rejects erroneously nested positive solids, crossing/intersecting shells, free-space inverted shells, nested cavities, open meshes, and inconsistent winding; fast-paths many disjoint solids",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import numpy as np, trimesh
import geometry as G

outer = trimesh.creation.box(extents=[20, 20, 20])
inner_pos = trimesh.creation.box(extents=[6, 6, 6])
inner_neg = trimesh.creation.box(extents=[6, 6, 6])
inner_neg.invert()
tiny_neg = trimesh.creation.box(extents=[2, 2, 2])
tiny_neg.invert()

# 1. Erroneously nested positive solid inside solid material (no cavity around it!)
nested_pos = trimesh.util.concatenate([outer, inner_pos])
res_nested_pos = G.mesh_regions(nested_pos)

# 2. Crossing/intersecting positive shells (overlapping by 4 mm, centroids outside each other!)
box_a = trimesh.creation.box(extents=[10, 10, 10])
box_b = trimesh.creation.box(extents=[10, 10, 10])
box_b.apply_translation([6.0, 0.0, 0.0])  # overlaps X in [1, 5], centroids at 0 and 6 (outside each other!)
res_crossing = G.mesh_regions(trimesh.util.concatenate([box_a, box_b]))

# 3. Inverted negative-volume shell floating in free space
res_free_neg = G.mesh_regions(inner_neg)

# 4. Cavity nested directly inside another cavity (no intervening positive material shell)
double_cav = trimesh.util.concatenate([outer, inner_neg, tiny_neg])
res_double_cav = G.mesh_regions(double_cav)

# 5. Open (non-watertight) mesh with 1 missing face -> invalid_shells is None (unknown/unclassified)
open_m = trimesh.Trimesh(outer.vertices.copy(), outer.faces[:-1].copy(), process=False)
res_open = G.mesh_regions(open_m)

# 6. Inconsistent winding (1 flipped triangle) -> invalid_shells is None (unknown/unclassified)
flipped_faces = outer.faces.copy()
flipped_faces[0] = flipped_faces[0][::-1]
bad_wind = trimesh.Trimesh(outer.vertices.copy(), flipped_faces, process=False)
res_bad_wind = G.mesh_regions(bad_wind)

# 7. Many disjoint tiny solids on a plate (40 boxes) -> vectorized AABB cull fast-paths cleanly
plate_boxes = []
for i in range(40):
    b = trimesh.creation.box(extents=[4, 4, 4])
    b.apply_translation([(i % 8) * 10.0, (i // 8) * 10.0, 2.0])
    plate_boxes.append(b)
plate_mesh = trimesh.util.concatenate(plate_boxes)
# Disjoint boxes must need zero winding work even under a busy CI runner.
res_plate40 = G.mesh_regions(plate_mesh, max_winding_face_evals=0)

print(json.dumps({
    "nested_pos": res_nested_pos,
    "crossing": res_crossing,
    "free_neg": res_free_neg,
    "double_cav": res_double_cav,
    "open": res_open,
    "bad_wind": res_bad_wind,
    "plate40": res_plate40,
}))
`);

    assert.equal(out.nested_pos.mesh_components, 2);
    assert.equal(out.nested_pos.mesh_solids, null);
    assert.equal(out.nested_pos.internal_cavities, null);
    assert.equal(out.nested_pos.invalid_shells, 1);

    assert.equal(out.crossing.mesh_components, 2);
    assert.equal(out.crossing.mesh_solids, null);
    assert.equal(out.crossing.internal_cavities, null);
    assert.ok(out.crossing.invalid_shells >= 1);

    assert.equal(out.free_neg.mesh_components, 1);
    assert.equal(out.free_neg.mesh_solids, null);
    assert.equal(out.free_neg.invalid_shells, 1);

    assert.equal(out.double_cav.mesh_components, 3);
    assert.equal(out.double_cav.mesh_solids, null);
    assert.equal(out.double_cav.invalid_shells, 1);

    assert.equal(out.open.mesh_solids, null);
    assert.equal(out.open.internal_cavities, null);
    assert.equal(out.open.invalid_shells, null);
    assert.equal(out.open.mesh_regions_reason, "non_watertight");

    assert.equal(out.bad_wind.mesh_solids, null);
    assert.equal(out.bad_wind.internal_cavities, null);
    assert.equal(out.bad_wind.invalid_shells, null);
    assert.equal(out.bad_wind.mesh_regions_reason, "inconsistent_winding");

    assert.equal(out.plate40.mesh_components, 40);
    assert.equal(out.plate40.mesh_solids, 40);
    assert.equal(out.plate40.internal_cavities, 0);
    assert.equal(out.plate40.invalid_shells, 0);
    assert.equal(out.plate40.mesh_regions_reason, null);
  }
);

test(
  "mesh_regions bounds aggregate winding work cleanly (complexity_cap_exceeded) and inspect() flags STEP vs mesh material count disagreement",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import tempfile, trimesh
from pathlib import Path
import build123d as cad
import geometry as G

# Each cavity fits separately. Both require twice the winding work.
outer = trimesh.creation.box(extents=[20, 20, 20])
cav = trimesh.creation.box(extents=[6, 6, 6])
cav.invert()
left, right = [cav.copy().apply_translation([x, 0, 0]) for x in (-5, 5)]
single = trimesh.util.concatenate([outer, left])
double = trimesh.util.concatenate([outer, left, right])
budget = len(outer.faces) * len(G._shell_probes(left.vertices, left.faces))
one = G.mesh_regions(single, max_winding_face_evals=budget)
two = G.mesh_regions(double, max_winding_face_evals=2 * budget)
res_cap = G.mesh_regions(double, max_winding_face_evals=budget)

# 2. STEP vs mesh material count disagreement (2 STEP solids touching -> merged into 1 STL mesh shell)
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp) / "touching"
    two_touching = cad.Compound(children=[
        cad.Box(10, 10, 10).moved(cad.Location((-5, 0, 5))),
        cad.Box(10, 10, 10).moved(cad.Location((5, 0, 5))),
    ])
    cad.export_step(two_touching, str(base) + ".step")
    # Export fused single-shell STL to simulate a tangent-contact STL merge while STEP has 2 solids
    cad.export_stl(cad.Box(20, 10, 10).moved(cad.Location((0, 0, 5))), str(base) + ".stl")
    # Run mesh_regions + disagreement logic directly via inspect() (no script -> skips purpose)
    ins = G.inspect({"output": tmp, "name": "touching", "mode": "solid"})

print(json.dumps({
    "cap": res_cap,
    "one": one,
    "two": two,
    "ins": {
        "solid_count": ins["solid_count"],
        "mesh_components": ins["mesh_components"],
        "mesh_solids": ins["mesh_solids"],
        "internal_cavities": ins["internal_cavities"],
        "mesh_regions_reason": ins.get("mesh_regions_reason"),
    },
}))
`);

    assert.equal(out.one.internal_cavities, 1);
    assert.equal(out.two.internal_cavities, 2);
    assert.equal(out.cap.mesh_components, 3);
    assert.equal(out.cap.mesh_solids, null);
    assert.equal(out.cap.internal_cavities, null);
    assert.equal(out.cap.invalid_shells, null);
    assert.equal(out.cap.mesh_regions_reason, "complexity_cap_exceeded");

    assert.equal(out.ins.solid_count, 2);
    assert.equal(out.ins.mesh_components, 1);
    assert.equal(out.ins.mesh_solids, null);
    assert.equal(out.ins.internal_cavities, null);
    assert.match(out.ins.mesh_regions_reason, /step_mesh_count_mismatch/);
  }
);

test("fit keeps sub-millimetre interference when the same meshes are far from the origin", {
  skip: available ? false : "Set CAD_PYTHON to the pinned runtime",
}, () => {
  const r = runPy(`
from pathlib import Path
from tempfile import TemporaryDirectory
import trimesh, geometry as G

cases = []
with TemporaryDirectory() as d:
    p = str(Path(d)/'bar.stl')
    for x in (0,1e6):
        trimesh.creation.box([10,10,10]).apply_translation([x,0,0]).export(p)
        cases.append([G.fit(dict(model=p, reference=p, transform={'translation_mm':[dx,0,0]}))
                      for dx in (9.99, 10., 10.01)])
print(json.dumps(cases))
`);
  for (const [interfere, touch, separate] of r) {
    assert.equal(interfere.clear,false);
    assert.ok(Math.abs(interfere.interference_volume_mm3-1)<1e-6);
    assert.equal(touch.clear,true);
    assert.equal(touch.minimum_gap_mm,0);
    assert.equal(separate.clear,true);
    assert.ok(Math.abs(separate.minimum_gap_mm-.01)<1e-7);
  }
});

test("a reversed free shell cannot subtract material from a good one to get a valid mesh or fit", {
  skip: available ? false : "Set CAD_PYTHON to the pinned runtime",
}, () => {
  const r = runPy(`
from pathlib import Path
from tempfile import TemporaryDirectory
import trimesh, geometry as G
with TemporaryDirectory() as d:
    p, q = Path(d)/'bad.stl', Path(d)/'ref.stl'
    box = trimesh.creation.box([10,10,10])
    little = trimesh.creation.box([4,4,4]).apply_translation([20,0,0])
    little.export(q)
    little.invert()
    trimesh.util.concatenate([box,little]).export(p)
    result = G.inspect(dict(output=d,name='bad',mode='mesh'))
    try:
        result['fit'] = G.fit(dict(model=str(p),reference=str(q)))
    except ValueError as e:
        result['refusal'] = str(e)
    print(json.dumps(result))
`);
  assert.equal(r.valid,false);
  assert.equal(r.checks.shell_nesting,false);
  assert.match(r.refusal,/shell/i);
  assert.ok(!r.checked.some(v=>v.includes("STEP agrees") || v.includes("mesh is closed")));
});

test("an STL cannot borrow checks from a STEP with the same envelope but a different bore", {
  skip: available ? false : "Set CAD_PYTHON to the pinned runtime",
},()=>{
  const rows=runPy(`
from pathlib import Path
from tempfile import TemporaryDirectory
import build123d as cad, geometry as G, hashlib
block=cad.Pos(0,0,5)*cad.Box(30,20,10)
def bored(x):
    return block-cad.Pos(x,0,5)*cad.Cylinder(3,20)
out=[]
with TemporaryDirectory() as tmp:
    base=Path(tmp)/"bore"
    cad.export_step(bored(7),str(base)+".step")
    digest=hashlib.sha256(base.with_suffix('.step').read_bytes()).hexdigest()
    for shape in (bored(7),block,bored(-7)):
        cad.export_stl(shape,str(base)+".stl",tolerance=.01,angular_tolerance=.1)
        r=G.inspect(dict(output=tmp,name="bore",mode="solid",role="check"))
        out.append([r["valid"],r["checks"],r.get("step_sha256")==digest])
print(json.dumps(out))
`);
  assert.ok(rows.every(([,c])=>c.stl_step_bounds_agree));
  assert.deepEqual(rows.map(([ok])=>ok),[true,false,false]);
  assert.deepEqual(rows.map(([,c])=>c.stl_step_volume_agree),[true,false,true]);
  assert.deepEqual(rows.map(([,c])=>c.stl_step_surfaces_agree),[true,false,false]);
  assert.ok(rows.every(([, ,digest])=>digest));
});

test("crossed bars with every probe outside the other bar cannot count their common material twice", {
  skip: available ? false : "Set CAD_PYTHON to the pinned runtime",
}, () => {
  const out=runPy(`
from pathlib import Path
from tempfile import TemporaryDirectory
import trimesh as tr, geometry as G
x=tr.creation.box([70,4,4])
y=tr.creation.box([4,70,5])
cross=tr.util.concatenate([x,y])
out={'cross':G.mesh_regions(cross)}
# The same projected cross without a volumetric intersection.
over=tr.util.concatenate([x,y.copy().apply_translation([0,0,4.6])])
out['over']=G.mesh_regions(over)
items=[x.copy().apply_translation([100*(i%23),100*(i//23),0]) for i in range(516)]
out['plate']=G.mesh_regions(tr.util.concatenate(items),max_winding_face_evals=0)
with TemporaryDirectory() as tmp:
    p,q=Path(tmp)/'cross.stl',Path(tmp)/'mate.stl'
    cross.export(p)
    y.copy().apply_translation([100,0,0]).export(q)
    r=G.inspect(dict(output=tmp,name="cross",mode="mesh"))
    out['valid']=r['valid']
    try:
        G.fit(dict(model=str(p),reference=str(q)))
    except ValueError as e:
        out['refusal']=str(e)
print(json.dumps(out))
`);
  assert.equal(out.cross.invalid_shells,2);
  assert.equal(out.cross.mesh_solids,null);
  assert.equal(out.over.mesh_solids,2);
  assert.equal(out.plate.mesh_solids,516);
  assert.equal(out.valid,false);
  assert.match(out.refusal,/shell/i);
});

test("a corner folded through the opposite face still has closed edges and positive volume, but fails fit", {
  skip: available ? false : "Set CAD_PYTHON to the pinned runtime",
}, () => {
  const out=runPy(`
from pathlib import Path
from tempfile import TemporaryDirectory
import numpy as np, trimesh as tr, geometry as G
good=tr.creation.box([10.,10.,10.])
folded=good.copy()
folded.vertices[folded.vertices.sum(axis=1).argmax()]=[.31,.51,-7.]
out={'clean':G.surface_crossings(good), 'cap':G.surface_crossings(good,max_pairs=2)}
# Changing the coordinate axis cannot hide a crossing.
for axis in np.eye(3):
    moved=folded.copy().apply_transform(tr.transformations.rotation_matrix(1.17,axis))
    assert G.surface_crossings(moved)
with TemporaryDirectory() as d:
    p,q=Path(d)/'fold.stl',Path(d)/'reference.stl'
    folded.export(p)
    good.apply_translation([40.,0.,0.]).export(q)
    r=G.inspect(dict(output=d,name='fold',mode='mesh'))
    out.update(checks=r['checks'],valid=r['valid'],volume=r['volume_mm3'])
    try:
        G.fit(dict(model=str(p),reference=str(q)))
    except ValueError as e:
        out['refusal']=str(e)
print(json.dumps(out))
`);
  assert.equal(out.clean,false);
  assert.equal(out.cap,null);
  for(const key of ["watertight","winding_consistent","manifold","positive_volume"]) assert.equal(out.checks[key],true);
  assert.equal(out.checks.no_surface_crossings,false);
  assert.equal(out.valid,false);
  assert.equal(out.volume,null);
  assert.match(out.refusal,/non-crossing surfaces/i);
});
