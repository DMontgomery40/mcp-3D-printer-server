// Fourth CAD audit. Regressions use independent load balances, catalogue
// limits, analytic solids and the same STEP inspection as a design run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CadEngine } from "../dist/cad-engine.js";
import { cadMaterials } from "../dist/cad/materials.js";
import { resolveConnections } from "../dist/cad/connection-checks.js";

const python = process.env.CAD_PYTHON || process.env.CAD_TEST_PYTHON ||
  (process.env.CAD_E2E_DATA_DIR && path.join(process.env.CAD_E2E_DATA_DIR, "runtime", "bin", "python"));
const cadDir = fileURLToPath(new URL("../src/cad/", import.meta.url));
const runtime = { skip: !python && "set CAD_PYTHON to the pinned CAD runtime", timeout: 120000 };
function py(code) {
  const p = spawnSync(python, ["-I", "-B", "-c", `import sys\nsys.path.insert(0,sys.argv[1])\n${code}`, cadDir],
    { encoding: "utf8", timeout: 115000 });
  assert.equal(p.status, 0, p.stderr || String(p.error || p.stdout));
}
async function scratch(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-pass4-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  return root;
}

const beam = (q) => cadMaterials({ beam: q });
const silk = { grade: "Bambu PLA Silk", axis: "z", span_mm: 40, width_mm: 15, thickness_mm: 5, force_n: 45, travel_limit_mm: 8 };
const nylon = { grade: "Bambu PA6-CF", axis: "xy", span_mm: 60, width_mm: 12, thickness_mm: 5, force_n: 10, travel_limit_mm: 3 };
const layered = (q, core = {}) => ({ ...q, core: { grade: q.grade, axis: q.axis, thickness_mm: .5, ...core } });

test("a 0.5 mm core of the same stock preserves the strength and humidity checks", async () => {
  for (const q of [silk, { ...silk, span_mm: 20, force_n: 50.01 }, nylon,
    { ...nylon, force_n: 130, span_mm: 30, width_mm: 10, travel_limit_mm: 12 }]) {
    const solid = await beam(q), stack = await beam(layered(q));
    assert.equal(solid.comparison.relation, "check_conditions");
    assert.equal(stack.comparison.relation, solid.comparison.relation);
    assert.equal(stack.comparison.humidity, solid.comparison.humidity);
    assert.equal(stack.strength.status, solid.strength.status);
    assert.deepEqual(stack.strength.published_mpa, solid.strength.published_mpa);
    assert.equal(stack.strength.damp_low_mpa, solid.strength.damp_low_mpa);
    assert.ok(Math.abs(stack.strength.root_stress_mpa - solid.strength.root_stress_mpa) < .4);
  }
  assert.equal((await beam(layered(silk))).strength.status, "exceeds_published");
  assert.match((await beam(layered({ ...silk, force_n: 5 }))).comparison.relation, /^within/);
  const dry = { ...nylon, exposure: "dry" };
  assert.match((await beam(layered(dry))).comparison.relation, /^within/);
  for (const q of [layered(dry, { exposure: "indoor" }), layered(nylon, { exposure: "dry" })]) {
    const result = await beam(q);
    assert.equal(result.comparison.relation, "check_conditions");
    assert.match(result.comparison.humidity, /damp/);
    assert.notEqual(!!result.strength.damp_low_mpa, !!result.core_strength.damp_low_mpa);
  }
});

