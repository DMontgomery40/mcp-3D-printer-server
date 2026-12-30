// Third audit pass. Each case is an ordinary design that an earlier version
// got wrong. Expected values come from catalogues, data sheets, real slices or
// hand calculation, never from the engine.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { cadMaterials } from "../dist/cad/materials.js";
import { resolveConnections } from "../dist/cad/connection-checks.js";
import { fdmFlexuresForPrinter, fdmMulticolorForPrinter } from "../dist/design-guidance.js";
import { analyzeSlicedGcode } from "../dist/slicer/manufacturing-check.js";

const python = process.env.CAD_PYTHON ||
  (process.env.CAD_E2E_DATA_DIR ? path.join(process.env.CAD_E2E_DATA_DIR, "runtime", "bin", "python") : undefined);
const cadDir = fileURLToPath(new URL("../src/cad/", import.meta.url));
const runtime = { skip: !python && "set CAD_PYTHON to the pinned CAD runtime", timeout: 240000 };
const py = (code) => {
  const r = spawnSync(python, ["-I", "-B", "-c", `import sys\nsys.path.insert(0, sys.argv[1])\n${code}`, cadDir], { encoding: "utf8", timeout: 230000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
};

test("magnet pull on steel stays at or below the shop's published ratings", async () => {
  // supermagnete.de article pages, kg on a flat steel plate, read 29 December 2026.
  const listed = [[5, 3, "N42", .7], [6, 2, "N45", .74], [6, 3, "N45", .99], [8, 3, "N45", 1.5], [10, 2, "N42", 1.3],
    [10, 3, "N42", 1.8], [10, 5, "N42", 2.6], [15, 3, "N45", 3.2], [15, 5, "N42", 4.5], [20, 5, "N42", 6.4],
    [20, 10, "N42", 11], [30, 10, "N45", 20]];
  for (const [diameter_mm, thickness_mm, grade, kg] of listed) {
    const m = await cadMaterials({ magnet: { diameter_mm, thickness_mm, grade, mate: "steel", clearance_mm: 0 } });
    const ratio = m.available_normal_n / (kg * 9.80665);
    assert.ok(ratio <= 1.005 && ratio > .85, `${diameter_mm}x${thickness_mm} ${grade}: ${ratio.toFixed(3)} of the listed pull`);
    assert.ok(m.ideal_contact_n[0] > m.per_site_n[0]);
  }
});

test("heat weakens a named magnet grade, and plain N52 stops at 60 °C", async () => {
  // Arnold 151021 catalogue: Br falls 0.12 %/°C. Pull goes with Br squared.
  const pull = (service_c, grade = "N42") =>
    cadMaterials({ magnet: { diameter_mm: 10, thickness_mm: 3, grade, mate: "identical", clearance_mm: .4, service_c } });
  const cold = await pull(20), warm = await pull(70);
  assert.ok(Math.abs(warm.per_site_n[0] / cold.per_site_n[0] - .94 ** 2) < 1e-9);
  assert.equal(warm.per_site_n[1], cold.per_site_n[1]);
  assert.equal((await pull(70)).outside_temperature_rating, undefined);
  assert.equal((await pull(70, "N52")).outside_temperature_rating, true);
  assert.equal((await pull(55, "N52")).outside_temperature_rating, undefined);

  const joint = (service_c) => {
    const out = { ready: true, purpose: { ready: true, requirements: [], blocked: [], not_checked: [], connections: [{
      name: "lid", between: ["base", "lid"], by: "magnet", service_c,
      layout: { gap_mm: .4, fixed: [{ x_mm: 0, y_mm: 0, pole: "N", diameter_mm: 10, thickness_mm: 3, grade: "N52" }] },
      support_mm: [[-20, -20], [20, -20], [20, 20], [-20, 20]], plane_mm: 0,
      seats: ["base", "lid"].map((host, i) => ({ body: "m" + i, host, facing: "N", access: "seam", method: "bond" })),
      demand: { gravity_n: [0, 0, 0], moment_nmm: [0, 0], shock_n: 0, arm_mm: [0, 0, 5], moving: ["lid"] },
    }] } };
    resolveConnections(out);
    return out;
  };
  assert.equal(joint(70).ready, false);
  assert.match(joint(70).purpose.blocked.join(" "), /60 °C/);
  assert.equal(joint(40).ready, true);
});

test("an indoor nylon beam is judged with damp stiffness, not only oven-dried", async () => {
  const beam = (q) => cadMaterials({ beam: { axis: "xy", span_mm: 60, width_mm: 12, thickness_mm: 5, ...q } });
  // BASF Ultrafuse PA TDS V3.1: 445 MPa flexural, conditioned.
  // F L^3 / (3 E I) = 3*60^3/(3*445*125) = 3.88 mm.
  const pa = await beam({ grade: "Ultrafuse PA", force_n: 3, travel_limit_mm: 1.5 });
  assert.ok(Math.abs(pa.travel_mm[0] - 3.88) < .03, String(pa.travel_mm));
  assert.match(pa.comparison.relation, /^exceeds/);
  // Fiberon PA6-GF25 TDS: 4314 MPa dried, 1448 MPa soaked.
  const gf = await beam({ grade: "Polymaker Fiberon PA6-GF25", force_n: 10, travel_limit_mm: 3 });
  assert.equal(gf.comparison.relation, "depends_on_inputs");
  // Bambu publishes only dried PA6-CF, so a pass indoors is unproven.
  const cf = await beam({ grade: "Bambu PA6-CF", force_n: 10, travel_limit_mm: 3 });
  assert.equal(cf.comparison.relation, "check_conditions");
  assert.match(cf.comparison.humidity, /damp/);
  const dry = await beam({ grade: "Bambu PA6-CF", exposure: "dry", force_n: 10, travel_limit_mm: 3 });
  assert.match(dry.comparison.relation, /^within/);
});

test("a beam inside its travel limit still reports that it would break", async () => {
  // 45 N * 40 mm * 2.5 mm / (15*5^3/12 mm^4) = 28.8 MPa. Bambu PLA Silk TDS, Z: 21 ± 5 MPa.
  const q = { grade: "Bambu PLA Silk", axis: "z", span_mm: 40, width_mm: 15, thickness_mm: 5, travel_limit_mm: 8 };
  const over = await cadMaterials({ beam: { ...q, force_n: 45 } });
  assert.ok(Math.abs(over.strength.root_stress_mpa - 28.8) < .2);
  assert.equal(over.strength.status, "exceeds_published");
  assert.equal(over.comparison.relation, "check_conditions");
  assert.match(over.comparison.reason, /bending strength/);
  const under = await cadMaterials({ beam: { ...q, force_n: 5 } });
  assert.equal(under.strength.status, "below_published");
  assert.match(under.comparison.relation, /^within/);
  // The stress is still reported when the tip rotates a long way.
  const far = await cadMaterials({ beam: { ...q, span_mm: 80, thickness_mm: 3, force_n: 8, travel_limit_mm: 30 } });
  assert.ok(far.finite_rotation);
  assert.equal(far.strength.status, "exceeds_published");
});

test("a fibre-filled filament from another maker carries the abrasive warning", async () => {
  const r = await cadMaterials({ lookup: { grade: "3DXTech CarbonX CF-ABS", nozzle_mm: .2 } });
  assert.match((r.warnings ?? []).join(" "), /hardened.*0\.2 mm/s);
});

test("two-nozzle advice matches the printer it is for", () => {
  const text = (bambuModel) => {
    const ctx = { printerType: "bambu", bambuModel, slicerType: "bambustudio" };
    return fdmMulticolorForPrinter(ctx) + fdmFlexuresForPrinter(ctx);
  };
  assert.match(text("h2d"), /soft TPU from the external spool on the right nozzle/);
  assert.match(text("x2d"), /soft TPU on the left/);
  assert.match(text("x2d"), /200 mm\/s/);
  assert.match(text("h2c"), /six hotends/);
  assert.doesNotMatch(text("h2c") + text("x2d"), /external spool on the right nozzle/);
});

// --- Sliced toolpaths -------------------------------------------------------

const W = .42;
const head = ["; filament_type = PLA", "; nozzle_diameter = 0.4", "; layer_height = 0.2", "; line_width = 0.42", "G90", "M83"];
const line = (y, x0 = 0, x1 = 40) => [`G0 X${100 + x0} Y${(100 + y).toFixed(3)}`, `G1 X${100 + x1} Y${(100 + y).toFixed(3)} E${((x1 - x0) * .0333).toFixed(4)}`];
const layer = (n, ys, feature = "Outer wall") =>
  ["; CHANGE_LAYER", `; Z_HEIGHT: ${(n * .2).toFixed(1)}`, `G1 Z${(n * .2).toFixed(1)}`, `; FEATURE: ${feature}`, "; LINE_WIDTH: 0.42", "G1 F1800", ...ys.flatMap((y) => line(y))];
const rows = (from, count) => Array.from({ length: count }, (_, i) => from + i * W);
const check = (...parts) => analyzeSlicedGcode([...head, ...parts.flat()].join("\n"));
const codes = (r) => r.findings.map((f) => f.code);

test("the crown of a long horizontal hole is judged by its width, not its length", () => {
  // 40 mm paths closing a gap of about 2.5 mm, as at the top of a cable hole.
  const sides = [...rows(0, 12), ...rows(12 * W + 2.52, 12)];
  const r = check(layer(1, sides), layer(2, sides), layer(3, rows(0, 30)));
  assert.ok(!codes(r).includes("unsupported_external_bridge"), JSON.stringify(r.findings));
});

test("a real opening is reported at its own width", () => {
  const sides = [...rows(0, 12), ...rows(12 * W + 30, 12)];
  const across = ["; CHANGE_LAYER", "; Z_HEIGHT: 0.6", "G1 Z0.6", "; FEATURE: Bridge", "; LINE_WIDTH: 0.42", "G1 F1800"];
  for (let x = 0; x < 20; x += W) across.push(`G0 X${(100 + x).toFixed(3)} Y100`, `G1 X${(100 + x).toFixed(3)} Y${(100 + 24 * W + 30).toFixed(3)} E1.33`);
  const f = check(layer(1, sides), layer(2, sides), across).findings.find((x) => x.code === "unsupported_external_bridge");
  assert.ok(f && Math.abs(f.max_unsupported_span_mm - 30) < 1, JSON.stringify(f));
});

test("a ledge built from many walls hangs, but does not float", () => {
  const wall = rows(0, 12);
  const f = check(layer(1, wall), layer(2, wall), layer(3, rows(0, 21)));
  assert.notEqual(f.verdict, "refused", JSON.stringify(f.findings));
  const hang = f.findings.find((x) => x.code === "unsupported_external_bridge");
  // Nine extra lines of 0.42 mm hang 3.78 mm past the block.
  assert.ok(hang && Math.abs(hang.max_unsupported_span_mm - 3.78) < .15, JSON.stringify(hang));
  assert.match(hang.detail, /nothing on the far side/);
});

test("a print-in-place clearance of 0.3 mm does not hold up a floating block", () => {
  const wall = rows(0, 12);
  const r = check(layer(1, wall), layer(2, wall), layer(3, [...wall, ...rows(12 * W + .3, 3)]));
  assert.equal(r.verdict, "refused");
  assert.ok(codes(r).includes("floating_extrusion"));
});

test("a vase wall that steps out past its own line width is caught", () => {
  const vase = (degrees) => {
    const step = .2 * Math.tan(degrees * Math.PI / 180);
    const g = ["; CHANGE_LAYER", "G1 Z0.2", "; FEATURE: Outer wall", "; LINE_WIDTH: 0.42", "G1 F1800", "G0 X120 Y100"];
    for (let i = 1; i <= 120 * 8; i++) {
      if (i % 120 === 1) g.push("; CHANGE_LAYER");
      const a = i / 120 * 2 * Math.PI, r = 20 + step * i / 120;
      g.push(`G1 X${(100 + r * Math.cos(a)).toFixed(3)} Y${(100 + r * Math.sin(a)).toFixed(3)} Z${(.2 + .2 * i / 120).toFixed(4)} E0.0349`);
    }
    return check(g);
  };
  assert.equal(vase(45).verdict, "pass", JSON.stringify(vase(45).findings));
  const steep = vase(80);
  assert.equal(steep.verdict, "review_required");
  assert.match(steep.findings.map((f) => f.detail).join(" "), /vase wall steps out/);
});

// --- What use() shows -------------------------------------------------------

const world = `
import tempfile, math
from pathlib import Path
from build123d import *
import purpose
def look(bodies, spec):
    with tempfile.TemporaryDirectory() as d:
        step = Path(d) / 'use.step'
        for name, s in bodies: s.label = name
        export_step(Compound(children=[s for _, s in bodies]), str(step))
        return purpose.evaluate(step, purpose.compile_purpose(spec))[0]
def of(rows, text): return next(r for r in rows if text in r['requirement'])
def bad(rows): return [r for r in rows if r['status'] != 'pass']
desk = lambda: Pos(0,0,-10)*Box(800,800,20)
wall = lambda: Pos(0,10,0)*Box(800,20,900)
`;

test("a light everyday slice has to stand, not only a solid one", runtime, () => py(`${world}
base = Pos(0,0,12)*Box(110,110,24)+Pos(0,-40,120)*Box(24,14,240)+Pos(0,-12,236)*Box(24,70,8)
phones = Pos(0,8,247)*Box(160,24,14)+Pos(74,8,170)*Box(30,70,90)+Pos(-74,8,170)*Box(30,70,90)
rows = look([('stand',base),('held:headphones',phones),('world:desk',desk())],
  {'for':'Headphone stand for my desk','modelled_on':'Avantree HS102','material':'PLA',
   'holds':[{'body':'headphones','mass_g':280}],'mounts':[{'body':'desk','by':'rests'}]})
r = of(rows,'rests on desk')
# Two 0.42 mm walls and 15% infill put about 120 g here. The solid model weighs 463 g.
assert r['status'] == 'not_modelled' and r['light_print_mass_g'] < 160, r
# The same stand on a far wider base needs no weight at all.
wide = base + Pos(0,0,3)*Box(240,240,6)
rows = look([('stand',wide),('held:headphones',phones),('world:desk',desk())],
  {'for':'Headphone stand for my desk','modelled_on':'Avantree HS102','material':'PLA',
   'holds':[{'body':'headphones','mass_g':280}],'mounts':[{'body':'desk','by':'rests'}]})
assert of(rows,'rests on desk')['status'] == 'pass', rows
`));

test("screws need a hole, and the row gives the pull on the worst one", runtime, () => py(`${world}
def hook(holes):
    b = Pos(0,-2,40)*Box(30,4,80)+Pos(0,-34,70)*Box(12,60,4)+Pos(0,-62,77)*Box(12,4,18)
    for x in (-9,9):
        if holes: b -= Pos(x,-2,8)*Rot(90,0,0)*Cylinder(2.25,20)
    return b
def screw(x): return Pos(x,-5.5,8)*Rot(90,0,0)*Cylinder(4,3)+Pos(x,8,8)*Rot(90,0,0)*Cylinder(2,24)
bag = Pos(0,-34,77)*Box(200,40,10)+Pos(60,-34,-126)*Box(80,40,400)+Pos(-60,-34,-126)*Box(80,40,400)
spec = {'for':'Wall hook for a backpack','modelled_on':'Hafele coat hook','material':'PLA',
  'holds':[{'body':'backpack','mass_g':8000}],'mounts':[{'body':'wall','by':'screw'}]}
r = of(look([('hook',hook(False)),('held:backpack',bag),('world:wall',wall())], spec), 'screws into wall')
assert r['status'] == 'not_modelled', r
spec['hardware'] = [{'body':'screw a','mass_g':2.5},{'body':'screw b','mass_g':2.5}]
rows = look([('hook',hook(True)),('held:backpack',bag),('world:wall',wall()),('hardware:screw a',screw(-9)),('hardware:screw b',screw(9))], spec)
r = of(rows, 'screws into wall')
# Moments about the bottom edge: 78.5 N * 34 mm / 8 mm / 2 screws = 167 N.
assert not bad(rows) and abs(r['gravity_pull_out_n'] - 167) < 1, rows
# The default press acts towards the wall, about 120 mm below the pivot.
assert 'pressing backpack' in r['pull_out_case'] and abs(r['pull_out_n'] - (167 + 1.5*120/16)) < 1, r
`));

test("objects inside a wall and brutal press fits are refused, ordinary ones are not", runtime, () => py(`${world}
shelf = Pos(0,-3,-45)*Box(110,6,90)+Pos(0,-45,-3)*Box(110,90,6)
for x in (-35,35): shelf -= Pos(x,-3,-60)*Rot(90,0,0)*Cylinder(2.25,30)
pot = Pos(0,-45,55)*Cylinder(60,110)   # 60 mm radius, 45 mm from the wall
rows = look([('shelf',shelf),('held:pot',pot),('world:wall',wall())],
  {'for':'Wall shelf for a plant pot','modelled_on':'IKEA wall shelf','material':'PETG',
   'holds':[{'body':'pot','mass_g':900}],'mounts':[{'body':'wall','by':'screw'}]})
assert any(r['status'] == 'fail' and 'inside' in r['says'] for r in rows), rows
def spinner(bore):
    b = Pos(0,0,3.5)*Cylinder(18,7)
    b -= Pos(0,0,3.5)*Cylinder(bore/2,20)
    return look([('body',b),('hardware:bearing',Pos(0,0,3.5)*(Cylinder(11,7)-Cylinder(4,7)))],
      {'for':'Fidget spinner body with a 608 bearing pressed into the middle','modelled_on':'Classic 608 spinner','material':'PLA','hardware':[{'body':'bearing','mass_g':12}]})
assert bad(spinner(21.2)), 'a 22 mm bearing does not press into a 21.2 mm PLA bore'
assert not bad(spinner(21.9)), spinner(21.9)
`));

test("a key dish and a model-car stand are furniture, not vehicle parts", runtime, () => py(`
import purpose
def kinds(what, body, mount):
    return purpose.compile_purpose({'for':what,'modelled_on':'IKEA tray','material':'PLA','holds':[{'body':body,'mass_g':80}],'mounts':[{'body':mount,'by':'rests'}]})['classes']
assert 'vehicle' not in kinds('Key dish and holder for car keys by the front door','keys','counter')
assert 'vehicle' not in kinds('Display stand for a model car on a bookshelf','model','shelf')
assert 'vehicle' in kinds('Phone holder for the car dashboard','phone','dashboard')
`));

test("shallow slopes, round holes and small rooms get the right overhang answer", runtime, () => py(`
import tempfile, math
from build123d import *
import geometry, manufacturability as M
def regions(shape):
    with tempfile.TemporaryDirectory() as d:
        f = d + '/a.stl'; export_stl(shape, f); m = geometry.mesh(f)
        return M.check_manufacturability(geometry.manifold(m), m, material='PLA')
def arm(deg, L=40):
    d = L*math.tan(math.radians(deg))
    return extrude(Plane.XZ*Polygon((0,0),(10,0),(10,30),(10+L,30+d),(10+L,34+d),(0,34),align=None),20)
for deg in (0,2,5,10): assert regions(arm(deg))['issues'], deg
assert not regions(arm(45))['issues']
for a in (12,20):
    r = regions(Pos(0,0,12.5)*Box(a+4,a+4,25)-Pos(0,0,12.5)*Box(a,a,21))['regions']
    assert r and abs(max(x['max_span_mm'] for x in r) - a) < .6, (a, r)
assert not regions(Pos(0,0,10)*Box(20,60,20)-Pos(0,0,10)*Rot(90,0,0)*Cylinder(5,80))['issues']
`));

test("cookbook parts still work after their sizes change", runtime, () => py(`
import runpy
from pathlib import Path
from build123d import *
R = Path(sys.argv[1]) / 'examples'
load = lambda n: runpy.run_path(str(R / (n + '.py')))
# The capo's spring keeps its length when it bends, so both poses hold the same plastic.
capo, vol = load('trigger_capo'), {}
for pose in ('plate','assembled'):
    capo['P']['pose'] = pose; vol[pose] = sorted(s.volume for s in capo['build']().solids())[-2:]
assert all(abs(a-b)/a < 1e-3 for a,b in zip(*vol.values())), vol
# A closed lid may not overlap the box.
box = load('hinged_box')
for bh,lh in ((14,6),(24,12)):
    box['P'].update(box_h=bh, lid_h=lh); a,b = box['build']().children; z = (bh+lh)/2
    x = a & (Pos(0,0,z)*Rot(0,180,0)*Pos(0,0,-z)*b)
    assert not x or sum(s.volume for s in x.solids()) < .01, (bh,lh)
box['P'].update(box_h=30, lid_h=6)
try: box['build']()
except ValueError: pass
else: raise AssertionError('a lid web that hits the box wall has to be refused')
`));

test("slender and multi-plate parts get a displacement answer",
  { skip: !process.env.CAD_E2E_DATA_DIR && "set CAD_E2E_DATA_DIR to an installed, verified CAD runtime", timeout: 300000 }, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cad-pass3-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const c = new Client({ name: "cad-pass3", version: "1" });
    t.after(() => c.close());
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], cwd: dir, stderr: "ignore",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MCP_TRANSPORT: "stdio", BAMBU_MODEL: "", TEMP_DIR: dir, CAD_DATA_DIR: process.env.CAD_E2E_DATA_DIR } }));
    const structural = (body, point, force, limit) => `"structural":{"body":"${body}","print_to_use_deg":[0,0,0],
 "material":{"name":"PLA","modulus_mpa":2000,"modulus_range_mpa":[1800,2200],"poisson_ratio":0.35,"poisson_range":[0.35,0.35],"modulus_basis":"dense","source":"test"},
 "temperature":{"service_c":23,"modulus_valid_c":[10,40]},"infill_percent":100,
 "supports":[{"name":"End","normal":[-1,0,0],"constrain":"all","can_pull":True}],
 "loads":[{"name":"Tip","normal":[1,0,0],"point_mm":${point},"force_n":[0,0,${force}]}],"max_displacement_mm":${limit}}`;
    const scripts = {
      bar: `from build123d import *
P={"L":120.0}
PURPOSE={"for":"A flat bar that must not sag more than 4 mm","modelled_on":"Printed cantilever","material":"PLA",${structural("bar", "[120,0,1.5]", -.3, 4)}}
def build(): return Pos(P["L"]/2,0,1.5)*Box(P["L"],15,3)
`,
      plates: `from build123d import Box, Compound, Pos
P={"plates":2}
PURPOSE={"for":"A displacement sample on its own plate","modelled_on":"A rectangular coupon",${structural("Bar", "[80,5,4]", -2, 1)}}
def build():
    project=project_3mf(materials=["PLA"])
    project.add_part(Pos(120,50,5)*Box(60,60,10),name="Base",filament=1,plate=1)
    project.add_part(Pos(40,5,4)*Box(80,10,8),name="Bar",filament=1,plate=P["plates"])
    return project
def use():
    a=Pos(120,50,5)*Box(60,60,10); a.label="Base"
    b=Pos(40,5,4)*Box(80,10,8); b.label="Bar"
    return Compound(children=[a,b])
` };
    // F L^3 / (3 E I): 0.3*120^3/(3*2000*33.75) = 2.56 mm, and 2*80^3/(3*2000*426.7) = 0.40 mm.
    for (const [name, sag] of [["bar", 2.56], ["plates", .4]]) {
      await fs.mkdir(path.join(dir, name));
      const s = (await c.callTool({ name: "cad_run", arguments: { script: scripts[name], name, output_dir: path.join(dir, name), final: true } }, undefined, { timeout: 280000 })).structuredContent;
      assert.equal(s?.ready, true, JSON.stringify(s?.purpose?.blocked ?? s)?.slice(0, 800));
      const [, lo, hi] = /movement ([\d.]+) to ([\d.]+) mm/.exec(s.purpose.requirements.find((r) => r.requirement === "static displacement").says).map(Number);
      assert.ok(lo < sag * 1.03 && hi > sag * .97, `${name}: ${lo}-${hi} mm, hand calculation ${sag}`);
    }
  });
