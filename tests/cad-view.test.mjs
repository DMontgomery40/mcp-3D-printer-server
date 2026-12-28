import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const data = process.env.CAD_E2E_DATA_DIR;
const python = process.env.CAD_RENDER_PYTHON || (data && path.join(data, "runtime", "bin", "python"));
const skip = !python && "set CAD_RENDER_PYTHON or CAD_E2E_DATA_DIR to a CAD runtime";
const folder = fileURLToPath(new URL("../src/cad/", import.meta.url));
const run = (body) => {
  const result = spawnSync(python, ["-I", "-B", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(folder)})\n${body}`], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return result.stdout;
};

test("a cut shows the inside: capped in red on a closed part, left open on a scan", { skip }, () => {
  run(String.raw`
import numpy as np, trimesh
from view import cut, CUT, MODEL
box = trimesh.creation.box((20, 20, 20)); hole = trimesh.creation.box((10, 10, 10)); hole.invert()
hollow = trimesh.util.concatenate([box, hole])
half, faces, _ = cut(hollow, 0, 2.0, 'below')
assert half.is_volume and abs(half.bounds[1][0] - 2) < 1e-6 and abs(half.bounds[0][0] + 10) < 1e-6
# The cut face is the 20 x 20 square less the 10 x 10 cavity.
assert abs(half.area_faces[faces].sum() - 300) < 1e-3, half.area_faces[faces].sum()
upper, _, _ = cut(hollow, 2, 2.0, 'above')
assert abs(upper.bounds[0][2] - 2) < 1e-6
scan = trimesh.Trimesh(box.vertices, box.faces[2:], process=False)
half, faces, _ = cut(scan, 1, 0.0, 'above')
assert not half.is_watertight and not faces.any()
assert cut(box, 0, -50, 'below') == (None, None, None)
assert cut(scan, 0, -50, 'below') == (None, None, None)
`);
});

test("a body that touches itself along an edge is watertight and its cut is filled", { skip }, () => {
  run(String.raw`
import os, tempfile, trimesh
from geometry import manifold
from view import cut, describe, load
import numpy as np
blocks = [manifold(trimesh.creation.box(bounds=b)) for b in ([[0, 0, 0], [20, 20, 3]], [[0, 0, 3], [10, 10, 8]], [[10, 10, 3], [20, 20, 8]])]
body = (blocks[0] + blocks[1] + blocks[2]).to_mesh()
with tempfile.TemporaryDirectory() as folder:
    file = os.path.join(folder, 'body.stl')
    trimesh.Trimesh(np.asarray(body.vert_properties)[:, :3], np.asarray(body.tri_verts), process=False).export(file)
    m, _ = load(file)
assert not m.is_watertight and describe(m)['watertight']
half, faces, _ = cut(m, 1, 5.0, 'above')
assert abs(half.area_faces[faces].sum() - (20 * 3 + 10 * 5)) < 1e-3, half.area_faces[faces].sum()
`);
});

test("a cut keeps every triangle's own colour, on a closed part and on a scan", { skip }, () => {
  run(String.raw`
import numpy as np, trimesh
from view import cut
ball = trimesh.creation.icosphere(subdivisions=4, radius=10)
scan = trimesh.Trimesh(ball.vertices, ball.faces[40:], process=False)
for m in (ball, scan):
    for axis, at, keep in ((0, 1.3, 'below'), (1, -2.1, 'above'), (2, 0.0, 'below')):
        half, faces, source = cut(m, axis, at, keep)
        assert len(source) == len(half.faces) and faces.any() == m.is_volume
        # Each piece lies in the triangle it says it is part of: same plane, and inside it.
        skin = ~faces & (half.area_faces > 1e-6)
        middle, origin = half.triangles_center[skin], source[skin]
        assert (np.einsum('ij,ij->i', half.face_normals[skin], m.face_normals[origin]) > .999).all()
        inside = trimesh.triangles.points_to_barycentric(m.triangles[origin], middle)
        assert inside.min() > -1e-3, inside.min()
`);
});

test("a cut through parts that touch fills every one of them", { skip }, () => {
  run(String.raw`
import tempfile, numpy as np, trimesh
from build123d import Box, Compound, Location, export_step
from view import cut, load, _together
below, above = trimesh.creation.box((20, 20, 10)), trimesh.creation.box((20, 20, 10)); above.apply_translation((0, 0, 10))
with tempfile.TemporaryDirectory() as folder:
    export_step(Compound(children=[Box(20, 20, 10), Location((0, 0, 10)) * Box(20, 20, 10)]), folder + '/pair.step')
    step, _ = load(folder + '/pair.step')
for pair in (_together([below, above]), step):
    half, faces, source = cut(pair, 0, 3.0, 'below')
    assert pair.is_volume and abs(half.area_faces[faces].sum() - 400) < 1e-3, half.area_faces[faces].sum()
`);
});

test("a comparison measures both ways without moving either model", { skip }, () => {
  run(String.raw`
import numpy as np, trimesh
from view import distances, heat
a = trimesh.creation.box((20, 20, 20)); b = trimesh.creation.box((21, 20, 20))
exact = distances(a, b)
assert abs(exact.max() - .5) < 1e-6 and exact.min() < 1e-6
assert heat(np.array([0., 9.]), 1.0).round().tolist() == [[52, 96, 190], [208, 52, 44]]
`);
});

test("a distance picture shows no gap where two surfaces meet, and only the changed spot where they do not", { skip }, () => {
  run(String.raw`
import numpy as np, trimesh, view
from view import distance_map, pieces
box = trimesh.creation.box((400, 300, 4))
other = box.copy()
for _ in range(3): other = other.subdivide()
for limit in (view.MEASURED, 2000):                  # measured everywhere, then as a scan too dense for that
    view.MEASURED = limit
    for a, b in ((box, box), (box, other), (other, box)):
        fine, each = distance_map(a, b)
        assert len(each) == len(fine.faces) and each.max() < 1e-9, (limit, each.max())
view.MEASURED = 40_000
fine = pieces(box, 8, 40_000)
assert fine.is_volume and abs(fine.volume - box.volume) < 1e-3 and abs(fine.area - box.area) < 1e-3
assert fine.edges_unique_length.max() <= 8
# Long thin faces get longer pieces rather than too many, and the rod is still closed.
rod = pieces(trimesh.creation.cylinder(.5, 400, sections=64), 4, 40_000)
assert rod.is_volume and len(rod.faces) <= 40_256 and rod.edges_unique_length.max() <= 16
# One small boss on the other plate: that spot is far, the rest of the same flat face is not.
boss = trimesh.creation.box((20, 20, 6)); boss.apply_translation((0, 0, 3))
raised = trimesh.boolean.union([box, boss], engine='manifold')
fine, each = distance_map(raised, box)
at = fine.triangles_center
assert abs(each[np.abs(at[:, 2] - 6) < 1e-6].min() - 4) < 1e-6
assert each[np.abs(at[:, :2]).max(axis=1) > 11].max() < 1e-9
`);
});

test("a close-up keeps a large face that runs from the detail to behind the eye", { skip }, () => {
  run(String.raw`
import numpy as np, trimesh
from geometry import perspective
plate = trimesh.creation.box((400, 400, 2)); fine = plate.copy()
while len(fine.faces) < 40000: fine = fine.subdivide()
focus = (np.array([0, 0, 1.0]), 5.0)
paint = lambda m: np.tile([200, 60, 60], (len(m.faces), 1))
for azimuth, elevation in ((0, 30), (35, 26), (200, 60), (10, 8)):
    # Small triangles never reach behind the eye far enough to matter: they are what the two large ones must look like.
    coarse, dense = (np.asarray(perspective(m, 240, azimuth, elevation, focus, paint(m))).astype(int) for m in (plate, fine))
    face = (dense[:, :, 0] > 2 * dense[:, :, 1])
    assert face.mean() > .5, (azimuth, elevation, face.mean())
    assert (np.abs(coarse - dense).max(axis=2) > 12).mean() < .01, (azimuth, elevation, (np.abs(coarse - dense).max(axis=2) > 12).mean())
`);
});

test("a close-up draws what is in front of the eye, never what is behind it, from straight above too", { skip }, () => {
  run(String.raw`
import numpy as np, trimesh
from geometry import perspective
plate = trimesh.creation.box((400, 400, 2)); pin = trimesh.creation.box((4, 4, 4)); pin.apply_translation((0, 0, 3))
m = trimesh.util.concatenate([plate, pin])
red = np.tile([200, 0, 0], (len(m.faces), 1)); red[len(plate.faces):] = (0, 200, 0)
for elevation in (90, 30):
    picture = np.asarray(perspective(m, 200, 0, elevation, (np.array([0, 0, 5.0]), 5.0), red)).astype(int)
    green = (picture[:, :, 1] > 2 * picture[:, :, 0]) & (picture[:, :, 1] > 40)
    assert green[80:120, 80:120].mean() > .85, (elevation, green[80:120, 80:120].mean())
# From below, the plate hides the pin, however close the eye is.
picture = np.asarray(perspective(m, 200, 0, -90, (np.array([0, 0, 5.0]), 5.0), red)).astype(int)
assert not ((picture[:, :, 1] > 2 * picture[:, :, 0]) & (picture[:, :, 1] > 40)).any()
`);
});

test("cad_view reads STEP, 3MF, PLY and STL in confinement and returns one sheet", { skip: !data && "set CAD_E2E_DATA_DIR to an installed engine", timeout: 120000 }, async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-view-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  run(String.raw`
import trimesh
from build123d import Box, export_step
out = ${JSON.stringify(root)}
export_step(Box(30, 20, 10), out + '/part.step')
m = trimesh.creation.box((30, 20, 10)); m.export(out + '/part.stl')
m.visual.face_colors = [10, 200, 10, 255]; m.export(out + '/scan.ply')
import zipfile
v = ''.join('<vertex x="%g" y="%g" z="%g"/>' % tuple(p) for p in m.vertices); f = ''.join('<triangle v1="%d" v2="%d" v3="%d"/>' % tuple(p) for p in m.faces)
model = '<object id="1" type="model"><mesh><vertices>' + v + '</vertices><triangles>' + f + '</triangles></mesh></object></resources><build><item objectid="1"/></build></model>'
# A slicer's own file holds G-code too, with the model or without it.
for name, body, gcode in (('plate.3mf', model, False), ('sliced.gcode.3mf', model, True), ('only.gcode.3mf', '</resources><build/></model>', True)):
    with zipfile.ZipFile(out + '/' + name, 'w') as z:
        z.writestr('3D/3dmodel.model', '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>' + body)
        if gcode: z.writestr('Metadata/plate_1.gcode', 'G28')
`);
  const engine = new CadEngine({ dataDir: data, outputRoots: [root] });
  for (const file of ["part.step", "plate.3mf", "sliced.gcode.3mf", "part.stl"]) {
    const { receipt, jpeg } = await engine.view({ model: path.join(root, file) });
    assert.deepEqual(receipt.model.size_mm, [30, 20, 10], file);
    assert.equal(Buffer.from(jpeg, "base64").subarray(0, 2).toString("hex"), "ffd8", file);
    assert.equal(receipt.image, undefined);
  }
  const { receipt } = await engine.view({ model: path.join(root, "scan.ply"), compare: path.join(root, "part.stl"), views: ["front", { azimuth: 120, elevation: 40 }], color: "own", output_dir: root });
  assert.equal(receipt.pictures.length, 4);
  assert.ok(receipt.compare.distance_mm.model_to_compare.max < 1e-6);
  assert.equal((await fs.readFile(receipt.image)).subarray(1, 4).toString(), "PNG");
  const inside = await engine.view({ model: path.join(root, "scan.ply"), section: { axis: "x" }, color: "own", output_dir: root });
  // Its own green on the outside, the cut face in red.
  assert.match(run(String.raw`
import numpy as np
from PIL import Image
r, g, b = np.moveaxis(np.asarray(Image.open(${JSON.stringify(inside.receipt.image)}).convert('RGB')).astype(int), 2, 0)
print((g > 2 * r).mean() > .05, (r > 1.5 * g).mean() > .05)
`), /True True/);
  await assert.rejects(engine.view({ model: path.join(root, "part.stl"), color: "own" }), /no colours of its own/);
  await assert.rejects(engine.view({ model: path.join(root, "only.gcode.3mf") }), /holds only its G-code/);
  assert.deepEqual((await fs.readdir(data)).filter((name) => name.startsWith("view-")), []);
});