test("finite rotation and fixed stroke use the actual skin modulus at the solved strain", async () => {
  const q = { grade: "Bambu PET-CF", axis: "xy", span_mm: 80, width_mm: 12, thickness_mm: 4,
    core: { grade: "Bambu PLA Silk", axis: "xy", thickness_mm: 3 } };
  const loaded = await beam({ ...q, force_n: 10 });
  assert.ok(Math.abs(loaded.nominal_skin_stress_mpa - 32.6) < .05);
  for (const r of [loaded, await beam({ ...q, travel_limit_mm: 8 })]) {
    const stresses = r.finite_rotation.bounds.map((b, i) => b.root_strain * [5050, 5590][i]);
    assert.ok(Math.abs(r.nominal_skin_stress_mpa - Math.max(...stresses)) < 1e-8);
    assert.ok(r.nominal_skin_stress_range_mpa[1] >= r.nominal_skin_stress_mpa - 1e-8);
    assert.equal(r.strength.root_stress_mpa, r.nominal_skin_stress_range_mpa[1]);
  }
  const weak = await beam({ ...q, core: { ...q.core, axis: "z" }, force_n: 22, travel_limit_mm: 25 });
  assert.equal(weak.strength.status, "below_published");
  assert.equal(weak.core_strength.status, "within_published_spread");
  assert.equal(weak.comparison.relation, "check_conditions");
});

