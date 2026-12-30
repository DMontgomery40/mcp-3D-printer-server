// Second review of the third audit pass. Expected values come from geometry,
// thread and bolt-group tables, published data sheets or Studio's own profiles.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { cadMaterials } from "../dist/cad/materials.js";
import { resolveConnections } from "../dist/cad/connection-checks.js";
import { fdmCoreForPrinter } from "../dist/design-guidance.js";
import { analyzeSlicedGcode } from "../dist/slicer/manufacturing-check.js";
import { compileCustomFilamentProfile, validateCustomFilamentSpec } from "../dist/slicer/filament-presets.js";
import * as tower from "../dist/slicer/prime-tower-placement.js";

const python = process.env.CAD_PYTHON ||
  (process.env.CAD_E2E_DATA_DIR ? path.join(process.env.CAD_E2E_DATA_DIR, "runtime", "bin", "python") : undefined);
const cadDir = fileURLToPath(new URL("../src/cad/", import.meta.url));
const runtime = { skip: !python && "set CAD_PYTHON to the pinned CAD runtime", timeout: 240000 };
const py = (code) => {
  const r = spawnSync(python, ["-I", "-B", "-c", `import sys\nsys.path.insert(0, sys.argv[1])\n${code}`, cadDir], { encoding: "utf8", timeout: 230000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
};
const scratch = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pass3-review-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

// --- Sliced toolpaths -------------------------------------------------------

const W = .42;
const head = ["; filament_type = PLA", "; nozzle_diameter = 0.4", "; layer_height = 0.2", "; line_width = 0.42", "G90", "M83"];
const move = (x0, y0, x1, y1) => [`G0 X${(100 + x0).toFixed(3)} Y${(100 + y0).toFixed(3)}`,
  `G1 X${(100 + x1).toFixed(3)} Y${(100 + y1).toFixed(3)} E${(Math.hypot(x1 - x0, y1 - y0) * .0333).toFixed(4)}`];
const layer = (n, ...moves) => ["; CHANGE_LAYER", `; Z_HEIGHT: ${(n * .2).toFixed(1)}`, `G1 Z${(n * .2).toFixed(1)}`,
  "; FEATURE: Outer wall", "; LINE_WIDTH: 0.42", "G1 F1800", ...moves.flat()];
const walls = (from, count, length = 40) => Array.from({ length: count }, (_, i) => move(0, from + i * W, length, from + i * W)).flat();
const bridge = (...parts) => analyzeSlicedGcode([...head, ...parts.flat()].join("\n")).findings.find((f) => f.code === "unsupported_external_bridge");

test("a slope 15 degrees off flat needs review, one of 25 degrees does not", () => {
  // Step per 0.2 mm layer: 0.2 / tan(15) = 0.75 mm, past a 0.42 mm line. 0.2 / tan(25) = 0.43 mm.
  const slope = (deg) => bridge(...Array.from({ length: 12 }, (_, i) => {
    const edge = 8 + i * .2 / Math.tan(deg * Math.PI / 180);      // the outer bead, with the rest filled in behind it
    return layer(i + 1, ...Array.from({ length: Math.floor(edge / W) + 1 }, (_, k) => move(0, edge - k * W, 40, edge - k * W)));
  }));
  const shallow = slope(15);
  assert.equal(shallow?.severity, "review_required");
  assert.ok(Math.abs(shallow.max_unsupported_span_mm - .75) < .1, shallow.detail);
  assert.equal(slope(25), undefined);
});

test("a short arm held at one end needs review", () => {
  // 5 mm wide, 8 mm out into air. Bambu Studio warns of a floating cantilever on the same shape.
  const block = walls(0, 24, 20);
  const arm = Array.from({ length: 6 }, (_, i) => [`G0 X115.000 Y${(102 + 2 * i * W).toFixed(3)}`, `G1 X128.000 Y${(102 + 2 * i * W).toFixed(3)} E0.43`,
    `G1 X128.000 Y${(102 + (2 * i + 1) * W).toFixed(3)} E0.014`, `G1 X115.000 Y${(102 + (2 * i + 1) * W).toFixed(3)} E0.43`]).flat();
  const found = bridge(layer(1, block), layer(2, block), layer(3, block, arm));
  assert.equal(found?.severity, "review_required");
  assert.ok(Math.abs(found.max_unsupported_span_mm - 8) < .5, found.detail);
  assert.match(found.detail, /nothing on the far side/);
});

// --- Slicer settings --------------------------------------------------------

const project = async (file, { gcode = [], plates = 4, at = 100, settings = {} } = {}) => {
  // A 20 mm square on each plate at the same spot, in Studio's grid for a 256 mm bed (two columns, 307.2 mm apart).
  const zip = new JSZip();
  const items = Array.from({ length: plates }, (_, i) => [i + 1, at + (i % 2) * 307.2, at - Math.floor(i / 2) * 307.2]);
  zip.file("3D/3dmodel.model", `<model unit="millimeter"><resources>${items.map(([id]) => `<object id="${id}" type="model"><mesh><vertices>
    <vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="0" y="20" z="0"/><vertex x="20" y="20" z="5"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`).join("")}
    </resources><build>${items.map(([id, x, y]) => `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${x} ${y} 0"/>`).join("")}</build></model>`);
  zip.file("Metadata/model_settings.config", `<config>${items.map(([id]) => `<plate><metadata key="plater_id" value="${id}"/><model_instance><metadata key="object_id" value="${id}"/></model_instance></plate>`).join("")}</config>`);
  zip.file("Metadata/project_settings.config", JSON.stringify({ filament_colour: ["#FF0000", "#00FF00"], ...settings }));
  for (const n of gcode) zip.file(`Metadata/plate_${n}.gcode`, "G1 X1 E1\n");
  await fs.writeFile(file, await zip.generateAsync({ type: "nodebuffer" }));
};

test("every plate of a project is measured in its own bed frame for the prime tower", async (t) => {
  const file = path.join(await scratch(t), "four.3mf");
  await project(file);
  const bed = ["0x0", "256x0", "256x256", "0x256"];
  for (const plate of [1, 2, 3, 4]) {
    const [box] = await tower.extractPlateFootprints(file, plate, bed);
    for (const [key, value] of Object.entries({ minX: 100, maxX: 120, minY: 100, maxY: 120 }))
      assert.ok(Math.abs(box[key] - value) < 1e-6, `plate ${plate}: ${JSON.stringify(box)}`);
  }
  assert.equal(await tower.definedPlates(file), 4);
});

test("a project written for one bed has its plates moved to the bed it is sliced for", async (t) => {
  const dir = await scratch(t), file = path.join(dir, "two.3mf"), area = (x, y) => ["0x0", `${x}x0`, `${x}x${y}`, `0x${y}`];
  // 20 mm squares on the centres of two 256 mm plates, 307.2 mm apart, as cad_run writes them.
  await project(file, { plates: 2, at: 118 });
  const places = async (from) => [...(await (await JSZip.loadAsync(await fs.readFile(from))).file("3D/3dmodel.model").async("string"))
    .matchAll(/<item [^>]*transform="([^"]*)"/g)].map((m) => m[1].split(" ").slice(9, 11).map(Number));
  // Studio's grid step is 1.2 beds: plate 2 starts at 420 mm on an H2D (350 x 320) and at 216 mm on an A1 mini (180 x 180).
  assert.deepEqual(await places(await tower.fitPlatesToBed(file, area(350, 320), dir)), [[165, 150], [585, 150]]);
  assert.deepEqual(await places(await tower.fitPlatesToBed(file, area(180, 180), dir)), [[80, 80], [296, 80]]);
  assert.equal(await tower.fitPlatesToBed(file, area(256, 256), dir), file, "already on this bed");
  // A Studio project saved with its own printable_area stays untouched on that same bed, and moves onto a different
  // target bed's plate grid when sliced for another printer (Studio CLI --arrange 0 does not relocate plate 2 on its own).
  const own = path.join(dir, "own.3mf");
  await project(own, { plates: 2, at: 118, settings: { printable_area: area(256, 256) } });
  assert.equal(await tower.fitPlatesToBed(own, area(256, 256), dir), own, "same declared bed stays untouched");
  assert.deepEqual(await places(await tower.fitPlatesToBed(own, area(350, 320), dir)), [[165, 150], [585, 150]]);
});

test("a listed preset keeps its per-nozzle values when its own settings come back", async (t) => {
  const dir = await scratch(t), filament = path.join(dir, "BBL", "filament");
  await fs.mkdir(filament, { recursive: true });
  // Values of Bambu PLA Basic @BBL X2D: three direct variants, then three Bowden ones.
  const base = { type: "filament", name: "Bambu PLA Basic @BBL X2D", from: "system", instantiation: "true", filament_type: ["PLA"], filament_vendor: ["Bambu Lab"],
    compatible_printers: ["Bambu Lab X2D 0.4 nozzle"], filament_retraction_length: ["0.4", "0.4", "0.4", "3", "3", "3"],
    filament_max_volumetric_speed: ["21", "40", "21", "21", "30", "21"], nozzle_temperature: ["220", "220", "220", "220", "220", "220"] };
  await fs.writeFile(path.join(filament, base.name + ".json"), JSON.stringify(base));
  const compile = async (settings) => {
    const made = await compileCustomFilamentProfile({ name: "Mine", material: "PLA", basePreset: "Bambu PLA Basic", settings },
      { profilesRoot: dir, slicerType: "bambustudio", model: "x2d", nozzleDiameter: "0.4", tempDir: dir });
    return { ...base, ...JSON.parse(await fs.readFile(made.filePath, "utf8")) };
  };
  const same = await compile({ retractionLength: .4, maxVolumetricSpeed: 21, nozzleTemp: 220 });
  assert.deepEqual(same.filament_retraction_length, base.filament_retraction_length);
  assert.deepEqual(same.filament_max_volumetric_speed, base.filament_max_volumetric_speed);
  const changed = await compile({ retractionLength: .6, maxVolumetricSpeed: 10.5, nozzleTemp: 230 });
  assert.deepEqual(changed.filament_retraction_length, ["0.6", "0.6", "0.6", "3", "3", "3"]);
  assert.deepEqual(changed.filament_max_volumetric_speed.map(Number), [10.5, 20, 10.5, 10.5, 15, 10.5]);
  assert.deepEqual(changed.nozzle_temperature, Array(6).fill("230"));
});

test("stock ASA and PPA-CF settings are accepted on a P1S, a 320 °C print is not", () => {
  const spec = (settings) => ({ name: "x", material: "ASA", settings });
  validateCustomFilamentSpec(spec({ nozzleTemp: 270, chamberTemp: 60 }), "p1s");
  validateCustomFilamentSpec(spec({ nozzleTemp: 290, nozzleTempMax: 320 }), "p1s");
  assert.throws(() => validateCustomFilamentSpec(spec({ nozzleTemp: 320, nozzleTempMax: 320 }), "p1s"), /300/);
});

test("chamber heat is not recommended for PLA, PETG or TPU", () => {
  for (const model of ["h3c", "h2d", "h2s"]) {
    const text = fdmCoreForPrinter({ printerType: "bambu", bambuModel: model, slicerType: "bambustudio" });
    assert.match(text, /keep chamber heat off for PLA, PETG and TPU/, model);
    assert.doesNotMatch(text, /heated chamber \(suitable for PLA/, model);
  }
});

// --- Materials and magnets --------------------------------------------------

test("dried nylon strength is not taken for its strength in a room", async () => {
  // Fiberon PA6-CF20 falls from 157-165 to 60-70 MPa when wet, about 2.6 times. 130 N * 30 mm * 2.5 mm / (10*5^3/12) = 93.6 MPa.
  const beam = { grade: "Bambu PA6-CF", axis: "xy", span_mm: 30, width_mm: 10, thickness_mm: 5, force_n: 130, travel_limit_mm: 12 };
  const room = await cadMaterials({ beam });
  assert.equal(room.strength.status, "within_published_spread");
  assert.ok(room.strength.damp_low_mpa < 70);
  assert.equal(room.comparison.relation, "check_conditions");
  assert.equal((await cadMaterials({ beam: { ...beam, exposure: "dry" } })).strength.status, "below_published");
});

test("a magnet of unknown grade is not trusted when hot", () => {
  const joint = (service_c, disc = {}) => {
    const out = { ready: true, purpose: { ready: true, requirements: [], blocked: [], not_checked: [], connections: [{
      name: "lid", between: ["base", "lid"], by: "magnet", service_c,
      layout: { gap_mm: .4, fixed: [{ x_mm: 0, y_mm: 0, pole: "N", diameter_mm: 10, thickness_mm: 3, ...disc }] },
      support_mm: [[-20, -20], [20, -20], [20, 20], [-20, 20]], plane_mm: 0,
      seats: ["base", "lid"].map((host, i) => ({ body: "m" + i, host, facing: "N", access: "seam", method: "bond" })),
      demand: { gravity_n: [0, 0, 0], moment_nmm: [0, 0], shock_n: 0, arm_mm: [0, 0, 5], moving: ["lid"] },
    }] } };
    resolveConnections(out);
    return out.ready;
  };
  assert.equal(joint(150), false);
  assert.equal(joint(70), false);
  assert.equal(joint(40), true);
  assert.equal(joint(70, { grade: "N42" }), true);
});

// --- What use() shows -------------------------------------------------------

test("a part for a vehicle takes jolts, a hook that holds one does not", runtime, () => py(`
import purpose
def rides(what, mount, held):
    return 'vehicle' in purpose.compile_purpose({'for':what,'modelled_on':'x','holds':[{'body':held,'mass_g':300}],'mounts':[{'body':mount,'by':'screw'}]})['classes']
for case in (('Cup holder for the car','floor','cup'),('Cup holder for my truck','door','cup'),('Phone holder for my camper van','wall','phone'),
             ('Fishing rod holder for my boat','rail','rod'),('Light holder that clips to my bike handlebar','bar','light')):
    assert rides(*case), case
for case in (('Wall hook to hang a bike','wall','bike'),('Hook to hang my bike helmet','wall','helmet'),('Wall bracket to store my scooter','wall','scooter'),
             ('Wall hook for my bike','wall','bike'),('Hook for boat paddles','wall','paddle')):
    assert not rides(*case), case
`));

const world = `
import tempfile, math, re
from pathlib import Path
from build123d import *
import numpy as np
import purpose
def look(bodies, spec):
    with tempfile.TemporaryDirectory() as d:
        step = Path(d) / 'use.step'
        for name, s in bodies: s.label = name
        export_step(Compound(children=[s for _, s in bodies]), str(step))
        return purpose.evaluate(step, purpose.compile_purpose(spec))[0]
bad = lambda rows: [r for r in rows if r['status'] != 'pass']
`;

test("tapped pilots, melted inserts and soft bores are not brutal press fits", runtime, () => py(`${world}
def block(bore, outer, name, material='PLA', fit=None, inner=0):
    b = Pos(0,0,10)*Box(40,40,20) - Pos(0,0,10)*Cylinder(bore/2, 30)
    pin = Pos(0,0,10)*Cylinder(outer/2, 20)
    if inner: pin -= Pos(0,0,10)*Cylinder(inner/2, 30)
    hw = {'body':name,'mass_g':8*math.pi/4*(outer**2-inner**2)*20/1000}
    if fit: hw['fit'] = fit
    return look([('body',b),('hardware:'+name,pin)], {'for':'Joining block','modelled_on':'corner block','material':material,'hardware':[hw]})
# Coarse tap drills: M3 2.5 mm, M4 3.3 mm, M8 6.8 mm. A common M3 insert is 4.6 mm in a 4.0 mm hole.
for bore, outer, name in ((2.5,3,'M3 screw'),(3.3,4,'M4 bolt'),(6.8,8,'M8 bolt'),(4.0,4.6,'heat-set insert')):
    assert not bad(block(bore, outer, name)), (name, bad(block(bore, outer, name)))
assert not bad(block(21.4, 22, 'bearing', material='TPU 85A', inner=8))
assert bad(block(21.4, 22, 'bearing', inner=8))
assert not bad(block(21.4, 22, 'bearing', inner=8, fit='press'))
`));

test("the pull on the worst screw follows the usual bolt-group rule", runtime, () => py(`${world}
# 50 N at 100 mm out, pivot at the bottom edge: M z_max / sum(z^2), against 5000 N mm.
plate = dict(normal=np.array([0,1.,0]), flat=1., centroid=np.array([50,0,50.]),
             tri=np.array([[[0,0,0],[100,0,0],[100,0,100]],[[0,0,0],[100,0,100],[0,0,100]]], float))
load, arm = np.array([0,0,-50.]), np.array([0,-100.,0])
for zs in ((90,10),(90,50,10),(90,70,50,30,10)):
    want = 5000*max(zs)/sum(z*z for z in zs)
    got = purpose._pull_out(plate, [np.array([50,0,z]) for z in zs], load, np.cross(arm, load))
    assert abs(got-want) < .01, (zs, got, want)
`));

test("a pull screwed from inside the drawer is accepted, with or without its screws drawn", runtime, () => py(`${world}
def pull(depth):
    b = Pos(0,-14,0)*Box(120,28,14) - Pos(0,-14,-0)*Box(90,20,30)
    for x in (-53,53): b -= Pos(x,-depth/2,0)*Rot(90,0,0)*Cylinder(1.65, depth)
    return b
front = Pos(0,9,0)*Box(300,18,150)
for x in (-53,53): front -= Pos(x,9,0)*Rot(90,0,0)*Cylinder(2.25,30)
spec = {'for':'Drawer pull','modelled_on':'IKEA bar pull','material':'PLA','mounts':[{'body':'drawer','by':'screw'}],
        'holds':[{'body':'hand','mass_g':1000}]}
hand = Pos(0,-14,11.25)*Box(60,28,8.5) + Pos(0,-60,60)*Box(60,60,106)
row = lambda rows: next(r for r in rows if r['requirement'].startswith('screws into'))
got = row(look([('pull',pull(15)),('held:hand',hand),('world:drawer',front)], spec))
assert got['fasteners'] == 2 and got['status'] == 'pass', got
none = row(look([('pull',pull(1)),('held:hand',hand),('world:drawer',front)], spec))
assert none['status'] == 'not_modelled', none
screws = [('hardware:screw '+n, Pos(x,3,0)*Rot(90,0,0)*Cylinder(2,30) + Pos(x,19.5,0)*Rot(90,0,0)*Cylinder(4,3)) for n,x in (('a',-53),('b',53))]
spec['hardware'] = [{'body':'screw a','mass_g':4},{'body':'screw b','mass_g':4}]
drawn = look([('pull',pull(15)),('held:hand',hand),('world:drawer',front),*screws], spec)
assert abs(row(drawn)['pull_out_n'] - got['pull_out_n']) < .1 * got['pull_out_n'], (row(drawn), got)
assert not [r for r in drawn if 'fits' in r['requirement'] and r['status'] != 'pass'], drawn
`));

test("a ball in its socket is held, and one that fits the mouth is not", runtime, () => py(`${world}
import retention
def held(mouth, allowance=.1):
    # A 20 mm ball in a 20.4 mm socket whose mouth is cut where it is this wide.
    z = math.sqrt(10.2**2 - (mouth/2)**2)
    socket = Pos(0,0,-5+(z-5)/2+2.5)*Box(1,1,1)
    socket = Pos(0,0,(z-14)/2)*Cylinder(14, z+14) - Sphere(10.2)
    ball = purpose._body('ball', Sphere(10)); part = purpose._body('socket', socket)
    return retention.inspect(ball, [part], {'directions':[[0,0,1]],'travel_mm':4,'allowance_mm':allowance})['status']
for mouth in (16,18,18.6): assert held(mouth) == 'pass', mouth
assert held(20.35) == 'fail'
`));

test("a push-out hole under a magnet leaves its seat sound", runtime, () => py(`${world}
import connections
def seat(hole, bore=8.2, d=8, t=3):
    host = Pos(0,0,-4)*Box(30,30,8) - Pos(0,0,-t/2)*Cylinder(bore/2,t)
    if hole: host -= Pos(0,0,-5)*Cylinder(hole/2,20)
    return connections._seat(host.solids()[0], np.array([0,0,-t/2]), np.eye(3), d, t, 'bond', 'a')
seat(0); seat(2); seat(3)
try: seat(8.2)
except ValueError: pass
else: raise AssertionError('a hole as wide as the magnet is no seat')
`));

// --- Captured scans ---------------------------------------------------------

const scans = `
import contextlib, io
import numpy as np, trimesh, manifold3d as mf
import scan_touchup as st, scan_measure as sm
def tm(m):
    g = m.to_mesh(); return trimesh.Trimesh(np.array(g.vert_properties)[:,:3], np.array(g.tri_verts), process=False)
box = lambda *s: mf.Manifold.cube(s, True)
cyl = lambda r, h, r2=None: mf.Manifold.cylinder(h, r, r if r2 is None else r2, 96)
def clean(m, **k):
    t = st.ScanTouchup(m, **k); return trimesh.Trimesh(t.V, t.F, process=False), t
def measure(m, **k):
    with contextlib.redirect_stdout(io.StringIO()): return sm.measure_scan(m, picture=None, **k)
`;

test("refining a scan keeps the size of a box, a ball and a pencil point", runtime, () => py(`${scans}
for source in (box(40,40,20).refine_to_length(5), box(40,40,20)):
    got, _ = clean(tm(source)); assert np.allclose(np.ptp(got.vertices, axis=0), (40,40,20), atol=1e-6), np.ptp(got.vertices, axis=0)
got, _ = clean(tm(mf.Manifold.sphere(20,48))); assert abs(got.volume - 4/3*np.pi*8000) < 200, got.volume
pencil = mf.Manifold.cylinder(20,5,0,64) + cyl(5,30).translate((0,0,-30))
for edge in (.8, 1.5, 2.5):
    got, _ = clean(tm(pencil.refine_to_length(edge))); assert abs(got.vertices[:,2].max() - 20) < 1e-6, edge
got, _ = clean(tm(cyl(10,30,0))); assert abs(got.volume - np.pi*100*10) < 15, got.volume
# One stray point 6 mm out of a flat face is still a scan error.
b = tm(box(40,40,20).refine_to_length(1.5)); i = int(np.argmin(np.linalg.norm(b.vertices - [3,3,10], axis=1))); b.vertices[i] += [0,0,6]
got, t = clean(b); assert got.vertices[:,2].max() < 10.2 and 'by up to 6.0' in t.changes[0][1], t.changes
`));

test("the open underside of a ring is closed as a ring", runtime, () => py(`${scans}
ring = tm((cyl(45,25) - cyl(38,60).translate((0,0,-20))).refine_to_length(3))
under = (ring.face_normals[:,2] < -.9) & (ring.triangles_center[:,2] < .01)
got, t = clean(trimesh.Trimesh(ring.vertices, ring.faces[~under], process=False), edge_mm=1.5)
assert got.is_watertight and abs(got.volume - np.pi*(45**2-38**2)*25) < 80, got.volume
floor = got.triangles_center[got.triangles_center[:,2] < .01]
assert np.linalg.norm(floor[:,:2], axis=1).min() > 37.5, 'the bore was skinned over'
# Two holes beside each other are still capped one by one.
two = tm((box(60,30,10) - cyl(5,30).translate((-15,0,-15)) - cyl(5,30).translate((15,0,-15))).refine_to_length(3))
bore = np.linalg.norm(np.abs(two.triangles_center[:,:2]) - [15,0], axis=1) < 5.01
got, t = clean(trimesh.Trimesh(two.vertices, two.faces[~bore], process=False), edge_mm=1.5)
assert t.stats['holes_closed'] == 4 and abs(got.volume - 18000) < 5, (t.stats, got.volume)
`));

test("the object is measured, not the turntable under it", runtime, () => py(`${scans}
table = tm(cyl(110,15).refine_to_length(6))
loose = tm(box(60,40,50).refine_to_length(4)); loose.apply_translation([0,0,41])
r = measure(trimesh.util.concatenate([table, loose])); assert r['size_mm'] == [60,40,50] and r['support_removed']['separate_piece'], r['size_mm']
r = measure(trimesh.util.concatenate([table, loose]), support=False); assert max(r['size_mm']) > 200
big = tm((cyl(110,15) + cyl(70,80).translate((0,0,15))).refine_to_length(6))
r = measure(big); assert r['support_removed'] is None and np.allclose(r['possible_support']['size_above_mm'], (140,140,80), atol=.6), r
tall = tm((cyl(110,15) + box(50,30,100).translate((0,0,65))).refine_to_length(6))
r = measure(tall); assert r['size_mm'] == [50,30,100] and abs(r['volume_mm3'] - 150000) < 50, r
`));

test("a touching pair says that makers rate it lower, and one with covers does not", async () => {
  const pair = { diameter_mm: 10, thickness_mm: 3, mate: "identical", grade: "N42" };
  assert.match((await cadMaterials({ magnet: pair })).limits.join(" "), /about the same as one magnet on thick steel/);
  assert.doesNotMatch((await cadMaterials({ magnet: { ...pair, cover_mm: .4, mate_cover_mm: .4 } })).limits.join(" "), /thick steel/);
});

test("soft TPU goes on the side each two-hotend printer allows", () => {
  // filament_printable of Bambu Studio's "Bambu TPU 85A" and "Generic TPU" presets: 1 (left) for X2D, 2 (right) for H2D and H2C.
  const text = (bambuModel) => fdmCoreForPrinter({ printerType: "bambu", bambuModel, slicerType: "bambustudio" });
  assert.match(text("x2d"), /soft TPU on the left/);
  assert.match(text("h2d"), /soft TPU from the external spool on the right/);
  assert.match(text("h2c"), /TPU 85A and generic TPU on the right/);
});