test("engineering answer receipts retain humidity and missing bending evidence", async (t) => {
  const root = await scratch(t), file = path.join(root, "evidence.ndjson");
  await fs.writeFile(file, "");
  for (const [key, value] of Object.entries({ COUNTERPART_DESIGN_PASS: "question", COUNTERPART_PASS_STOCK: path.join(root, "stock.json") })) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = value;
  }
  const unknown = { ...nylon, grade: "Generic PE", force_n: 1 };
  for (const q of [nylon, layered(nylon), layered({ ...nylon, travel_limit_mm: undefined }),
    unknown, layered(unknown), layered(nylon, { grade: "Generic PE" })]) await beam(q);
  const records = (await fs.readFile(file, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(records.length, 6);
  for (const r of records.slice(0, 3)) assert.match(r.limits.join(" "), /damp.*humidity/);
  for (const r of records.slice(3)) assert.match(r.limits.join(" "), /No published bending strength/);
  assert.equal(records[4].output.strength.status, "unknown");
  assert.equal(records[5].output.core_strength.status, "unknown");
});

const site = { x_mm: 0, y_mm: 0, pole: "N", diameter_mm: 10, thickness_mm: 3 };
const layout = { gap_mm: .4, fixed: [site] };
function assembly(q) {
  const out = { ready: true, purpose: { ready: true, blocked: [], requirements: [], not_checked: [], connections: [{
    name: "lid", by: "magnet", between: ["base", "lid"], service_c: q.service_c, rated_c: q.rated_c, layout: q,
    support_mm: [[-20,-20],[20,-20],[20,20],[-20,20]], plane_mm: 0,
    seats: ["base", "lid"].map((host, i) => ({ body: "m" + i, host, facing: "N", access: "seam", method: "bond" })),
    demand: { gravity_n: [0,0,0], moment_nmm: [0,0], shock_n: 0, arm_mm: [0,0,5], moving: ["lid"] },
  }] } };
  resolveConnections(out);
  return out;
}

test("coupling and assembly use the lowest effective grade ceiling on either side", async () => {
  for (const [fields, allowed] of [
    [{ grade: "N52", service_c: 90 }, false], [{ grade: "N52", service_c: 60 }, true],
    [{ grade: "N42", service_c: 70 }, true], [{ service_c: 70 }, false],
    [{ grade: "N42H", service_c: 90, fixed: [{ ...site, grade: "N52" }] }, false],
    [{ grade: "N42H", service_c: 90, moving: [{ ...site, pole: "S", grade: "N52" }] }, false],
    [{ grade: "N42H", service_c: 90 }, true], [{ grade: "N42H", service_c: 90, rated_c: 85 }, false],
    [{ grade: "N52", service_c: 90, rated_c: 95 }, true],
  ]) {
    const q = { ...layout, ...fields }, result = await cadMaterials({ coupling: q });
    assert.equal(assembly(q).ready, allowed, JSON.stringify(fields));
    assert.equal(!result.outside_temperature_rating, allowed, JSON.stringify(fields));
    if (allowed) assert.ok(result.pull_n[0] > 0);
    else {
      assert.equal(result.pull_n, undefined);
      assert.match(result.limits.join(" "), /exceeds.*°C/);
    }
  }
});

test("a local pull reading must match service temperature and cannot override a grade limit", async () => {
  const pull = (temperature_c, service_c = 90, grade = "N52") => cadMaterials({ magnet: {
    diameter_mm: 10, thickness_mm: 3, grade, mate: "identical", clearance_mm: .4, service_c, load: { normal_n: 1 },
    test: { source: "bench", conditions: "aligned", temperature_c, points: [{ gap_mm: .4, readings_n: [10, 11] }] },
  } });
  for (const temp of [undefined, 20, 90]) {
    const r = await pull(temp);
    assert.equal(r.demand.result, "outside-temperature-rating");
    assert.equal(r.available_normal_n, undefined);
    if (temp !== 90) assert.notEqual(r.basis, "measured");
  }
  assert.equal((await pull(20, 55)).basis, "nominal-grade");
  const matched = await pull(55, 55);
  assert.equal(matched.basis, "measured");
  assert.equal(matched.demand.result, "within-estimate");
  assert.equal(matched.available_normal_n, 10);
});

const world = `
import tempfile, math
from pathlib import Path
from build123d import *
import numpy as np
import purpose
def look(bodies, spec):
    with tempfile.TemporaryDirectory() as d:
        step = Path(d) / 'use.step'
        for name, solid in bodies: solid.label = name
        export_step(Compound(children=[s for _, s in bodies]), str(step))
        return purpose.evaluate(step, purpose.compile_purpose(spec))[0]
def row(rows, name):
    return next(r for r in rows if r['requirement'].startswith(name))
def bracket(holes=True):
    b = Pos(0,-2,40)*Box(30,4,80) + Pos(0,-34,70)*Box(12,60,4) + Pos(0,-62,77)*Box(12,4,18)
    if holes:
        for x in (-9,9): b -= Pos(x,-2,8)*Rot(90,0,0)*Cylinder(2.25,20)
    return b
wall = lambda: Pos(0,10,0)*Box(800,20,900)
mount = {'for':'Panel support','modelled_on':'utility plate','material':'PLA','mounts':[{'body':'wall','by':'screw'}]}
def pull(grams=20, **loads):
    panel = Pos(0,-34,74)*Box(100,50,4)
    rows = look([('bracket',bracket()),('held:panel',panel),('world:wall',wall())],
                {**mount,'holds':[{'body':'panel','mass_g':grams}],**loads})
    return row(rows,'screws into')
`;

test("pressing 50 N on a 20 g panel 34 mm from the wall pulls about 107 N per screw", runtime, () => py(`${world}
result = pull(press_n=50)
# The 0.537 N gravity contribution alone misses 50 * 34 / (2 * 8) N.
assert result['fasteners'] == 2 and abs(result['pull_out_n'] - (0.537 + 50*34/16)) < .01, result
assert abs(result['gravity_pull_out_n'] - .537) < .001, result
assert 'pressing panel' in result['says'], result
`));

test("a diagonal jolt can pry harder about the lower edge than any single axis", runtime, () => py(`${world}
result = pull(100, jolt_g=10)
# Moment per g around the lower edge from the load and each prism of solid PLA.
back, holes = 30*4*80*1.24e-6, 2*math.pi*2.25**2*4*1.24e-6
shelf, lip = 12*60*4*1.24e-6, 12*4*14*1.24e-6
out = 34*.1 + 2*(back-holes) + 34*shelf + 62*lip
high = 74*.1 + 40*back - 8*holes + 70*shelf + 79*lip
expected = 9.81*(out + 10*math.hypot(out, high))/16
assert abs(result['pull_out_n'] - expected) < .02, (result, expected)
assert 'from the direction' in result['says'], result
`));

test("only a fastener that crosses the mounting face may enter the wall", runtime, () => py(`${world}
def mounted(name, metal, holes=False):
    return look([('bracket',bracket(holes)),('world:wall',wall()),('hardware:'+name,metal)],
                {**mount,'hardware':[{'body':name,'mass_g':float(metal.volume)*.0078}]})
def screw(x):
    return Pos(x,-5.5,8)*Rot(90,0,0)*Cylinder(4,3)+Pos(x,8,8)*Rot(90,0,0)*Cylinder(2,24)

weight = mounted('steel weight',Pos(20,-5,18)*Box(10,10,10))
assert row(weight,'screws into')['status'] == 'not_modelled', weight
for name in ('steel weight','M4 screw'):
    # Touching the side of the plate and extending into the wall beside it does not attach it.
    sunk = mounted(name,Pos(20,0,18)*Box(10,10,10))
    assert row(sunk,'screws into')['status'] == 'not_modelled', sunk
    assert row(sunk,'hardware '+name+' is outside world:wall')['status'] == 'fail', sunk
real = mounted('M4 screw',screw(9),True)
assert all(r['status'] == 'pass' for r in real), real
assert row(real,'screws into')['fasteners'] == 2, real
# Even hardware through the same aperture needs an explicit identity.
wrong = mounted('steel weight',screw(9),True)
assert row(wrong,'hardware steel weight is outside world:wall')['status'] == 'fail', wrong
`));

test("vehicle mounting surfaces override indoor-sounding mounts, keys and toys stay indoors", runtime, () => py(`
import purpose
for label, mount, load, moving in (
        ('Car door phone holder','door','phone',True), ('Car seat tablet mount','rail','tablet',True),
        ('Truck bed tool mount','floor','tool',True), ('Truck-bed tool mount','wall','tool',True),
        ('Car keys dish','counter','keys',False), ('Model car display stand','shelf','model',False),
        ('Toy car stand','table','car',False), ('Car key tray','wall','key',False),
        ('Wall hook to hang a bike','wall','bike',False)):
    result = purpose.compile_purpose({'for':label,'modelled_on':'holder','holds':[{'body':load,'mass_g':80}],
                                      'mounts':[{'body':mount,'by':'screw'}]})
    assert result['environment'] == ('vehicle' if moving else 'indoor'), (label, result)
    assert result['jolt_g'] == (1.5 if moving else 0), (label, result)
`));

test("a soft pad elsewhere does not make a PLA bearing bore compliant", runtime, () => py(`${world}
def check(material, fit=None, bore=21.4):
    block = Box(40,40,7) - Cylinder(bore/2,12)
    bearing = Cylinder(11,7) - Cylinder(4,12)
    hw = {'body':'bearing','mass_g':12}
    if fit: hw['fit'] = fit
    return look([('seat',block),('hardware:bearing',bearing)],
                {'for':'Bearing seat','modelled_on':'608 spinner','material':material,'hardware':[hw]})
for stock in ('PLA','PLA + TPU','PLA with flexible TPU pad','Flexible PLA'):
    assert row(check(stock),'hardware bearing fits')['status'] == 'not_modelled', stock
for rows in (check('TPU 85A'),check('PLA','press'),check('PLA + TPU','press'),check('PLA',bore=21.9)):
    assert all(r['status']=='pass' for r in rows), rows
`));

test("the contacting printed body determines bearing fit in a two-material project", runtime, () => py(`${world}
from project3mf import project_factory, export, export_parts
def in_project(materials):
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)/'seat'
        seat = Pos(0,0,3.5)*(Box(40,40,7) - Cylinder(10.7,12))
        pad = Pos(40,0,2)*Box(10,10,4)
        bearing = Pos(0,0,3.5)*(Cylinder(11,7)-Cylinder(4,12))
        seat.label, pad.label, bearing.label = 'Seat', 'Pad', 'hardware:bearing'
        project = project_factory({})(materials=materials)
        project.add_part(seat,name='Seat',filament=1)
        project.add_part(pad,name='Pad',filament=2)
        export(project,base,'solid')
        export_parts(project,base)
        spec = {'for':'Bearing seat','modelled_on':'608 spinner','material':'TPU','hardware':[{'body':'bearing','mass_g':12}]}
        step = Path(tmp)/'use.step'
        export_step(Compound(children=[seat,pad,bearing]), str(step))
        pieces,_ = purpose._pieces(import_step(str(base)+'.step'),base,purpose._materials(base,{}))
        return row(purpose.evaluate(step,purpose.compile_purpose(spec),pieces=pieces)[0],'hardware bearing fits')
assert in_project(['PLA','TPU 85A'])['status'] == 'not_modelled'
assert in_project(['TPU 85A','PLA'])['status'] == 'pass'
`));

const scans = `
import contextlib, io
import numpy as np, trimesh, manifold3d as mf
import scan_touchup as st, scan_measure as sm
def mesh(m):
    raw = m.to_mesh()
    return trimesh.Trimesh(np.asarray(raw.vert_properties)[:,:3], np.asarray(raw.tri_verts), process=False)
def cylinder(radius, height, top=None):
    return mf.Manifold.cylinder(height, radius, radius if top is None else top, 96)
def measure(m, **kwargs):
    with contextlib.redirect_stdout(io.StringIO()): return sm.measure_scan(m, picture=None, **kwargs)
`;

test("a Z7–8 ramp does not suppress the 11 mm cantilever at Z23", runtime, () => py(`${scans}
import manufacturability as mfg
def arm(ledge):
    # Extrude one L-shaped support with a 1-in-16 ramp under a separate ledge.
    profile = [(0,0),(10,0),(10,7),(26,8),(26,10),(10,10)]
    if ledge: profile += [(10,23),(21,23),(21,26),(10,26)]
    profile += [(10,28),(0,28)]
    part = mf.CrossSection([np.asarray(profile, float)]).extrude(20).rotate((90,0,0))
    return mfg.check_manufacturability(part,mesh(part),material='PLA')

assert [r['z_mm'] for r in arm(False)['regions']] == [7]
result = arm(True)
arms = [(r['z_mm'],r['max_span_mm']) for r in result['regions'] if r['kind']=='cantilever']
assert sorted(arms) == [(7,16),(23,11)], result
assert any('Z=23' in issue for issue in result['issues']), result
`));

test("the selected bridge angle, span and anchored fraction all describe the same scanlines", runtime, () => py(`${scans}
import manufacturability as mfg
room = np.array([[0,0],[20,0],[20,20],[0,20]],float)
outer = np.array([[-2,-2],[22,-2],[22,22],[-2,22]],float)
a, b = mfg._poly_edges([outer,room[::-1]])
r = mfg._best_bridge_scanlines([room],a,b)
# At 0 degrees the 25 horizontal chords are 20 mm long. Only 15 midpoints
# clear the side walls by >= 4 mm. The diagonal's higher fraction is irrelevant.
assert r['angle_deg'] == 0 and r['max_span_mm'] == 20 and abs(r['anchored_fraction'] - 15/25) < 1e-8, r
`));

test("separate missing faces of a 100 mm disc cannot become a bore, a real ring stays open", runtime, () => py(`${scans}
def repair(m):
    t = st.ScanTouchup(m,edge_mm=2)
    return trimesh.Trimesh(t.V,t.F,process=False), t.stats['holes_closed']
for h, radius in ((3,7),(6,7),(3,3)):
    # Remove the floor and all faces inside the circular patch on top.
    disc = mesh((cylinder(50,h)-cylinder(radius,h).translate((0,0,h-1))).refine_to_length(3))
    keep = (np.linalg.norm(disc.triangles_center[:,:2],axis=1)>radius+.001) & (disc.triangles_center[:,2]>.001)
    got, holes = repair(trimesh.Trimesh(disc.vertices,disc.faces[keep],process=False))
    assert holes == 2 and got.is_volume and got.euler_number == 2, (h,holes,got.euler_number)
    assert abs(got.volume/(np.pi*2500*h)-1) < .002, (h,got.volume)

ring = mesh((cylinder(45,25)-cylinder(38,50).translate((0,0,-10))).refine_to_length(3))
keep = ring.triangles_center[:,2] > .001
closed, holes = repair(trimesh.Trimesh(ring.vertices,ring.faces[keep],process=False))
assert holes == 1 and closed.is_volume and closed.euler_number == 0, (holes,closed)
assert abs(closed.volume - np.pi*(45**2-38**2)*25) < 80, closed.volume
`));

test("the cone on a 220 × 15 mm turntable is sampled at the restored heights", runtime, () => py(`${scans}
cone = mesh((cylinder(110,15)+cylinder(40,40,0).translate((0,0,15))).refine_to_length(5))
r = measure(cone,levels=3)
assert r['cut_mm'] == .5 and r['size_mm'][2] == 40
assert r['profile'] == [dict(z_mm=h,length_mm=80-2*h,depth_mm=80-2*h) for h in (10,20,30)], r['profile']
`));

test("a detached cube must be close to the plate and over its round footprint", runtime, () => py(`${scans}
table = mesh(cylinder(110,15).refine_to_length(6))
def on(x,y,gap):
    cube = mesh(mf.Manifold.cube((40,40,40),True).translate((x,y,15+gap+20)))
    return measure(trimesh.util.concatenate([table,cube]))
near = on(0,0,1)
assert near['size_mm'] == [40,40,40] and near['support_removed']['separate_piece'], near
for r in (on(0,0,80),on(105,105,1)):
    assert r['support_removed'] is None and max(r['size_mm']) > 200, r
`));

test("hinge minima round up, and the printed webs clear the bed as well as the back wall", runtime, () => py(`
import runpy
from pathlib import Path
box = runpy.run_path(str(Path(sys.argv[1])/'examples'/'hinged_box.py'))
for height, minimum in ((10,7.5),(30,16.6)):
    for too_short in (6,minimum-.1):
        box['P'].update(box_h=height,lid_h=too_short)
        try: box['build']()
        except ValueError as e: assert f'at least {minimum:.1f}' in str(e), e
        else: raise AssertionError((height,too_short))
    box['P'].update(lid_h=minimum)
    for body in box['build']().children:
        assert abs(body.bounding_box().min.Z) < .001, (height,body.bounding_box())
`));

test("final and persisted readiness agree on body blockers while a seated stack is accepted", async (t) => {
  const root = await scratch(t);
  let bodies;
  // Inject inspection results at the process boundary and exercise cad_run's
  // normal selection and receipt writer for every independent blocker.
  const system = {
    platform: "linux",
    run: async (_, args) => {
      if (args[0] === "venv") {
        const bin = path.join(root, "runtime", "bin");
        await fs.mkdir(bin, { recursive: true });
        await fs.writeFile(path.join(bin, "python"), "fixture");
      }
      if (args.includes("smoke")) return { stdout: JSON.stringify({ build123d: "0.13.0", watertight: true, manifold: true, step_valid: true, solid_count: 1 }) };
      if (args.includes("parameters")) return { stdout: "{}" };
      if (args.includes("build")) {
        const q = JSON.parse(await fs.readFile(args.at(-1), "utf8"));
        for (const ext of ["stl", "step"]) await fs.writeFile(path.join(q.output, q.name + "." + ext), ext);
      }
      if (args.includes("inspect")) return { stdout: JSON.stringify({
        ready: true, valid: true, purpose: { ready: true, blocked: [] }, bodies, solid_count: 2,
        checks: {}, renders: {}, bounds_mm: [[0,0,0],[5,5,5]],
      }) };
      return { stdout: "" };
    },
  };
  const engine = new CadEngine({ dataDir: root, outputRoots: [root], system });
  await engine.setup({ install: true });
  for (const [name, report, reason] of [
    ["below", { below_bed: [{ solid: "box" }] }, /below/],
    ["above", { above_bed: [{ solid: "lid", starts_mm_above_bed: 4 }] }, /floating/],
    ["severed", { severed: [{ body: "lid", solids: 2 }] }, /disconnected/],
    ["fused", { print_in_place: true, fused: [{ a: "lid", b: "box" }] }, /fuse/],
    ["stack", { above_bed: [{ solid: "lid", starts_mm_above_bed: 4, rests_on: "box" }] }],
    ["assembled", { print_in_place: false, fused: [{ a: "lid", b: "box" }] }],
  ]) {
    bodies = report;
    const result = await engine.run({ script: "P={}\ndef build(): pass", output_dir: root, name, final: true });
    const saved = JSON.parse(await fs.readFile(result.result_manifest, "utf8"));
    for (const receipt of [result, saved]) {
      assert.equal(receipt.final, !reason, name);
      assert.equal(receipt.ready, !reason, name);
      if (reason) assert.match(receipt.final_refused.join(" "), reason);
      else assert.equal(receipt.final_refused, undefined);
    }
  }
});

test("screw pull-out finds worst diagonal 3D shock on a four-fastener bolt group", runtime, () => py(`
import numpy as np, purpose
tri = np.array([
    [[-25, -25, 0], [25, -25, 0], [25, 25, 0]],
    [[-25, -25, 0], [25, 25, 0], [-25, 25, 0]],
], dtype=float)
p = {'normal': np.array([0., 0., -1.]), 'flat': 1.0, 'centroid': np.array([0., 0., 0.]), 'tri': tri}
points = [np.array([x, y, 0.]) for x in (-20., 20.) for y in (-20., 20.)]
g_info = {'area': 2500., 'centroid': np.array([0., 0., 0.]), 'normal': np.array([0., 0., -1.]),
          'tri': tri, 'flat': 1.0, 'bonds': [], 'static_mu': 0.4,
          'rim': np.array([[-25, -25], [25, -25], [25, 25], [-25, 25]], float)}
c = purpose._Contact(g_info, 'screw', [('mass', 1000.0, np.array([0., 0., 10.]))])
down = np.array([0., 0., -purpose.G])
u_diag = np.array([0.5, 0.5, 1.0]); u_diag /= np.linalg.norm(u_diag)
p_diag = purpose._pull_out(p, points, *c.weigh(down + 10.0 * purpose.G * u_diag))
_, p_worst = purpose._worst_screw_shock(p, points, c, down, 10.0)
assert p_worst is not None and p_worst >= p_diag - 1e-3, (p_worst, p_diag)
assert p_worst > 27.5, p_worst
`));

test("vehicle-mounted holders keep vehicle shock even when payload shares vehicle words", runtime, () => py(`
import purpose
cases = [
    ("Car door holder for car keys", [{"body": "car keys", "mass_g": 45}], [{"body": "door", "by": "screw"}], True),
    ("Car seat organizer for car charger", [{"body": "car charger", "mass_g": 80}], [{"body": "seat", "by": "screw"}], True),
    ("Holder mounted in car for car keys", [{"body": "car keys", "mass_g": 45}], [{"body": "wall", "by": "screw"}], True),
    ("Holder for car keys mounted in car", [{"body": "car keys", "mass_g": 45}], [{"body": "wall", "by": "screw"}], True),
    ("Holder for car keys mounted inside of my car", [{"body": "car keys", "mass_g": 45}], [{"body": "door", "by": "screw"}], True),
    ("Garage wall rack for bike frame", [{"body": "bike frame", "mass_g": 2000}], [{"body": "wall", "by": "screw"}], False),
    ("Rack on wall for bike frame", [{"body": "bike frame", "mass_g": 2000}], [{"body": "wall", "by": "screw"}], False),
    ("Desk tray for car keys", [{"body": "car keys", "mass_g": 45}], [{"body": "desk", "by": "rests"}], False),
    ("Display stand for toy car door", [{"body": "toy car door", "mass_g": 30}], [{"body": "shelf", "by": "rests"}], False),
]
for desc, holds, mounts, want in cases:
    result = purpose.compile_purpose({'for': desc, 'modelled_on': 'holder', 'holds': holds, 'mounts': mounts})
    assert result['environment'] == ('vehicle' if want else 'indoor'), (desc, result)
    assert result['jolt_g'] == (1.5 if want else 0), (desc, result)
`));
