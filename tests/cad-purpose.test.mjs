// What a design is for, evaluated on the design as it is used (scan-to-make #608). The council of 2026-11-11 found
// the engine verified only what the designer wrote down: a phone holder square to the cabin on a 30 mm taped strip
// passed. Needs a Python with the pinned CAD runtime: CAD_PYTHON, or CAD_E2E_DATA_DIR/runtime/bin/python.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("../src/cad/worker.py", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/cad-purpose/", import.meta.url));
const python =
  process.env.CAD_PYTHON ??
  (process.env.CAD_E2E_DATA_DIR ? path.join(process.env.CAD_E2E_DATA_DIR, "runtime", "bin", "python") : undefined);
const runtime = {
  skip:
    !python || spawnSync(python, ["-I", "-c", "import build123d"], { timeout: 60000 }).status !== 0
      ? "set CAD_PYTHON (or CAD_E2E_DATA_DIR) to a Python with the pinned CAD runtime"
      : false,
  timeout: 300000,
};

test("contact on a curved strip clips the facet footprint separately for each reach", runtime, () => {
  const result = spawnSync(python, ["-I", "-B", "-c", `
import sys
sys.path.insert(0, sys.argv[1])
import numpy as np
import trimesh
from purpose import _patch
# tangent strip at x=0..1, then adjacent faces differ by less than 1e-5 rad.
x = np.r_[-1., np.arange(1.,401.)]
z = 4.5e-6 * np.maximum(x-1,0) * x
v = [[a,b,c] for a,h in zip(x,z) for b,c in [(0,h),(1,h),(1,-1),(0,-1)]]
f = [[0,1,2],[0,2,3]]
for i in range(0,len(v)-4,4):
    for j in range(4):
        a,b = i+j,i+(j+1)%4
        f.extend([[a,a+4,b],[b,a+4,b+4]])
n = len(v)-4
f.extend([[n,n+2,n+1],[n,n+3,n+2]])
surface = trimesh.Trimesh(v,f,process=False)
part = trimesh.creation.box([401,1,1]).apply_translation([199.5,0.5,0.5])
assert surface.is_volume and part.is_volume
for reach, expected in [(0.05, 106.91005), (0.2, 212.31859), (0.5, 334.83350), (0.05, 106.91005)]:
    area = _patch([part], surface, reach)['area']
    assert abs(area - expected) < 1e-6, (reach, area)
`, path.dirname(worker)], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
});

test("exact mesh proximity handles degenerate faces, transforms and sub-tolerance pose ranking", runtime, () => {
  const result = spawnSync(python, ["-I", "-B", "-c", `
import sys
sys.path.insert(0, sys.argv[1])
import numpy as np
import trimesh
from geometry import _tri_dist_sq, fast_closest_distance, fast_max_distance

a, b, c = [0,0,0], [1,0,0], [2,0,0]
dist = _tri_dist_sq([[a,a,b],[a,b,c],[a,a,a]], [[0.5,0.1,0]] * 3)
np.testing.assert_allclose(dist, [0.01, 0.01, 0.26], atol=1e-15)
rng_rot = np.random.default_rng(917)
base_tri = np.array([[0., 0., 0.], [10., 0., 0.], [20., 0., 0.]])
base_pt = np.array([10., 0.1, 0.])
rot_tris, rot_pts = [], []
for _ in range(200):
    q, _ = np.linalg.qr(rng_rot.normal(size=(3, 3)))
    shift = rng_rot.uniform(-50., 50., 3)
    rot_tris.append(base_tri @ q.T + shift)
    rot_pts.append(base_pt @ q.T + shift)
np.testing.assert_allclose(_tri_dist_sq(rot_tris, rot_pts), 0.01, rtol=0, atol=1e-12)
cube = trimesh.creation.box([2,2,2])
assert fast_closest_distance(cube, [[0,0,0]])[0] == 1.
cube.apply_translation([5,0,0])
assert fast_closest_distance(cube, [[0,0,0]])[0] == 4.
pts = [[3.99,1,1],[3.985,0,0]]
assert abs(fast_max_distance(cube, pts, floor=0.020) - 0.015) < 1e-14
sphere = trimesh.creation.icosphere(subdivisions=2)
points = np.random.default_rng(917).uniform(-1.5, 1.5, (300,3))
ref = trimesh.proximity.closest_point_naive(sphere, points)[1]
np.testing.assert_allclose(fast_closest_distance(sphere, points), ref, rtol=0, atol=1e-12)
assert abs(fast_max_distance(sphere, points) - max(ref)) < 1e-12
`, path.dirname(worker)], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
});

function inspect(fixture, mode = "solid", extra = {}, parameters = {}, edit = undefined, afterBuild = undefined) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-purpose-"));
  try {
    fs.writeFileSync(path.join(dir, "p.json"), JSON.stringify(parameters));
    const request = path.join(dir, "request.json");
    let script = path.resolve(fixtures, fixture);
    if (edit) {
      const source = fs.readFileSync(script, "utf8"), edited = edit(source);
      assert.notEqual(edited, source, "the edit changes the fixture");
      script = path.join(dir, "edited.py");
      fs.writeFileSync(script, edited);
    }
    fs.writeFileSync(request, JSON.stringify({ output: dir, name: "part", script, parameters: path.join(dir, "p.json"), mode, ...extra }));
    // Mirror CadEngine's merge so $param references resolve to the same
    // value in build(), use() and the independent purpose inspector.
    for (const step of ["parameters", "build", "inspect"]) {
      const r = spawnSync(python, ["-I", "-B", worker, step, request], { encoding: "utf8", timeout: 240000 });
      assert.equal(r.status, 0, r.stderr);
      if (step === "parameters") fs.writeFileSync(path.join(dir, "p.json"), r.stdout);
      if (step === "build") afterBuild?.(dir);
      if (step === "inspect") {
        const result = JSON.parse(r.stdout);
        result.useRendered = !!result.renders.use && fs.existsSync(result.renders.use);
        result.files = fs.readdirSync(dir);
        return result;
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const find = (result, prefix) => result.purpose.requirements.find((r) => r.requirement.startsWith(prefix));

test("round 7b's holder, square to the cabin on a taped strip, is not ready: it does not face the driver", runtime, () => {
  const r = inspect("strip_square.py");
  assert.equal(r.valid, true);
  assert.equal(r.ready, false);
  assert.deepEqual(r.purpose.classes, ["holder", "vehicle", "screen"]);
  assert.equal(r.purpose.jolt_g, 1.5, "a vehicle takes jolts whatever the designer lists");
  const faces = find(r, "faces user");
  assert.equal(faces.status, "fail");
  assert.ok(faces.angle_deg > 30, String(faces.angle_deg));
  // what blocks it reads as the next step, not a verdict (cad_run's next quotes it)
  assert.ok(r.purpose.blocked.some((b) => /^Turn the phone toward the user: its face is \d+ deg off/.test(b)), r.purpose.blocked.join(" | "));
  assert.ok(r.purpose.loads.length >= 8, "gravity, six jolts and a press");
  assert.ok(r.useRendered);
});

test("a broad taped pad with the cradle aimed at the driver is ready, its tape loads computed from the geometry", runtime, () => {
  const r = inspect("ball_aimed.py");
  assert.equal(r.ready, true, JSON.stringify(r.purpose.blocked));
  assert.ok(find(r, "faces user").angle_deg < 10);
  const sustained = find(r, "tape on dash, sustained");
  assert.equal(sustained.status, "pass");
  assert.match(sustained.says, /kPa/);
  assert.ok(r.purpose.loads[0].moment_nm > 0, "the phone's weight out from the pad is a moment at the tape");
  assert.ok(r.checked.some((c) => c.startsWith("what PURPOSE says")));
});

test("a stand that tips when its phone is pressed is not ready", runtime, () => {
  const r = inspect("tall_stand.py");
  assert.equal(r.ready, false);
  const rests = find(r, "rests on desk");
  assert.equal(rests.status, "fail");
  assert.match(rests.says, /reaches or crosses a tipping edge/);
  assert.match(r.purpose.blocked[0], /^Widen or lengthen the base under the load/);
});

test("a mount the purpose names but use() never models blocks ready as not modelled", runtime, () => {
  const r = inspect("no_world.py");
  assert.equal(r.ready, false);
  assert.equal(find(r, "mounts desk").status, "not_modelled");
  assert.deepEqual(r.purpose.blocked, ["Model the desk as world:desk in use(): a solid slab where it really is, touching the part where it is taped, so the tape mount can be checked."]);
});

test("a solid design with no PURPOSE is not ready; one that holds nothing needs no use()", runtime, () => {
  const none = inspect("plain_box.py");
  assert.equal(none.ready, false);
  assert.equal(none.purpose.declared, false);
  assert.match(none.purpose.blocked[0], /^Add PURPOSE = \{"for": \.\.\., "modelled_on": \.\.\.\} beside P/);
  const pot = inspect("plain_purpose.py");
  assert.equal(pot.ready, true, JSON.stringify(pot.purpose.blocked));
  assert.equal(pot.useRendered, false);
});

test("a use() that raises keeps the export and blocks ready with what to fix", runtime, () => {
  const r = inspect("use_raises.py");
  assert.equal(r.valid, true);
  assert.equal(r.ready, false);
  assert.match(r.purpose.blocked[0], /^Fix use\(\) \(it raised NameError/);
});

test("use() must show the part build() exports, not another one", runtime, () => {
  const r = inspect("use_not_built.py");
  assert.equal(r.ready, false);
  assert.equal(find(r, "use is the built part").status, "fail");
  assert.match(r.purpose.blocked.join(" "), /^Build the part in use\(\) from build\(\)/);
});

test("a use() part with the built part's volume but another shape is not the built part", runtime, () => {
  // A 100 x 100 x 0.36 mm pad and the 30 x 30 x 4 mm strip build() exports are both 3600 mm^3.
  const r = inspect("use_same_volume.py");
  assert.equal(r.ready, false);
  assert.equal(find(r, "use is the built part").status, "fail");
  assert.match(r.purpose.blocked.join(" "), /Build the part in use\(\) from build\(\)[^.]*its shape is not the shape build\(\) exports/);
});

test("an installed STEP may turn the plate, but cannot move a mounting hole relative to its edges", runtime, () => {
  // A 2 mm move of the bore retains the volume, area, and bounds. It
  // fits within 3% of the diagonal, even though a screw no longer fits.
  const [moved, original] = [2, 0].map(offset => inspect("use_moved_bore.py", "solid", {}, { offset }));
  assert.equal(moved.ready, false);
  assert.equal(find(moved, "use is the built part").status, "fail");
  assert.equal(original.ready, true, JSON.stringify(original.purpose.blocked));
});

test("a held body inside the part does not sit on it; one resting on its face does", runtime, () => {
  const inside = inspect("held_inside.py");
  assert.equal(inside.ready, false);
  assert.equal(find(inside, "holds phone").status, "pass", "it touches the part");
  assert.equal(find(inside, "held phone is outside the part").status, "fail");
  assert.match(inside.purpose.blocked.join(" "), /Move held:phone out of the part in use\(\)/);
  const touching = inspect("held_touching.py");
  assert.equal(find(touching, "holds phone").status, "pass");
  assert.equal(find(touching, "held phone is outside the part"), undefined, "real contact adds no failure");
});

test("a thin held body buried whole inside the part does not sit on it, however thin its overlap", runtime, () => {
  // A 0.3 mm photo centred in a 20 mm slab: its overlap's average depth is 0.3 mm, but all of it is inside the part.
  const r = inspect("held_buried.py");
  assert.equal(r.ready, false);
  assert.equal(find(r, "held photo is outside the part").status, "fail");
  assert.match(r.purpose.blocked.join(" "), /Move held:photo out of the part in use\(\)/);
});

test("a base partly over a desk's edge touches it, with the patch the size of the overlap; a floating one does not", runtime, () => {
  // 100 x 60 mm, 30 mm over the edge: its bottom face is two triangles, each with a corner off the desk.
  const on = inspect("overhang_base.py");
  const mount = find(on, "mounts desk");
  assert.equal(mount.status, "pass", mount.says);
  const area = Number(/^(\d+) mm\^2/.exec(mount.says)[1]);
  assert.ok(Math.abs(area - 4200) <= 420, `${area} mm^2 of a 4200 mm^2 overlap`);
  const off = inspect("floating_base.py");
  assert.equal(find(off, "mounts desk").status, "not_modelled");
  assert.match(find(off, "mounts desk").says, /does not touch world:desk/);
});

test("a base across a narrow shelf touches it with no corner on it; a huge base stays cheap; a floating one does not touch", runtime, () => {
  const area = mount => Number(/^(\d+) mm\^2/.exec(mount.says)[1]);
  // 100 x 60 mm centred across a 300 x 20 mm shelf: 2000 mm^2 on it, and none of the base's corners.
  const across = find(inspect("shelf_base.py"), "mounts shelf");
  assert.equal(across.status, "pass", across.says);
  assert.ok(Math.abs(area(across) - 2000) <= 200, `${area(across)} mm^2 of a 2000 mm^2 overlap`);
  // 2000 x 2000 mm on the same shelf: 6000 mm^2, split only where the shelf is.
  const started = Date.now();
  const huge = find(inspect("shelf_huge_base.py"), "mounts shelf");
  assert.equal(huge.status, "pass", huge.says);
  assert.ok(Math.abs(area(huge) - 6000) <= 600, `${area(huge)} mm^2 of a 6000 mm^2 overlap`);
  assert.ok(Date.now() - started < 120_000, `${Date.now() - started} ms`);
  const off = find(inspect("shelf_floating.py"), "mounts shelf");
  assert.equal(off.status, "not_modelled");
});

const status = (r, prefix) => find(r, prefix)?.status;
const peak = (r, kase) => r.purpose.loads.find((l) => l.case === kase).peak_tension_kpa;

test("tape that cannot carry the load is refused, with the stress computed from the geometry", runtime, () => {
  const r = inspect("tape_overload.py");
  assert.equal(r.ready, false);
  assert.equal(status(r, "tape on wall, sustained"), "fail");
  assert.ok(peak(r, "gravity") > 30, String(peak(r, "gravity")));
  assert.match(r.purpose.blocked.join(" "), /Spread the tape over at least/);
});

test("the 30 mm strip puts more tension on its tape than the 60 mm pad does, under the same phone", runtime, () => {
  const strip = inspect("strip_square.py"), pad = inspect("ball_aimed.py");
  assert.ok(peak(strip, "gravity") > peak(pad, "gravity"), `${peak(strip, "gravity")} vs ${peak(pad, "gravity")}`);
  const worst = (r) => Math.max(...r.purpose.loads.map((l) => l.peak_tension_kpa));
  assert.ok(worst(strip) > worst(pad), `${worst(strip)} vs ${worst(pad)}`);
});

test("tape whose contact is not one flat patch fails closed", runtime, () => {
  const r = inspect("tape_curved.py");
  assert.equal(r.ready, false);
  assert.match(r.purpose.blocked.join(" "), /Model the taped contact as one flat patch per mount, on a flat world body/);
});

test("a mount declared 'other' that carries a held body blocks ready", runtime, () => {
  const r = inspect("other_kind.py");
  assert.equal(r.ready, false);
  assert.match(r.purpose.blocked.join(" "), /pick the nearest real kind: tape, rests, screw, clamp or hook/);
});

test("a mix of mount kinds still checks its tape", runtime, () => {
  const r = inspect("mixed_tape.py");
  assert.ok(find(r, "tape on wall"), JSON.stringify(r.purpose.requirements.map((q) => q.requirement)));
  assert.match(find(r, "tape on wall").says, /kPa/);
});

test("the designer's numbers have floors: a held mass, a press, a facing allowance", runtime, () => {
  const r = inspect("floors.py");
  assert.equal(r.ready, false);
  assert.match(r.purpose.blocked.join(" "), /phone in PURPOSE\["holds"\] needs its real mass/);
  assert.equal(r.purpose.press_n, 1.5);
  assert.equal(r.purpose.within_deg, 25);
});

test("a light, bulky real object passes the held-mass check: a paper-towel roll at about 0.094 g/cm3", runtime, () => {
  const r = inspect("towel_roll.py");
  assert.equal(find(r, "held roll size and mass"), undefined, JSON.stringify(r.purpose.blocked));
  assert.equal(r.ready, true, JSON.stringify(r.purpose.blocked));
});

test("a held body far larger than the object it stands for is refused", runtime, () => {
  const r = inspect("oversized_held.py");
  assert.equal(r.ready, false);
  assert.match(r.purpose.blocked.join(" "), /Model the keys at its real size and mass: 80 g in the 27000\.0 cm\^3 held:keys/);
});

test("a held object whose mass does not fit its size is refused", runtime, () => {
  const r = inspect("dense_held.py");
  assert.equal(r.ready, false);
  assert.match(r.purpose.blocked.join(" "), /Model the keys at its real size and mass/);
});

test("a world surface shaped to the part is not a surface: tape and rests need a real slab", runtime, () => {
  const r = inspect("shaped_world.py");
  assert.equal(r.ready, false);
  assert.match(r.purpose.blocked.join(" "), /Model the cabinet as one slab where it really is, not a block shaped to the part/);
});

test("the product class reads modelled_on and the body names too, not for alone", runtime, () => {
  const classes = (purpose) => {
    const r = spawnSync(python, ["-I", "-c", `import sys, json; sys.path.insert(0, ${JSON.stringify(path.dirname(worker))}); from purpose import compile_purpose; print(json.dumps(compile_purpose(json.loads(sys.argv[1]))["classes"]))`, JSON.stringify(purpose)], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  // "for" alone names none of these; the bought product and the bodies do
  assert.deepEqual(classes({ for: "something to keep my maps in view while I drive", modelled_on: "iOttie dash mount",
    holds: [{ body: "phone", mass_g: 200 }], mounts: [{ body: "dashboard", by: "tape" }] }), ["holder", "vehicle", "screen"]);
  assert.deepEqual(classes({ for: "a small pot for a succulent", modelled_on: "a terracotta cactus pot" }), []);
});

test("mesh mode evaluates no purpose and never calls use()", runtime, () => {
  const r = inspect("mesh_use.py", "mesh");
  assert.equal(r.purpose, undefined);
  assert.equal(r.ready, undefined);
  assert.ok(!r.files.some((f) => /\.use\.(step|error)$/.test(f)), r.files.join(", "));
});

test("a check run evaluates no purpose: a fit reference is not the design", runtime, () => {
  const r = inspect("strip_square.py", "solid", { role: "check" });
  assert.equal(r.purpose, undefined);
  assert.equal(r.ready, undefined);
});

test("P3-1: a local deep penetration is not diluted by a wide shallow contact", runtime, () => {
  // 56 x 56 mm face sunk 0.4 mm plus a 4 x 4 mm post 6 mm deep averages 0.418 mm, yet penetrates 6 mm.
  const r = inspect("held_post_sink.py");
  assert.equal(r.ready, false);
  const outside = find(r, "held meter is outside the part");
  assert.ok(outside, JSON.stringify(r.purpose.requirements));
  assert.equal(outside.status, "fail");
  assert.match(outside.says, /about 6\.0 mm deep/);
});

test("P3-2: a mirrored chiral part is rejected; the same chiral part rotated properly passes", runtime, () => {
  const mirrored = inspect("use_mirrored_chiral.py");
  assert.equal(mirrored.ready, false);
  const check = find(mirrored, "use is the built part");
  assert.ok(check, JSON.stringify(mirrored.purpose.requirements));
  assert.equal(check.status, "fail");
  assert.match(check.says, /mirror image/);
  assert.match(mirrored.purpose.blocked.join(" "), /do not mirror it/);

  const rotated = inspect("use_rotated_chiral.py");
  assert.equal(find(rotated, "use is the built part"), undefined, JSON.stringify(rotated.purpose.blocked));
  assert.equal(rotated.ready, true, JSON.stringify(rotated.purpose.blocked));
});

test("P3-3: multi-solid parts may move independently in use(), while swapping a chiral pair for duplicates fails", runtime, () => {
  const spaced = inspect("use_multisolid_spaced.py");
  assert.equal(find(spaced, "use is the built part"), undefined, JSON.stringify(spaced.purpose.blocked));
  assert.equal(spaced.ready, true, JSON.stringify(spaced.purpose.blocked));

  const swapped = inspect("use_multisolid_mirrored_pair.py");
  assert.equal(swapped.ready, false);
  const check = find(swapped, "use is the built part");
  assert.ok(check, JSON.stringify(swapped.purpose.requirements));
  assert.equal(check.status, "fail");
  assert.match(check.says, /mirror image/);
});

// A solid project_3mf() design that declares PURPOSE is held to it as a Shape is. Its STEP holds one fused body per
// object, while use() may show an object's parts one by one, some of them fused, or as one body.
const stand = (kase, edit) => inspect("project_stand.py", "solid", {}, { case: kase }, edit);
const BUILT_3MF = /^Build the part in use\(\) from the parts build\(\) adds to project_3mf\(\), each object's parts fused into one body/;
/** The purpose blocks of many 3MF designs, exported and evaluated in one process: [[fixture, parameters], ...]. */
function purposes(cases) {
  const check = fileURLToPath(new URL("./cad_purpose_project_check.py", import.meta.url));
  const r = spawnSync(python, ["-I", "-B", check, JSON.stringify(cases)], { encoding: "utf8", timeout: 240000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)).map((purpose, i) => ({ purpose, ready: purpose.ready, said: JSON.stringify(cases[i]) }));
}
const refused = (r, says) => {
  assert.equal(r.ready, false, r.said);
  assert.equal(find(r, "use is the built part").status, "fail", r.said);
  assert.match(find(r, "use is the built part").says, says, r.said);
  assert.match(r.purpose.blocked[0], BUILT_3MF, r.said);
};

test("a two-material 3MF design is evaluated on use() and drawn in use", runtime, () => {
  const r = stand("parts");
  assert.equal(r.valid, true);
  assert.equal(r.ready, true, JSON.stringify(r.purpose.blocked));
  assert.equal(r.purpose.declared, true);
  assert.equal(find(r, "holds tin").status, "pass");
  assert.equal(find(r, "rests on desk").status, "pass");
  assert.ok(r.useRendered, "the in-use view is drawn");
});

test("however a 3MF object's parts are split or fused in use(), the printed body is accepted and measured alike", runtime, () => {
  const all = purposes([{}, { fused: true }, { layers: "build" }, { layers: "build", fused: true }, { layers: "use" }, { dot: true }, { dot: true, fused: true }, { dot: true, layers: "build" }]
    .map((p) => ["project_stand.py", p]));
  for (const r of all) {
    assert.equal(r.ready, true, r.said + JSON.stringify(r.purpose.blocked));
    // The 0.2 mm pad lies flush in the base: the recess behind it is within reach of the desk and must not count again.
    assert.match(find(r, "mounts desk").says, /^8000 mm\^2/, r.said);
    assert.deepEqual(r.purpose.loads, all[0].purpose.loads, r.said);
  }
});

test("a 3MF part left out, slipped, moved, added or shown twice in use() is refused, however thin and whatever is fused", runtime, () => {
  const wrong = [];
  for (const dot of [false, true]) {
    for (const fused of [false, true])
      wrong.push([{ case: "slipped", dot, fused }, /does not show Stand as printed|leaves out Grip pad/], [{ case: "nudged", dot, fused }, /does not show Stand as printed/],
        [{ case: "no_pad", dot, fused }, /leaves out Grip pad/], [{ case: "no_stop", dot, fused }, /leaves out Stop/], [{ case: "pad_on_top", dot, fused }, /does not show Stand as printed/]);
    wrong.push([{ case: "pad_twice", dot }, /shows 1 more body than build\(\) prints/], [{ case: "relocated", dot }, /does not show Stand as printed/]);
  }
  wrong.push([{ case: "two_stops", fused: true }, /shows 1 more body/], [{ case: "apart" }, /does not show Stand/], [{ case: "slipped", layers: "build" }, /does not show Stand/],
    [{ case: "no_pad", layers: "build", dot: true }, /does not show Stand/]);
  purposes(wrong.map(([p]) => ["project_stand.py", p])).forEach((r, i) => refused(r, wrong[i][1]));
});

test("two 3MF objects may stand apart from where they print or touch, their parts shown one by one or fused", runtime, () => {
  const far = [{}, { fused: "left" }, { fused: "left right" }], near = far.map((p) => ({ ...p, centre: 13 }));
  const all = purposes([...far, ...near].map((p) => ["project_pair.py", p]));
  all.forEach((r, i) => {
    assert.equal(r.ready, true, r.said + JSON.stringify(r.purpose.blocked));
    assert.deepEqual(r.purpose.loads, all[i < 3 ? 0 : 3].purpose.loads, r.said);
  });
});

test("fusing one 3MF object in use() excuses nothing in the other, and neither may be the other's mirror", runtime, () => {
  const wrong = [[{ fused: "left", no_badge: "right" }, /leaves out Right badge/], [{ fused: "right", no_badge: "left", centre: 13 }, /leaves out Left badge/],
    [{ case: "two_lefts" }, /mirror image/], [{ case: "two_lefts", fused: "left right" }, /mirror image/], [{ case: "two_lefts", centre: 13 }, /mirror image/]];
  purposes(wrong.map(([p]) => ["project_pair.py", p])).forEach((r, i) => refused(r, wrong[i][1]));
});

// project_materials.py: a balance whose foot reaches from x = -4 to 16 and y = -12 to 48 on the desk, so where each material
// sits decides how far inside it the load lands. The expected figures are worked out here from volumes and densities, in cm^3 and g.
const balance = (parameters, changes) => ["project_materials.py", parameters, ...(changes ? [changes] : [])];
const RHO = { PLA: 1.24, PP: 0.93, PPS: 1.36, PC: 1.2, TPU: 1.21, TPU75A: 1.17, TPU85A: 1.18, TPU90A: 1.24, TPU95A: 1.22, TPUAMS: 1.26 };
/** Its force (N) and the margin (mm) of a load of [[g/cm^3, cm^3, x, y or 0], ...] on the foot (6 cm^3 at 6, 18, in a material of its own). */
function rests(foot, ...load) {
  const all = [[foot, 6, 6, 18], ...load], mass = all.reduce((sum, [rho, v]) => sum + rho * v, 0);
  const [x, y] = [2, 3].map((k) => all.reduce((sum, q) => sum + q[0] * q[1] * (q[k] ?? 0), 0) / mass);
  return [(mass * 9.81) / 1000, Math.min(16 - x, x + 4, 48 - y, y + 12)];
}
function weighed(r, [force, margin], pieces) {
  const [gravity] = r.purpose.loads;
  near(gravity.force_n, force, 0.0051, r.said);
  near(gravity.tip_margin_mm, margin, 0.051, r.said);
  assert.equal(r.ready, margin > 0, r.said + JSON.stringify(r.purpose.blocked));
  if (pieces) assert.deepEqual(r.purpose.pieces.map((q) => [q.piece, q.material, q.mass_g]), pieces, r.said);
}
/** That nothing was computed from a weight nobody knows: no loads, no verdict on them, and one instruction that says why. */
function unweighed(r, says) {
  assert.equal(r.ready, false, r.said);
  assert.equal(find(r, "materials")?.status, "not_modelled", r.said);
  assert.match(find(r, "materials").says, says, r.said);
  assert.deepEqual([r.purpose.loads, r.purpose.pieces, find(r, "rests on desk")], [[], undefined, undefined], r.said);
}

test("each piece of a 3MF design weighs what its own filament's material does, wherever use() puts it", runtime, () => {
  const beam = (rho) => [rho, 12, 0], blocks = (left, right, side = 1) => [[left, 16, -50 * side], [right, 16, 50 * side]];
  const { PLA, PP, PPS, PC, TPU95A } = RHO;
  const [plain, turned, named, one, other, split, splitTurned, twins, liners, old, joint, swapped] = purposes([balance({}), balance({ turned: true }), balance({ labels: "Right,Left" }), balance({ labels: "Left,-" }),
    balance({ labels: "-,Left" }), balance({ split: true }), balance({ split: true, turned: true }), balance({ materials: "PLA,PP,PP", labels: "-,-" }), balance({ materials: "PC,PC,TPU 95A" }),
    balance({ materials: "", labels: "-,-" }), balance({}, { joints: [{ name: "left", between: ["Beam", "Left"], at: [-250, 0, 10] }, { name: "right", between: ["Beam", "Right"], at: [-150, 0, 10] }] }),
    balance({ materials: "PLA,PP,PP", labels: "Right,Left" }, { joints: [{ name: "left", between: ["Beam", "Left"], at: [-250, 0, 10] }] })]);
  const heavyRight = rests(PLA, beam(PLA), ...blocks(PP, PPS)), heavyLeft = rests(PLA, beam(PLA), ...blocks(PP, PPS, -1));
  weighed(plain, heavyRight, [["Foot", "PLA", 7.44], ["Beam", "PLA", 14.88], ["Left", "PP", 14.88], ["Right", "PPS", 21.76]]);
  assert.equal(plain.purpose.material, "PLA, PP, PPS");
  for (const r of [turned, named, other, splitTurned]) weighed(r, heavyLeft);        // the same pieces the other way round tip over
  for (const r of [one, split]) weighed(r, heavyRight);
  weighed(twins, rests(PLA, beam(PLA), ...blocks(PP, PP)));                          // two alike in one material need no names
  weighed(liners, rests(PC, beam(PC), ...blocks(PC, TPU95A)), [["Foot", "PC", 7.2], ["Beam", "PC", 14.4], ["Left", "PC", 19.2], ["Right", "TPU 95A", 19.52]]);
  // Older projects without a stock declaration use the catalog density scenario, explicitly marked.
  weighed(old, rests(PLA, beam(PLA), ...blocks(PLA, PLA)));
  assert.deepEqual([old.purpose.material, old.purpose.pieces], ["unspecified", undefined]);
  assert.equal(old.purpose.mass_basis[0].basis, "undeclared_scenario");
  // A joint carries the piece its label says: each block 200 mm from where it is held.
  near(row(joint, "gravity", "left").torque_nm, (PP * 16 * 9.81 * 200) / 1e6, 0.0006);
  near(row(joint, "gravity", "right").torque_nm, (PPS * 16 * 9.81 * 200) / 1e6, 0.0006);
  near(row(swapped, "gravity", "left").torque_nm, (PP * 16 * 9.81 * 300) / 1e6, 0.0006, "Left stands at x = 50, though the two weigh the same");
});

test("3MF pieces of one shape in two materials need labels that tell them apart, however each is built", runtime, () => {
  const all = purposes([balance({ labels: "-,-" }), balance({ labels: "arm,arm" }), balance({ split: true, labels: "-,-" }), balance({ labels: "Left,Left" }), balance({ split: true, labels: "Right,Right" })]);
  all.forEach((r, i) => unweighed(r, i < 3 ? /^Left \(PP\), Right \(PPS\) have the same shape, and the labels in use\(\) do not say/ : /Left \(PP\), Right \(PPS\) have the same shape, and the labels in use\(\) contradict/));
  assert.match(all[0].purpose.blocked[0], /^Label each of these bodies in use\(\) with the name its own object/);
});

test("a 3MF piece printed in two materials balances where they are, or is refused where use() does not show that", runtime, () => {
  const beam = (parameters) => balance({ design: "beam", labels: "-,-", ...parameters }), { PLA, PP, PPS } = RHO;
  const even = (side) => rests(PLA, [PP, 6, -30 * side], [PPS, 6, 30 * side]), uneven = (side) => rests(PLA, [PP, 8, -20 * side], [PPS, 4, 40 * side]);
  const lug = (side) => rests(PLA, [PP, 6, -30 * side], [PPS, 6, 30 * side], [PPS, 4, 50 * side]);
  const skew = [[PP, 6, -30], [PPS, 6, 30], [PPS, 4, 50]].map(([rho, v, x]) => [rho, v, x * Math.cos((80 * Math.PI) / 180), x * Math.sin((80 * Math.PI) / 180)]);
  const puck = rests(PLA, [PP, (Math.PI * 64 * 4) / 1000, 0], [PPS, (Math.PI * 100 * 5) / 1000, 0]);
  const ends = { labels: "Light end,Heavy end" }, fused = { labels: "-", fused: true };
  const fine = [[ends, even(1)], [{ ...ends, turned: true }, even(-1)], [{ labels: "-,Heavy end" }, even(1)],
    [{ beam: "uneven" }, uneven(1)], [{ beam: "uneven", turned: true }, uneven(-1)],                              // the lengths say which is which
    [{ ...fused, beam: "lug" }, lug(1)], [{ ...fused, beam: "lug", turned: true }, lug(-1)], [{ ...fused, beam: "lug", yaw: 80 }, rests(PLA, ...skew)],      // so does the outline
    [{ ...fused, beam: "puck", yaw: 33 }, puck],                                                                  // and a round piece balances on its axis
    [{ ...fused, materials: "PLA,PP,PP" }, rests(PLA, [PP, 12, 0])], [{ beam: "overlap", materials: "PLA,PP,PP" }, rests(PLA, [PP, 12, 0])]];
  const open = /^Beam prints in PP \+ PPS, and use\(\) does not show where/;
  const wrong = [[{}, open], [{ labels: "Beam,Beam" }, open], [{ labels: "Light end,Light end" }, open], [fused, open], [{ ...fused, beam: "uneven" }, open], [{ ...fused, beam: "lobes" }, open],
    [{ ...ends, seam: "uneven" }, open], [{ beam: "overlap" }, /^the parts of Beam in PP \+ PPS fill 500 mm\^3 of it twice/]];
  const all = purposes([...fine, ...wrong].map(([p]) => beam(p)));
  fine.forEach(([, want], i) => weighed(all[i], want));
  wrong.forEach(([, says], i) => unweighed(all[fine.length + i], says));
  // Turned by 80 degrees, its weight lies to the side: about the x axis, at y = 0, that is what a joint under it feels.
  const [skewed] = purposes([["project_materials.py", { design: "beam", ...fused, beam: "lug", yaw: 80 }, { joints: [{ name: "seat", between: ["Foot", "Beam"], at: [0, 0, 5], axis: [1, 0, 0] }] }]]);
  near(row(skewed, "gravity", "seat").torque_nm, (skew.reduce((sum, [rho, v, , y]) => sum + rho * v * y, 0) * 9.81) / 1e6, 0.0006, skewed.said);
  assert.match(all.at(-2).purpose.blocked[0], /^Show Beam in use\(\) part by part, each body labelled with the name of its part/);
});

test("3MF materials that are missing, unknown or not what PURPOSE says block the design, unless nothing is weighed", runtime, () => {
  const [short, long, text, blank, metal, foam, other, same, idle] = purposes([balance({ materials: "PLA,PP" }), balance({ materials: "PLA,PP,PPS,PC" }), balance({ materials: "a string" }), balance({ materials: "PLA, ,PPS" }),
    balance({ materials: "PLA,PP,PLA Metal" }), balance({ materials: "PLA-AERO,PP,PPS" }), balance({}, { material: "PETG" }), balance({}, { material: "pps" }), balance({ materials: "PLA,PP,PLA Metal" }, { mounts: null })]);
  for (const r of [short, long, text, blank]) unweighed(r, /does not name one material for each filament/);
  assert.equal(metal.purpose.pieces.find(q=>q.piece==="Right").mass_g,20);
  const proxy=metal.purpose.mass_basis.find(b=>b.name==="PLA Metal");
  assert.equal(proxy.basis,"family_estimate");assert.equal(proxy.sheet_sha256,undefined);
  unweighed(foam, /^Foot prints in filament 1, which is "PLA-AERO"/);
  assert.match(foam.purpose.blocked[0], /^Name every filament's material by its type in project_3mf\(materials=\[\.\.\.\]\), filament 1 first, as one of ABS, .*TPU/);
  assert.deepEqual([other.ready, find(other, "material").status], [false, "fail"]);
  assert.match(find(other, "material").says, /^PURPOSE says PETG, but the project prints in PLA, PP, PPS$/);
  for (const r of [same, idle]) assert.equal(r.ready, true, r.said + JSON.stringify(r.purpose.blocked));
});

test("missing friction gives the critical cone angle, a required no-slip check needs material evidence",runtime,()=>{
  const setup=(extra)=>balance({materials:"PLA,PLA,PLA"},{jolt_g:0.10,mounts:[{body:"desk",by:"rests",...extra}]});
  const [scenario, required, measured, fails, limit] = purposes([setup({}),setup({require_static:true}),
    setup({require_static:true,static_mu:.15,friction_source:"measured lower bound"}),setup({static_mu:.09,friction_source:"tilt"}),
    setup({static_mu:.1/Math.sqrt(.99),friction_source:"incipient slide"})]);
  const rest=r=>find(r,"rests on desk");
  assert.equal(rest(scenario).sliding_status,"not_modelled");
  near(rest(scenario).required_static_mu,0.1/Math.sqrt(0.99),1e-9);
  assert.equal(rest(required).status,"not_modelled");
  assert.equal(rest(measured).status,"pass");
  assert.equal(rest(fails).status,"fail");
  assert.equal(rest(limit).status,"not_modelled");
  assert.equal(limit.ready,false);
  assert.match(rest(limit).says,/No positive friction margin/);
});

test("curved, regular, repeated and crowded 3MF bodies are told apart in use()", runtime, () => {
  const wrong = [["coaster", "moved", /does not show Coaster/], ["plate", "moved", /mirror image/], ["knob", "moved", /does not show Knob/], ["knob", "mirror", /mirror image/], ["signs", "moved", /does not show Second/],
    ["feet", "moved", /does not show Plate/], ["dominoes", "short", /leaves out Tile \d part \d/], ["bars", "gap", /does not show Cross/]];
  const designs = [...new Set(wrong.map(([design]) => design))];
  const all = purposes([...designs.map((design) => ["project_shapes.py", { design }]), ...wrong.map(([design, how]) => ["project_shapes.py", { design, wrong: how }])]);
  for (const r of all.slice(0, designs.length)) assert.equal(r.ready, true, r.said + JSON.stringify(r.purpose.blocked));
  all.slice(designs.length).forEach((r, i) => refused(r, wrong[i][2]));
});

test("the mesh error of a curved body is not taken for a body shown twice, and hides none", runtime, () => {
  const [right, twice] = purposes([{}, { wrong: "chip twice" }].map((p) => ["project_shapes.py", { design: "vase", ...p }]));
  assert.equal(right.ready, true, right.said + JSON.stringify(right.purpose.blocked));
  refused(twice, /shows 1 more body|does not show Vase as printed/);
});

/** Checks many 3MF designs in one process: [[parameters, null when it is ready, or [requirement, says] that fails], ...]. */
function verdicts(fixture, cases) {
  return purposes(cases.map(([p, , purpose]) => [fixture, p, purpose])).map((r, i) => {
    const [, fails] = cases[i];
    assert.equal(r.ready, !fails, r.said + JSON.stringify(r.purpose.blocked));
    if (fails) {
      const failed = r.purpose.requirements.filter((q) => q.status === "fail");
      assert.ok(failed.some((q) => q.requirement.startsWith(fails[0]) && fails[1].test(q.says)), r.said + JSON.stringify(failed));
    }
    return r;
  });
}

test("a second pad is refused where build()'s own parts overlap and leave room for its volume", runtime, () => {
  const twice = ["use is the built part", /shows 1 more body than build\(\) prints|does not show Stand as printed/];
  const all = [];
  for (const dot of [true, false]) {        // layers cut 5 mm thick share 8000 mm^3, thousands of times the pad
    const p = { layers: "build", cut: 5, dot };
    all.push([{ ...p }, null], [{ ...p, fused: true }, null], [{ ...p, case: "pad_twice" }, twice], [{ ...p, case: "pad_buried" }, twice], [{ ...p, case: "no_pad" }, ["use is the built part", /Stand|Grip pad/]]);
  }
  verdicts("project_stand.py", all);
});

test("a thin pad fused into a large base cannot be counted again against that base's area", runtime, () => {
  const p = { layers: "build", cut: 5, dot: true };
  verdicts("project_stand.py", [[{...p, fused:true}, null], [p, null],
    [{...p, case:"fused_and_pad"}, ["use is the built part", /Stand|more body/]]]);
});

test("a dot shown twice is refused on a base however large: each place answers for itself, not the volume of the whole", runtime, () => {
  // The dot is 0.025 mm^3, less than the slack in the volume of a 140 x 240 x 8 mm base.
  const twice = ["use is the built part", /shows 1 more body than build\(\) prints|does not show Stand as printed/], p = { dot: true, big: true }, cases = [];
  for (const layers of [{}, { layers: "build", cut: 5 }])
    cases.push([{ ...p, ...layers }, null], [{ ...p, ...layers, fused: true }, null], [{ ...p, ...layers, case: "pad_twice" }, twice], [{ ...p, ...layers, case: "fused_and_pad" }, twice],
      [{ ...p, ...layers, case: "pad_buried" }, twice], [{ ...p, ...layers, case: "no_pad" }, ["use is the built part", /Stand|Grip pad/]]);
  verdicts("project_stand.py", cases);
});

test("a stray body in a small overlap of build()'s parts is refused, and a part cut in two there is not", runtime, () => {
  // The peg the two plates share is 32 mm^3, less than a 0.01 mm skin of the plate it belongs to.
  verdicts("project_shapes.py", [[{ design: "key" }, null], [{ design: "key", wrong: "cut" }, null],
    [{ design: "key", wrong: "half a peg" }, ["use is the built part", /shows 1 more body than build\(\) prints/]]]);
});

test("a body shown twice is refused beside any larger overlap of build()'s own parts, apart from it or against it", runtime, () => {
  const twice = ["use is the built part", /does not show Stand as printed|shows 1 more body/], p = { layers: "build", dot: true }, cases = [];
  for (const levels of ["1.5 4 6.5", "1.5 2.2 6"])        // the layers overlap over the pad, 1.8 mm away from it or from its top up
    cases.push([{ ...p, levels, case: "split" }, null], [{ ...p, levels, case: "split_twice" }, twice]);
  verdicts("project_stand.py", [...cases, [{ ...p, cut: 5, case: "recut" }, null], [{ ...p, cut: 5, case: "recut_and_bar" }, twice]]);
});

test("an independent upper support cannot lend tape to the bracket below the load", runtime, () => {
  const alone = ["tape on wall, sustained (Left bracket)", /over 1600 mm\^2/];
  verdicts("project_brackets.py", [[{above:1}, alone], [{above:0.35}, alone], [{above:0.01}, alone]]);
});

// A 160 g payload cantilevered 60 mm out plus the two brackets fits the static
// area guide (including cleavage/peel) with two pads (>= 2800 mm^2) but exceeds one (1600 mm^2).
const lightDrill = { holds: [{body:"drill", mass_g:160}] };

test("a collar that holds a drill by its sides carries it alone: a piece over the drill or against it lends no tape", runtime, () => {
  const alone = ["tape on wall, sustained (Left bracket)", /peak tension 4[45][0-9.]* kPa.* over 1600 mm\^2/], collar = "one";
  const all = verdicts("project_brackets.py", [[{ collar, above: 1 }, alone], [{ collar, above: 0.35 }, alone], [{ collar, above: 0.01 }, alone], [{ collar, above: 0.35, air: 0.3 }, alone],
    [{ collar, above: 0.1, lip: true }, alone], [{ collar, side: true }, alone], [{ collar: "two" }, null, lightDrill]]);
  for (const r of all.slice(1, 3)) assert.deepEqual(r.purpose.loads, all[0].purpose.loads, r.said);      // however near the piece above comes
  assert.match(find(all.at(-1), "tape on wall, sustained").says, /over 3200 mm\^2/, "two collars share it");
});

test("pieces that only have a load by its sides share it on no evidence: each must hold all of it", runtime, () => {
  const each = (name) => [`tape on wall, sustained (${name} bracket)`, /peak tension 4[45][0-9.]* kPa.* over 1600 mm\^2/];
  const all = verdicts("project_brackets.py", [[{ collar: "one", above: 0.35, air: 0.3, lip: true }, each("Left")], [{ collar: "two", air: 0.3 }, each("Left")], [{ jaws: "both" }, each("Left")], [{ jaws: "one side" }, each("Left")]]);
  for (const r of all) {
    assert.match(find(r, each("Right")[0]).says, each("Right")[1], r.said);
    assert.ok(r.purpose.not_checked.some((n) => /which of the pieces that touch held:drill carries it/.test(n)), r.said);
  }
});

test("a taped plate above the loaded bracket's own lends it no tape, however near", runtime, () => {
  const all = verdicts("project_brackets.py", [0, 0.4, 1].map((plate) => [{ plate }, ["tape on wall, sustained (Left bracket)", /peak tension 4[45][0-9.]* kPa.* over 1600 mm\^2/]]));
  for (const r of all) assert.deepEqual(r.purpose.loads, all[0].purpose.loads, r.said);
  // Nor where the loaded bracket has a foot on a desk as well, whether the wall is one surface or two.
  const desk = (s) => s.replace('"by": "tape"}]', '"by": "tape"}, {"body": "desk", "by": "rests"}]')
    .replace("left, right, drill, wall])", 'left, right, drill, wall, desk])').replace("    return Compound(", '    desk = Pos(0, 150, -30) * Box(600, 300, 20); desk.label = "world:desk"\n    return Compound(');
  const walls = (s) => desk(s).replace('"mounts": [', '"mounts": [{"body": "upper wall", "by": "tape"}, ').replace("drill, wall, desk])", "drill, wall, upper, desk])")
    .replace("wall = Pos(0, -10, 0) * Box(600, 20, 400)", 'upper = Pos(0, -10, 120) * Box(600, 20, 200); upper.label = "world:upper wall"\n    wall = Pos(0, -10, -80) * Box(600, 20, 200)');
  for (const edit of [desk, walls])
    assert.match(find(inspect("project_brackets.py", "solid", {}, { plate: 0 }, edit), "tape on wall, sustained (Left bracket)").says, /peak tension 4[45][0-9.]* kPa.* over 1600 mm\^2/);
});

const couponP = {new_project:false, limit:0.04, load:60, heat:23, turn:90};
const barFile = fileURLToPath(new URL("../src/cad/examples/axial_bar.py", import.meta.url));
const bar = (more = {}, edit) => inspect(barFile, "solid", {}, {...couponP, ...more}, edit);

test("static displacement follows the actual printed body through a quarter turn, in a solid or a 3MF", runtime, () => {
  const analytic = 0.75 / 2000 * Math.hypot(40 + 0.001 * Math.sqrt(80), 0.32 * 10, 0.32 * 8);
  const runs = [bar(), bar({new_project:true})];
  for (const result of runs) {
    const s = result.purpose.structural;
    assert.equal(result.ready, true, JSON.stringify(result.purpose.blocked));
    assert.equal(s.status, "ok");
    assert.equal(s.body.id, "Bar");
    assert.equal(s.binding.frame, "use");
    assert.match(s.binding.stl_sha256, /^[a-f0-9]{64}$/);
    assert.ok(Math.abs(s.displacement.max_mm / analytic - 1) < 1e-6);
    assert.deepEqual(s.assumptions.print.build_direction, [0,0,1]);
    assert.deepEqual(s.loads[0].force_n, [0,60,0]);
    assert.ok(s.constraint_ratio > .01);
    assert.equal(s.limit.verdict, "within");
  }
  assert.deepEqual(runs[0].purpose.structural.displacement, runs[1].purpose.structural.displacement);
});

test("a moved through-slot with unchanged print bounds and volume invalidates displacement evidence", runtime, () => {
  // Mirror the mesh alone. The B-rep and its correctly rotated use() still match each other.
  const change = dir => {
    const file = path.join(dir, "part.parts", "0.stl");
    const stl = fs.readFileSync(file);
    const count = stl.readUInt32LE(80);
    assert.equal(stl.length, 84 + 50 * count);
    for (let i = 84; i < stl.length; i += 50) {
      stl.writeFloatLE(-stl.readFloatLE(i), i);
      for (const x of [i + 12, i + 24, i + 36]) stl.writeFloatLE(40 - stl.readFloatLE(x), x);
      const b = Buffer.from(stl.subarray(i + 24, i + 36));
      stl.copy(stl, i + 24, i + 36, i + 48);
      b.copy(stl, i + 36);
    }
    fs.writeFileSync(file, stl);
  };
  const r = inspect(barFile, "solid", {}, {...couponP, new_project: true},
    source => source.replace("Box(40, 10, 8)", "Box(40, 10, 8) - Pos(9,5,4) * Box(2,2,12)"), change);
  // The combined preview is still faithful. Its printable part is not.
  assert.equal(r.checks.stl_step_surfaces_agree, true);
  assert.equal(r.checks.printable_part_meshes, false);
  assert.equal(r._part_stls_verified, false);
  assert.equal(r.valid, false);
  assert.equal(r.ready, false);
  const s = r.purpose.structural;
  assert.equal(s.status, "refused");
  assert.equal(s.displacement, null);
  assert.match(s.refusal.message, /mesh .*surface/);
});

test("a limit inside the displacement range stays uncertain and each refusal blocks readiness", runtime, () => {
  for (const [limit, verdict, status] of [[0.015,"uncertain","not_modelled"], [0.01,"exceeds","fail"]]) {
    const r = bar({limit});
    assert.equal(r.ready, false);
    assert.equal(r.purpose.structural.limit.verdict, verdict);
    assert.equal(find(r, "static displacement").status, status);
  }
  for (const [params, edit, reason] of [
    [{turn:0}, null, /does not place/],
    [{new_project:true}, s => s.replace('materials=["PLA"]', 'materials=["PETG"]'), /same material/],
    [{heat:50}, null, /stated for/],
    [{}, s => s.replace('"infill_percent":100', '"infill_percent":25'), /infill/],
    [{}, s => s.replace('"normal":[0,1,0]', '"normal":[0,1,1]'), /no flat face/],
    [{}, s => s.replace('"body":"Bar"', '"body":"Other"'), /Label exactly/],
    [{}, s => s.replace('"point_mm":[-5,40,4]', '"point_mm":[-5,40,4],"patch":{"faces":[3]}'), /Use only/],
  ]) {
    const r = bar(params, edit);
    assert.equal(r.ready, false);
    const s = r.purpose.structural;
    assert.equal(s.status, "refused");
    assert.match(s.refusal.message, reason);
    assert.equal(s.displacement, null);
    assert.equal(s.limit, null);
  }
});

test("a third shelf on the far side of a tipping load never lends tape", runtime, () => {
  const add = source => source.replace('"mass_g": 800', '"mass_g": 1200')
    .replace('    return project', '    project.add_part(Pos(0,0,0) * bracket(), name="Remote bracket", filament=1, plate=2)\n    return project')
    .replace('    return Compound(children=[left, right, drill, wall])',
      '    return Compound(children=[bracket(), Pos(44,0,-0.4)*bracket(), Pos(-44,0,-0.4)*bracket(), drill, wall])');
  for (const drill_x of [-12, 12]) {
    const r = inspect("project_brackets.py", "solid", {}, { wide:130, drill_x }, add);
    assert.equal(r.ready, false, JSON.stringify(r.purpose.blocked));
    const two = r.purpose.requirements.find(q => /tape on wall, sustained/.test(q.requirement) && /3200 mm\^2/.test(q.says));
    assert.equal(two?.status, "fail", JSON.stringify(r.purpose.requirements));
    assert.ok(!r.purpose.requirements.some(q => /tape on wall, sustained/.test(q.requirement) && /4800 mm\^2/.test(q.says)));
  }
});

test("a load tipping away from a lower shelf cannot borrow its tape", runtime, () => {
  const samples = [-28, -31, -32, -40].map(drill_x => ["project_brackets.py", { wide:100, low:0.4, drill_x }]);
  for (const [i, r] of purposes(samples).entries()) {
    assert.equal(r.ready, false, r.said + JSON.stringify(r.purpose.blocked));
    // With the drill's right edge at x=18 or further left, only one arm even touches it.
    if (samples[i][1].drill_x > -32) assert.equal(find(r, "support of held:drill").status, "not_modelled", r.said);
    assert.equal(find(r, "tape on wall, sustained (Left bracket)").status, "fail", r.said);
    assert.ok(r.purpose.loads.length, r.said);
    assert.ok(!r.purpose.requirements.some(q => /tape on wall, sustained/.test(q.requirement) && /3200 mm\^2/.test(q.says)));
  }
});

test("a flush material insert stays in place even when both its rims lie in existing layer planes", runtime, () => {
  const samples = ["parts", "relocated", "rotated shift", "crossing"].map(kase =>
    ["project_stand.py", { dot:true, layers:"build", levels:"flush", case:kase }]);
  const [ok, ...moved] = purposes(samples);
  assert.equal(ok.ready, true, JSON.stringify(ok.purpose.blocked));
  for (const r of moved) refused(r, /does not show Stand as printed/);
});

test("a two-material object may be cut straight across both materials, with an insert fused into one of the cuts", runtime, () => {
  const cases = [{}, { dot: true }, { dot: true, big: true }, { layers: "build", cut: 5 }, { layers: "build", cut: 5, dot: true }, { layers: "build", levels: "flush", dot: true }].map((p) => [{ ...p, case: "cut" }, null]);
  for (const dot of [false, true]) cases.push([{ dot, case: "quarters" }, null], [{ dot, case: "halves" }, null]);
  for (const r of verdicts("project_stand.py", cases)) assert.match(find(r, "mounts desk").says, r.said.includes('"big"') ? /^33600 mm\^2/ : /^8000 mm\^2/, r.said);
});

const NOT_BUILT = ["use is the built part", /shows 1 more body than build\(\) prints|does not show Stand as printed/];
test("a cut across two materials hides no stray body: neither the insert again nor a bar where build()'s parts overlap", runtime, () => {
  const cases = [];
  for (const dot of [false, true])
    for (const p of [{ dot }, { dot, layers: "build", cut: 5 }]) cases.push([{ ...p, case: "cut_and_pad" }, NOT_BUILT], [{ ...p, case: "cut_and_bar" }, NOT_BUILT]);
  verdicts("project_stand.py", [...cases, [{ dot: true, big: true, case: "cut_and_pad" }, NOT_BUILT]]);
});

test("an insert moved with its recess is refused, shown whole, in two or fused into the layer over it", runtime, () => {
  const cases = [];
  for (const p of [{ dot: true }, { dot: true, layers: "build", levels: "flush" }])
    for (const kase of ["relocated", "relocated_halves", "relocated_fused"]) cases.push([{ ...p, case: kase }, NOT_BUILT]);
  verdicts("project_stand.py", cases);
});

test("slices of a two-material object are accepted, but not one with the insert's shape in the other material", runtime, () => {
  const moved = ["use is the built part", /does not show Rest as printed/], layer = { insert: "layer" };
  verdicts("project_slices.py", [[{ cuts: "40" }, null], [{ cuts: "20" }, null], [{ cuts: "-30 25" }, null], [{ cuts: "20", split: true }, null], [{ ...layer, cuts: "2" }, null], [{ ...layer, cuts: "5" }, null],
    [{ cuts: "-40" }, moved], [{ cuts: "-40", split: true }, moved], [{ cuts: "35 45" }, moved], [{ ...layer, cuts: "5 7" }, moved], [{ ...layer, cuts: "1 3" }, moved]]);
});

test("one filament may be cut across its own cuts too, but what is let into a body is refused as a moved insert would be", runtime, () => {
  const plug = ["use is the built part", /does not show Rest as printed/];
  verdicts("project_slices.py", [[{ one: true, split: true }, null], [{ one: true, cuts: "-40" }, null], [{ one: true, plug: true }, plug], [{ plug: true }, plug]]);
});

test("refusing to enumerate ambiguous loads never claims those cases were checked", runtime, () => {
  const r = inspect("project_brackets.py", "solid", {}, { jaws:"both" }, script => script
    .replace('{"body": "drill", "mass_g": 800}', Array.from({length:7}, (_,i) => '{"body":"item'+i+'","mass_g":12}').join(','))
    .replace('    return Compound(children=[left, right, drill, wall])',
      '    items = [Pos(0, 16 + 10*i, 44) * Box(60, 8, 8) for i in range(7)]\n' +
      '    for i, item in enumerate(items): item.label = f"held:item{i}"\n' +
      '    return Compound(children=[left, right, *items, wall])'));
  assert.equal(r.ready, false);
  assert.equal(r.purpose.loads.length, 0);
  assert.ok(r.purpose.requirements.some(q => q.status === "not_modelled" && /7 held bodies/.test(q.says)));
  assert.ok(!r.purpose.not_checked.some(note => note.includes("was checked with all of it")));
});

test("a support that a load does not reach shares it only where the load would tip onto it", runtime, () => {
  const wide = 100, low = 0.4;
  const [level, near] = verdicts("project_brackets.py", [[{ wide }, null, lightDrill], [{ wide, low }, null, lightDrill], [{ wide, low, drill_x: -22 }, ["tape on wall, sustained (Left bracket)", /over 1600 mm\^2/]]]);
  for (const r of [level, near]) assert.match(find(r, "tape on wall, sustained").says, /over 3200 mm\^2/, r.said);
});

test("a load nothing bears neither keeps a post from tipping nor is left out where it tips it", runtime, () => {
  const [, , , lid] = verdicts("project_posts.py", [[{}, ["rests on desk (Left post)", /^gravity with weight held elsewhere: reaches or crosses a tipping edge/]], [{ arm: 20 }, ["rests on desk (Left post)", /^gravity: reaches or crosses a tipping edge/]],
    [{ foot: 220 }, null], [{ foot: 220, lid: true }, null]]);
  for (const part of ["Left post + Lid", "Right post + Lid"]) {       // the weight goes with the 7.4 g lid that lies on it
    const force = (name) => lid.purpose.loads.find((l) => l.part === part && l.case === name).force_n;
    assert.ok(Math.abs(force("gravity") - force("gravity with weight held elsewhere") - 0.20744 * 9.81) < 0.02, part + JSON.stringify(lid.purpose.loads));
  }
});

test("a drill that hangs under a bracket weighs on that bracket, not on a loose ring round the drill alone", runtime, () => {
  verdicts("project_brackets.py", [[{ collar: "hung", above: 0.1 }, ["tape on wall, sustained", /peak tension 4[45][0-9.]* kPa.* over 1600 mm\^2/]]]);
});

test("rotating the whole assembly preserves the pose and independent labels of repeated solids", runtime, () => {
  const rotate = (source, expression) => source.replace("import Box,", "import Rot, Box,")
    .replace("return Compound(children=[build(), left, right, desk])", "return " + expression);
  const root = inspect("held_twins.py", "solid", {}, {}, s => rotate(s, "Rot(0,90,0) * Compound(children=[build(), left, right, desk])"));
  const children = inspect("held_twins.py", "solid", {}, {}, s => rotate(s, "Compound(children=[Rot(0,90,0) * c for c in [build(), left, right, desk]])"));
  assert.equal(children.ready, false);
  assert.equal(find(children, "rests on desk")?.status, "fail");
  assert.deepEqual(root.purpose.loads, children.purpose.loads);
  assert.deepEqual(root.purpose.blocked, children.purpose.blocked);
  assert.deepEqual(root.purpose.requirements.filter(q => q.requirement.startsWith("holds")).map(q => q.status), ["pass", "pass"]);
});

test("pieces that fill one place in use() are refused, and a surface they share is taped once", runtime, () => {
  const [fine, , sheet, over] = verdicts("project_brackets.py", [[{}, null, lightDrill], [{ apart: 39.7 }, null, lightDrill], [{ sheet: true }, null, lightDrill], [{ apart: 30, sheet: true }, null, lightDrill],
    [{ apart: 2 }, ["Left bracket and Right bracket are apart", /same space in use\(\), about [0-9.]+ mm deep/]], [{ apart: 2 }, ["tape on wall, sustained", /over 1680 mm\^2/]],
    [{ apart: 2, sheet: true }, ["Left bracket and Right bracket are apart", /same space/]]]);
  for (const r of [fine, sheet]) assert.match(find(r, "mounts wall").says, /^3200 mm\^2/, r.said);      // 0.15 mm thin: both its faces are within reach of the wall
  assert.match(find(over, "mounts wall").says, /^2800 mm\^2/, "a lap thinner than a press fit counts once");
});

test("a bracket lends its tape only to what it carries, not to a drill beside it or one that brushes it", runtime, () => {
  const alone = ["tape on wall, sustained (Left bracket)", /over 1600 mm\^2/];
  const [far] = verdicts("project_brackets.py", [[{ apart: 200 }, alone], [{ apart: 40, drill_x: -26 }, alone], [{ apart: 39.7, drill_x: -26 }, alone], [{ side: true }, alone], [{ apart: 40 }, null, lightDrill]]);
  assert.equal(find(far, "tape on wall, sustained (Right bracket)").status, "pass");
  assert.deepEqual([...new Set(far.purpose.loads.map((l) => l.part))], ["Left bracket", "Right bracket"]);
  // Two entries for the same wall are ambiguous and must never double its apparent area.
  const twice = inspect("project_brackets.py", "solid", {}, { apart: 200 }, (s) => s.replace('{"body": "wall", "by": "tape"}', '{"body": "wall", "by": "tape"}, {"body": "wall", "by": "tape"}'));
  assert.equal(twice.ready, false);
  assert.match(twice.purpose.blocked.join(" "), /each world body in mounts once/);
  assert.deepEqual(twice.purpose.loads, []);
});

test("a thin shim limits the footprint to what actually reaches the desk", runtime, () => {
  const tips = ["rests on desk", /^gravity: reaches or crosses a tipping edge/];
  const cases = [];
  for (const shim of ["part", "apart", "gap"]) cases.push([{ shim }, tips], [{ shim, tin_x: 20 }, null]);
  const all = verdicts("project_shim.py", [...cases,
    [{shim:"small",tin_x:20},null], [{shim:"small",tin_x:44},tips], [{shim:"apart",tin_x:44},null]]);
  all.slice(0,cases.length).forEach((r, i) => {
    assert.match(find(r, "mounts desk").says, /^8000 mm\^2/, r.said);
    assert.ok(Math.abs(r.purpose.loads[0].tip_margin_mm - all[i % 2].purpose.loads[0].tip_margin_mm) < 0.5, r.said);
  });
  const [centred, over, full] = all.slice(-3);
  for (const r of [centred,over]) assert.match(find(r,"mounts desk").says, /^2000 mm\^2/);
  // The 50 mm shim raises the 100 mm base by 0.16 mm. The edge moves inward 25 mm.
  near(over.purpose.loads[0].tip_margin_mm,-9.8,.2);
  near(full.purpose.loads[0].tip_margin_mm,15.3,.2);

  // Place the gravity resultant 2 microns to either side of the edge.
  // The 300 g tin on the 64.32 cm³ base and shim still fails under a press.
  const offsets = [.002, -.002];
  const nearEdge = purposes(offsets.map(margin => ["project_shim.py", {
    shim: "small", tin_x: (25 - margin) * (300 + 64.32 * RHO.PLA) / 300,
  }]));
  nearEdge.forEach(({purpose}, i) => {
    const gravity = purpose.loads.find(load => load.case === "gravity");
    assert.equal(gravity.tips, offsets[i] < 0);
    near(gravity.tip_margin_mm, offsets[i], 1e-8);
  });
});

test("a load does not cross a gap: every printed piece needs something real that carries it", runtime, () => {
  const [, air, lean] = verdicts("project_stand.py", [[{ case: "tower" }, null], [{ case: "in_the_air" }, ["Stop carried", /22\.0 mm from Stand, .*so nothing carries held:tin either/]],
    [{ case: "leaning" }, ["Stop carried", /only leaning on held:tin/]], [{ case: "in_the_air", fused: true }, ["Stop carried", /22\.0 mm/]]]);
  assert.match(air.purpose.blocked[0], /hardware:<name> body with its mass/);
  assert.ok(lean.purpose.requirements.every((q) => q.requirement !== "Stop carried" || !/either/.test(q.says)));
});

test("a bought rod, a jar under its lid and a split socket carry what they bear, but not what they miss or only touch", runtime, () => {
  const lost = (says) => ["Carried piece carried", says];
  const all = verdicts("project_rod.py", [[{}, null], [{ design: "mast" }, null], [{ design: "lid" }, null], [{ design: "ball" }, null, {connections:[{name:"socket seat",between:["Base","Lower half"],by:"press_fit"}]}], [{ wrong: "short" }, lost(/2\.0 mm from Base/)],
    [{ design: "mast", wrong: "loose" }, lost(/only leaning on held:core/)], [{ design: "lid", wrong: "beside" }, lost(/only leaning on held:core/)], [{ design: "ball", wrong: "dropped" }, ["Lower half carried", /mm from/]]]);
  assert.ok(all[1].purpose.not_checked.some((n) => /held:core grips Carried piece/.test(n)));
  assert.ok(all[3].purpose.not_checked.some((n) => /how the printed pieces that touch are joined.*Base and Carried piece, Base and Lower half/.test(n)));
});

test("a plain design's solids are held to the same: what prints as one piece is one, what floats or lies loose is not", runtime, () => {
  const run = (kase) => inspect("solids_in_use.py", "solid", {}, { case: kase });
  for (const [kase, area] of [["sunk", 8000], ["halves", 6400], ["sheet", 8000]]) {
    const r = run(kase);
    assert.equal(r.purpose.ready, true, kase + JSON.stringify(r.purpose.blocked));     // the mesh of halves that touch does not close, which valid reports
    assert.match(find(r, "mounts desk top").says, new RegExp(`^${area} mm\\^2`), kase);
  }
  assert.match(find(run("riser"), "part body 2 carried").says, /22\.0 mm from part body 1/);
  assert.match(run("monitor").purpose.blocked[0], /^List world:monitor in PURPOSE\["mounts"\], since it carries part body 2/);
  const loose = run("loose_halves");
  assert.deepEqual([...new Set(loose.purpose.loads.map((l) => l.part))], ["part body 1", "part body 2"]);
  assert.ok(loose.purpose.not_checked.some((n) => /only lie side by side/.test(n)));
});

/** Designs of load_arm.py: [[parameters, what to change in PURPOSE, the requirement and words it fails by], ...]. */
function arms(cases) {
  return purposes(cases.map(([p, changes]) => ["load_arm.py", p, changes ?? {}])).map((r, i) => {
    const [, , fails] = cases[i];
    assert.equal(r.ready, !fails, r.said + JSON.stringify(r.purpose.blocked));
    if (fails) {
      const failed = r.purpose.requirements.filter((q) => q.status !== "pass");
      assert.ok(failed.some((q) => q.requirement.startsWith(fails[0]) && fails[1].test(q.says)), r.said + JSON.stringify(failed));
    }
    return r;
  });
}
const row = (r, kase, joint) => r.purpose.loads.find((l) => l.case.startsWith(kase) && l.joint === joint);
const near = (got, want, slack, said) => assert.ok(Math.abs(got - want) <= slack, `${said ?? ""} ${got} is not ${want}`);
const ON_DESK = { mounts: [{ body: "desk", by: "rests" }], hardware: null, joints: null, press_n: null, holds: [{ body: "phone", mass_g: 400 }] };
const hinge = (joint, ...more) => ({
  joints: [{ name: "tilt", between: ["Pad", "Arm", "bolt"], ...joint }],
  hardware: [{ body: "bolt", mass_g: 9 }, ...more.map((body) => ({ body, mass_g: 2 }))],
});

test("the worst shock and the worst press are solved right: plain sums over sampled directions and points agree", runtime, () => {
  const r = spawnSync(python, ["-I", "-B", fileURLToPath(new URL("./cad_purpose_load_check.py", import.meta.url))], { encoding: "utf8", timeout: 240000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { counts: { tape: 200, rests: 200, joint: 200 }, wrong: [] });
});

test("a jolt comes from the worst direction: tape that holds along every axis is refused where a slanted jolt pulls it off", runtime, () => {
  const [slanted, milder] = arms([
    [{ pad: 40 }, { jolt_g: 4.5 }, ["tape on wall, short-term", /^gravity \+ 4\.5 g from the direction that loads the tape most: /]],
    [{ pad: 40 }, { jolt_g: 4 }, ["tape on wall, sustained", /reference area/]],
  ]);
  assert.equal(find(milder, "tape on wall, short-term").status, "pass");
  const along = slanted.purpose.loads.filter((l) => / g along /.test(l.case));
  assert.equal(along.length, 6);
  assert.ok(along.every((l) => l.peak_tension_kpa < 72 && l.shear_kpa < 72), "the six axes alone would pass it");
  const worst = row(slanted, "gravity + 4.5 g from");
  near(Math.hypot(...worst.direction), 1, 0.002);
  // Sideways and down at once, into a corner of the pad. The pull there is linear in the jolt, so the worst is gravity's
  // with the three axes' shares of it added square to each other.
  const still = row(slanted, "gravity").peak_tension_kpa, share = (axis) => Math.max(...along.filter((l) => l.case.endsWith(axis)).map((l) => l.peak_tension_kpa)) - still;
  near(worst.peak_tension_kpa, still + Math.hypot(share("X"), share("Y"), share("Z")), 0.2);
  // Force and moment of that one direction, from the gravity row: the weight times each component.
  const weight = row(milder, "gravity").force_n;
  near(worst.force_n, weight * Math.hypot(4.5 * worst.direction[0], 4.5 * worst.direction[1], 4.5 * worst.direction[2] - 1), 0.06);
  assert.ok(row(slanted, "gravity + 4.5 g from", "swivel").torque_nm > 4 * row(slanted, "gravity", "swivel").torque_nm);
});

// held_sides.py: 1.5 N on a 400 g thing on a tray 150 mm deep. Which way a round thing's moments point is rounding, so it
// is pressed from every side a hand may come from: level, from above, and from up to 30 degrees below.
const held = (parameters, changes) => ["held_sides.py", parameters, ...(changes ? [changes] : [])];
const presses = (r) => r.purpose.loads.filter((l) => /pressing|on the screen/.test(l.case) && !l.joint);
const least = (r) => Math.min(...presses(r).map((l) => l.tip_margin_mm));
/** The margin (mm) left by 1.5 N through the middle, high mm up, on a base half mm to its edge that carries grams. */
const pushed = (high, half, grams) => Math.min(...Array.from({ length: 121 }, (_, i) => ((i - 90) * Math.PI) / 180)
  .map((up) => half - (1.5 * Math.cos(up) * high) / ((grams * 9.81) / 1000 - 1.5 * Math.sin(up))));
const SPINS = [0, 7, 28, 34, 45, 90, 115, 261];

test("a roll, a cube or a cup is pressed the same however it is turned about its own axis, from its worst side", runtime, () => {
  const seat = (name, y) => ({ name, between: ["Foot", "Tray"], at: [0, y, 0] }), joint = { joints: [seat("seat", 0), seat("edge", -30)] };
  const all = purposes([...SPINS.map((spin) => held({ spin }, joint)), ...["cube", "cup"].flatMap((thing) => SPINS.map((spin) => held({ thing, spin })))]);
  const [rolls, cubes, cups] = [0, 1, 2].map((k) => all.slice(k * SPINS.length, (k + 1) * SPINS.length));
  for (const r of rolls) assert.deepEqual([r.ready, r.purpose.loads], [true, rolls[0].purpose.loads], r.said + JSON.stringify(r.purpose.blocked));
  for (const r of cubes) assert.deepEqual([r.ready, r.purpose.loads], [true, cubes[0].purpose.loads], r.said + JSON.stringify(r.purpose.blocked));
  for (const r of cups) assert.deepEqual([r.ready, r.purpose.loads], [true, cups[0].purpose.loads], r.said + JSON.stringify(r.purpose.blocked));
  const tray = 180 * 1.24;                                                            // g, 300 x 150 x 4 mm
  near(least(rolls[0]), pushed(76.5, 75, 400 + tray), 0.06, "a roll 145 mm across on a 4 mm tray");
  near(least(cubes[0]), pushed(44, 75, 400 + tray), 0.11, "a cube of 80 mm");       // its sides are 4 degrees apart
  assert.match(presses(rolls[0])[0].case, /^gravity \+ 1\.5 N pressing thing, from the side that tips it most$/);
  assert.ok(presses(rolls[0])[0].direction[2] > 0 && presses(rolls[0])[0].direction[2] <= 0.5, "from a little below");
  near(row(rolls[0], "gravity + 1.5 N pressing thing", "seat").torque_nm, 1.5 * 0.0765, 0.0006, "level, at the roll's middle");
  // About a line 30 mm to the side, the weight of the roll and the top half of its tray helps, and the worst push slopes down, square to the line to its middle.
  near(row(rolls[0], "gravity + 1.5 N pressing thing", "edge").torque_nm, ((400 + tray / 2) * 9.81 * 0.03) / 1000 + 1.5 * 0.001 * Math.hypot(30, 76.5), 0.0006);
});

test("a nearly round roll is pressed nearly as a round one, and ever more on its broad side the flatter it is", runtime, () => {
  const spins = [0, 35, 90, 120], ovals = [1, 0.999, 0.95, 0.905, 0.895, 0.71, 0.69];
  const all = purposes(ovals.flatMap((oval) => spins.map((spin) => held({ oval, spin })))).map((r) => {
    assert.equal(r.ready, true, r.said + JSON.stringify(r.purpose.blocked));
    return least(r);
  });
  const [round, hair, ...others] = ovals.map((_, i) => all.slice(i * spins.length, (i + 1) * spins.length));
  const apart = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  const reach = (a) => Math.max(...a) - Math.min(...a);
  assert.deepEqual([reach(round), apart(round, hair) < 0.15], [0, true], JSON.stringify([round, hair]));
  const [oval, over, under, flattish, flat] = others;
  assert.ok(reach(oval) < 1.5 && reach(over) < 2.5, JSON.stringify([oval, over]));            // it stands lower on its broad side
  assert.ok(apart(over, under) < 0.5 && apart(flattish, flat) < 1.5, JSON.stringify([over, under, flattish, flat]));      // no jump at 0.9 or 0.7
  assert.ok(reach(flat) > 15, JSON.stringify(flat));                                          // on its broad side, a real one, as it turns
});

test("what is flat is pressed on its face, from both sides where the part does not say which, and screen:<name> always decides", runtime, () => {
  const facing = { faces: { body: "thing" } }, phone = (parameters, changes) => held({ thing: "phone", ...parameters }, changes);
  const all = purposes([phone({}), phone({ shift: 0.02 }), phone({ shift: -0.02 }), phone({ shift: 2 }), phone({ shift: -2 }), phone({}, facing), phone({ shift: 0.02 }, facing), phone({ shift: -0.02 }, facing),
    held({}, facing), held({ thing: "cube" }, facing), phone({ screen: "front" }, facing), phone({ screen: "back" }, facing), ...SPINS.map((spin) => held({ spin, screen: "top" })), held({ screen: "block" }), held({ deep: 30 }), held({ deep: 30, screen: "top" })]);
  const [even, , , , , blind, , , roll, cube, front, back] = all, tops = all.slice(12, 12 + SPINS.length), [block, narrow, saved] = all.slice(12 + SPINS.length);
  for (const r of all.slice(0, 5)) {                                                  // a hair more on one side changes nothing
    assert.equal(presses(r).length, 1, r.said + JSON.stringify(presses(r)));
    near(presses(r)[0].tip_margin_mm, presses(even)[0].tip_margin_mm, 0.11, r.said);
    assert.match(presses(r)[0].case, /, from the side that tips it most$/);
  }
  for (const [r, why] of [[blind, /the middle of the part lies between its front and its back/], [all[6], /between its front and its back/], [all[7], /between its front and its back/],
    [roll, /it is 1\.00 times as thick as it is wide/], [cube, /it is 1\.00 times as thick/]]) {
    const check = find(r, "faces user (thing)");
    assert.deepEqual([r.ready, check.status], [false, "not_modelled"], r.said);
    assert.match(check.says, why);
    assert.match(r.purpose.blocked[0], /^Show screen:thing in use\(\), a thin plate on the side of held:thing that people look at/);
  }
  assert.deepEqual([front.ready, find(front, "faces user (thing)").status], [true, "pass"], JSON.stringify(front.purpose.blocked));
  assert.deepEqual([back.ready, find(back, "faces user (thing)").status], [false, "fail"]);
  for (const r of tops) {
    assert.deepEqual([r.ready, presses(r)], [true, presses(tops[0])], r.said + JSON.stringify(r.purpose.blocked));
    assert.equal(presses(r)[0].case, "gravity + 1.5 N pressing thing");
    near(presses(r)[0].tip_margin_mm, 75, 0.06, "straight down on the top of the roll");
  }
  assert.match(find(block, "screen of thing").says, /about as thick as it is wide, so nothing says which way it faces/);
  assert.equal(narrow.ready, false);
  assert.match(narrow.purpose.blocked.join(), /^Widen or lengthen the base.* If only one side of the thing is ever pressed, show that side as screen:thing, a thin plate on it\.$/);
  assert.equal(saved.ready, true, JSON.stringify(saved.purpose.blocked));
});

test("a press is tried all over the screen use() shows, and only its middle, said so, without one", runtime, () => {
  const on = { design: "stand" };
  const [edge, middle, deeper, small] = arms([
    [{ ...on, base: 80 }, ON_DESK, ["rests on desk", /^gravity \+ 1\.5 N on the screen of phone, at the point that tips it most: reaches or crosses a tipping edge$/]],
    [{ ...on, base: 80, screen: "" }, ON_DESK],
    [{ ...on, base: 120 }, ON_DESK],
    [{ ...on, screen: "small" }, ON_DESK],
    [{ ...on, screen: "back" }, ON_DESK, ["faces user (phone)", /17\d deg off/]],
    [{ ...on, screen: "inside" }, ON_DESK, ["screen of phone", /inside held:phone, where nobody can touch it/]],
    [{ ...on, screen: "off" }, ON_DESK, ["screen of phone", /3\.8 mm from held:phone/]],
    [{ ...on, screen: "face" }, ON_DESK, ["screen of phone", /not a solid/]],
    [{ ...on, screen: "named" }, ON_DESK, ["screen of tablet", /no held:tablet/]],
  ]);
  // 1.5 N at the top of the screen, 75 mm over its middle, moves the load back by 1.5 x 75 / weight.
  const [mid, top] = [row(edge, "gravity + 1.5 N pressing phone"), row(edge, "gravity + 1.5 N on the screen of phone")];
  near(mid.tip_margin_mm - top.tip_margin_mm, (1.5 * 75) / row(edge, "gravity").force_n, 0.15);
  near(Math.abs(top.at_mm[0]), 35, 0.1);
  near(top.at_mm[2], 86 + 75, 0.1);
  const unsaid = /a press near the edge of the phone: only its middle is pressed/;
  assert.match(middle.purpose.not_checked.join(), unsaid);
  assert.doesNotMatch(deeper.purpose.not_checked.join(), unsaid);
  assert.match(small.purpose.not_checked.join(), /whether screen:phone is all of the phone that is touched: it covers 3% of its face/);
});

test("the tape's thickness is part of the lever, drawn or not", runtime, () => {
  const tape = (tape_mm, by = "tape") => ({ ...hinge({}), mounts: [{ body: "wall", by, tape_mm }] });
  const on = { design: "hinge", pad: 60 };
  const [bare, thick, drawn] = arms([
    [on, hinge({})],
    [on, tape(3)],
    [{ ...on, off: 3 }, tape(3)],
    [{ ...on, off: .16 }, tape(.16)],
    [{ ...on, off: .16 }, hinge({}), ["mounts wall", /does not touch world:wall/]],
    [{ ...on, off: 3 }, hinge({}), ["mounts wall", /does not touch world:wall/]],
    [on, tape(40), ["mounts", /from 0 to 10/]],
    [on, tape("3"), ["mounts", /from 0 to 10/]],
    [on, tape(3, "screw"), ["mounts", /"by": "tape"/]],
  ]);
  // Bending about X on a 60 mm square pad: M c / I, M measured to the far face of the tape.
  const g = row(bare, "gravity"), kpa = (moment) => ((moment * 30) / (60 ** 4 / 12)) * 1000;
  const sideways = bare.purpose.loads[0].peak_tension_kpa - kpa(g.moment_nm * 1000);
  near(thick.purpose.loads[0].peak_tension_kpa, kpa(g.moment_nm * 1000 + g.force_n * 3) + sideways, 0.15);
  near(drawn.purpose.loads[0].peak_tension_kpa, thick.purpose.loads[0].peak_tension_kpa, 0.11);
});

test("a joint must hold what hangs on it: the pivot and its load are found from use(), and another way round it is refused", runtime, () => {
  const on = { design: "hinge" };
  const [ball, whole, turning] = arms([
    [{}],
    [on, hinge({ holds_nm: 0.5 })],
    [on, hinge({ holds_nm: 0.5, axis: [2, 0, 0] })],
    [on, hinge({ holds_nm: 0.4 }), ["joint tilt", /^gravity \+ 5 N on the screen of phone, at the point that turns it most: 0\.4\d+ N m on the joint, assumed capacity 0\.4 N m/]],
    [{ ...on, extra: "strut" }, hinge({}), ["joint tilt", /also meet through Strut$/]],
    [on, hinge({ between: ["Pad", "Arm"] }), ["joint tilt", /also meet through hardware:bolt$/]],
    [on, hinge({ between: ["Pad", "Elbow"] }), ["joint tilt", /no piece Elbow/]],
    [on, hinge({ between: ["Pad"] }), ["joints", /"between": \[one piece, /]],
  ]);
  const pivot = (r, name) => find(r, `joint ${name}`).pivot_mm;
  pivot(ball, "swivel").forEach((v, k) => near(v, [0, -30, 0][k], 0.1, "the ball's centre"));
  pivot(whole, "tilt").forEach((v, k) => near(v, k ? [0, -25, 0][k] : v, 0.1, "the bolt's axis"));
  // 5 N at the screen's corner, 35 mm aside and 75 mm under the pivot, on top of the weight in front of it.
  const at = (r, name) => [row(r, "gravity", name).torque_nm * 1000, row(r, "gravity + 5 N on the screen", name)];
  const [still, pressed] = at(ball, "swivel");
  near(pressed.torque_nm * 1000, Math.hypot(still + 375, 175), 1);
  near(Math.abs(pressed.at_mm[0]), 35, 0.1);
  near(pressed.at_mm[2], -75, 0.1);
  const [hung, turned] = at(turning, "tilt");
  near(turned.torque_nm * 1000, hung + 375, 1);
  assert.ok(turned.moment_nm > turned.torque_nm, "about its axis alone");
  const asked = Number(/: ([\d.]+) N m on the joint/.exec(find(whole, "joint tilt").says)[1]);
  const [enough] = arms([[on, hinge({ holds_nm: asked })]]);
  assert.equal(enough.ready, true, "what it asks for is enough");
  assert.match(ball.purpose.not_checked.join(), /whether the swivel joint holds 0\.46 N m, the most these loads ask of it/);
  assert.match(whole.purpose.not_checked.join(), /whether the tilt joint really holds 0\.5 N m: that is PURPOSE's figure/);
  assert.match(find(ball, "joint swivel").says, /it carries Upper socket, Lower socket, held:phone, hardware:clamp screws$/);
});

test("bought hardware has weight and carries pieces, other hardware included, but is never pressed nor the thing held", runtime, () => {
  const on = { design: "hinge" }, desk = { design: "stand", extra: "feet" };
  const feet = { ...ON_DESK, hardware: [{ body: "feet", mass_g: 2 }] };
  const [sleeve, , , footed, flat, glued] = arms([
    [{ ...on, extra: "sleeve" }, hinge({}, "stop sleeve")],
    [{ ...on, extra: "loose" }, hinge({}, "stop sleeve"), ["hardware stop sleeve", /4\.0 mm from hardware:bolt: nothing carries it/]],
    [{ ...on, extra: "pair" }, hinge({}, "bolts"), ["Block and hardware:bolts carried", /^nothing carries Block and hardware:bolts: 25\.0 mm from Pad/]],
    [desk, feet],
    [{ design: "stand" }, ON_DESK],
    [{ design: "stand", extra: "weight" }, { ...ON_DESK, hardware: [{ body: "weight", mass_g: 23 }] }],
    [desk, ON_DESK, ["hardware feet", /PURPOSE\["hardware"\] does not list/]],
    [{ design: "stand" }, feet, ["hardware feet", /use\(\) has no hardware:feet body/]],
    [desk, { ...feet, hardware: [{ body: "feet" }] }, ["hardware", /mass_g/]],
    [desk, { ...feet, hardware: [{ body: "feet", mass_g: 200 }] }, ["hardware feet size and mass", /g\/cm\^3/]],
  ]);
  assert.ok(sleeve.purpose.loads.every((l) => !/bolt|sleeve/.test(l.case)), "nobody presses a bolt");
  assert.match(glued.purpose.not_checked.join(), /how hardware:weight is fixed to Stand: they only touch side by side/);
  near(glued.purpose.loads[0].force_n - flat.purpose.loads[0].force_n, 0.23, 0.011, "its weight");
  near(flat.purpose.loads[0].tip_margin_mm, 45, 0.1, "half the 90 mm base");
  near(footed.purpose.loads[0].tip_margin_mm, 40, 0.1, "it stands on its feet, 40 mm out, not on the base");

  const vice = { for: "a small vice", modelled_on: "a vice on a guide rod", holds: null, hardware: [{ body: "core", mass_g: 17 }] };
  const [pin, short, stand, asHeld] = purposes([
    ["project_rod.py", { as: "hardware" }, vice],
    ["project_rod.py", { as: "hardware", wrong: "short" }, { ...vice, hardware: [{ body: "core", mass_g: 8 }] }],
    ["project_rod.py", { as: "hardware" }, { ...vice, for: "a stand" }],
    ["project_rod.py", {}],
  ]);
  assert.equal(pin.ready, true, JSON.stringify(pin.purpose.blocked));
  assert.ok(pin.purpose.loads.every((l) => !/pressing/.test(l.case)));
  assert.match(short.purpose.blocked.join(), /nothing carries Carried piece: 1\.0 mm from hardware:core/);
  assert.match(stand.purpose.blocked.join(), /holds something: list it in PURPOSE\["holds"\]/);
  assert.equal(asHeld.ready, true, "a pin listed as held still counts, and is pressed as before");
  assert.ok(asHeld.purpose.loads.some((l) => l.case.startsWith("gravity + 1.5 N pressing core, from the side that loads the tape most")));
});

test("two held bodies made from one shape keep their names", runtime, () => {
  const r = inspect("held_twins.py");
  assert.equal(r.ready, true, JSON.stringify(r.purpose.blocked));
  assert.deepEqual(r.purpose.requirements.filter((q) => q.requirement.startsWith("holds")).map((q) => q.status), ["pass", "pass"]);
});

test("a 3MF design with a broken use() assembly keeps its export and is not ready", runtime, () => {
  for (const [kase, fix, drawn] of [["no_desk", /^Model the desk as world:desk/, true], ["floating_tin", /^Put held:tin where it really rests/, true],
    ["raises", /^Fix use\(\) \(it raised RuntimeError: no pose\)/, false], ["project", /^Fix use\(\) \(it raised ValueError: use\(\) must return a build123d Shape/, false]]) {
    const r = stand(kase);
    assert.equal(r.valid, true);
    assert.equal(r.ready, false, kase);
    assert.match(r.purpose.blocked[0], fix);
    assert.equal(r.useRendered, drawn, kase);
  }
  const none = stand("parts", (s) => s.replace("def use():", "def used():"));
  assert.equal(none.ready, false);
  assert.match(none.purpose.blocked[0], /^Define use\(\) beside build\(\)/);
});

test("a 3MF design whose PURPOSE cannot be read is refused, not taken for one without a PURPOSE", runtime, () => {
  for (const [edit, why] of [[(s) => s.replace("PURPOSE = {", "PURPOSE: dict = {"), /^Fix PURPOSE: declare it as one plain top-level assignment/],
    [(s) => s.replace('"material": "PETG"', '"material": str("PETG")'), /^Fix PURPOSE: PURPOSE must be a literal dictionary/]]) {
    const r = stand("parts", edit);
    assert.equal(r.valid, true);
    assert.equal(r.ready, false);
    assert.equal(r.purpose.declared, false);
    assert.match(r.purpose.blocked[0], why);
  }
});

test("a 3MF project with no PURPOSE, in mesh mode or in a check run is as it was: no purpose, no ready, use() not called", runtime, () => {
  const undeclared = (s) => s.replace("PURPOSE = {", "NOTES = {");
  for (const r of [stand("raises", undeclared), inspect("project_stand.py", "mesh", {}, { case: "raises" }), inspect("project_stand.py", "solid", { role: "check" }, { case: "raises" })]) {
    assert.equal(r.valid, true);
    assert.equal(r.purpose, undefined);
    assert.equal(r.ready, undefined);
    assert.equal(r.renders.use, undefined);
    assert.ok(r.files.includes("part.project.json"));
    assert.ok(!r.files.some((f) => /\.use\.(step|error)$/.test(f)), r.files.join(", "));
  }
});

test("PURPOSE set in any form but one plain assignment is a declaration to fix; a name inside a function is not one", runtime, () => {
  const read = (source) => {
    const code = `import sys, json, tempfile, os; sys.path.insert(0, ${JSON.stringify(path.dirname(worker))}); from purpose import read
with tempfile.TemporaryDirectory() as d:
    f = os.path.join(d, "s.py"); open(f, "w").write(sys.argv[1]); print(json.dumps(read(f)))`;
    const r = spawnSync(python, ["-I", "-B", "-c", code, source], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  for (const source of ['if True:\n    PURPOSE = {"for": "x"}', "P, PURPOSE = {}, {}", "from x import PURPOSE", 'PURPOSE: dict = {"for": "x"}'])
    assert.match(read(source)[1] ?? "", /plain top-level assignment/, source);
  for (const source of ["P = {}", "def build():\n    PURPOSE = 1", 'x = "PURPOSE"  # PURPOSE']) assert.deepEqual(read(source), [null, null], source);
  assert.deepEqual(read('PURPOSE = {"for": "x"}'), [{ for: "x" }, null]);
});

// Three taped shelves under a 280 g cantilevered drill 130 mm wide: fits three pads (4800 mm^2) including cleavage/peel, fails two (3200 mm^2).
const shelves = (cases) => purposes(cases.map((p) => ["project_brackets.py", { third: true, wide: 130, ...p }, { holds: [{ body: "drill", mass_g: 280 }] }]));
const taped = (r) => r.purpose.requirements.filter((q) => /^tape on wall, sustained/.test(q.requirement)).map((q) => [Number(/over (\d+) mm\^2/.exec(q.says)[1]), q.status]);

test("a third shelf on the far side of a tipping load never lends tape, whether it or the load is stepped", runtime, () => {
  const heavy = (source) => source.replace('"mass_g": 800', '"mass_g": 1200');
  for (const step of [{ low: 0.4 }, { foot: 0.4 }]) {
    const r = inspect("project_brackets.py", "solid", {}, { third: true, wide: 130, drill_x: 12, ...step }, heavy);
    // The shelves print clear of each other, so that what is refused here is the tape and not the export.
    assert.equal(r.valid, true, JSON.stringify(r.problems));
    assert.equal(r.checks.watertight, true);
    assert.equal(r.mesh_components, 3);
    assert.equal(r.ready, false);
    assert.ok(r.purpose.blocked.every((b) => b.startsWith("Spread the tape")), r.purpose.blocked.join(" | "));
    assert.deepEqual(taped(r), [[3200, "fail"], [1600, "pass"]], JSON.stringify(r.purpose.requirements));
  }
});

test("level shelves bear a load where its own underside reaches them: a foot under it tips it off the far one", runtime, () => {
  // The foot stands on the middle shelf, 12 mm from under the drill's weight. However thin or narrow it is, and drawn a little high or sunk in, the drill comes down on two.
  const two = shelves([{ foot: 0.4 }, { foot: 0.4, drill_x: -12 }, { foot: 0.15 }, { foot: 0.05 }, { foot: 0.4, foot_wide: 4 }, { foot: 0.2, lift: 0.25 }, { foot: 0.3, lift: -0.1 }].map((p) => ({ drill_x: 12, ...p })));
  for (const r of two) {
    assert.equal(r.ready, false, r.said);
    assert.deepEqual(taped(r), [[3200, "fail"], [1600, "pass"]], r.said + JSON.stringify(r.purpose.requirements));
  }
  assert.deepEqual(two.slice(0, 2).map((r) => /Left bracket \+ (\w+)/.exec(find(r, "tape on wall, sustained").requirement)[1]), ["Right", "Third"], "the one on the side it tips to");
  const [level, over] = shelves([{ drill_x: 12 }, { foot: 0.4 }]);
  assert.deepEqual(taped(level), [[4800, "pass"]], "a flat drill lies on all three");
  assert.equal(level.ready, true, JSON.stringify(level.purpose.blocked));
  assert.deepEqual(taped(over), [[1600, "fail"], [1600, "pass"], [1600, "pass"]], "balanced on its foot, it is on one");
});

// A bar in bores with air all round it, more than counts as contact: nothing it is drawn lying on is under it.
const SETTLES = /^how (held|hardware):bar settles: .* whether it slides or rattles there was not checked$/;
const grams = (r, part) => r.purpose.loads.filter((l) => (l.part ?? "") === part && /^gravity( with .* held elsewhere)?$/.test(l.case)).map((l) => Math.round((l.force_n / 9.81) * 1000));

// A face-to-face strap can tie both ends only with an actual joint.
const fixedStrap={connections:["Left block","Right block"].map((block,i)=>({
  name:"seam "+i, by:"adhesive",between:[block,"Strap"]
}))};
const capturedFixture=p=>["project_captured.py",p,p.strap?fixedStrap:undefined];

test("cookbook designs using project_3mf pass their in-use checks in the pinned CAD runtime", runtime, async (t) => {
  // Exercise the actual examples even when CI only has CAD_PYTHON. This
  // covers generated script variants as well as standalone source files.
  const { cadExamples } = await import("../dist/cad/examples.js");
  const examples = cadExamples().filter(e => /\bproject_3mf\s*\(/.test(e.script));
  assert.ok(examples.length > 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-cookbook-use-"));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  for (const {name, script} of examples) {
    const file = path.join(dir, name + ".py");
    fs.writeFileSync(file, script);
    const result = inspect(file);
    const why = name + " " + JSON.stringify(result.purpose?.blocked ?? result.checks);
    assert.equal(result.valid, true, why);
    assert.equal(result.solid_count, result.mesh_solids, why);
    assert.equal(result.mesh_components, result.mesh_solids + result.internal_cavities, why);
    assert.equal(result.purpose.declared, true, why);
    assert.equal(result.ready, true, why);
    assert.ok(!result.purpose.gravity_stops?.some(stop => stop.status !== "pass"), why);
  }
});

test("a stopped socket supports a tapered tip, but a sliding bore or a distant floor cannot", runtime, () => {
  const [level, tilted, steep, horizontal, open, chute, sloping, loose, low] = purposes([
    {}, {angle: 11}, {angle: 52}, {open_bore: true, angle: 90},
    {open_bore: true}, {angle: 22, open_bore: true}, {angle: 52, open_bore: true},
    {play: 3}, {angle: 52, play: 3}
  ].map(params => ["project_captive_nib.py", params]));
  for (const good of [level, tilted]) {
    assert.equal(good.ready, true, JSON.stringify(good.purpose.blocked));
    assert.match(good.purpose.not_checked.join(" "), /Buffer.*Cup.*force/i);
    assert.equal(good.purpose.gravity_stops[0].member, "Buffer");
    assert.equal(good.purpose.gravity_stops[0].bearing, "Cup");
  }
  assert.equal(tilted.purpose.gravity_stops[0].directions.length, 2);
  assert.equal(steep.ready, true, JSON.stringify(steep.purpose.blocked));
  // The axis of a horizontal sleeve has no downhill component.
  assert.equal(horizontal.ready, true, JSON.stringify(horizontal.purpose.blocked));
  for (const unsupported of [open, chute, sloping, loose, low]) {
    assert.equal(unsupported.ready, false, unsupported.said);
    assert.match(find(unsupported,"part connections").says, /no load path/i);
    assert.equal(unsupported.purpose.gravity_stops, undefined);
  }
});

test("a sloped recess cannot keep a loose plaque by its roof or walls", runtime, () => {
  const angles = [15, 20, 29, 48];
  const cases = angles.flatMap(angle => [false, true].map(rim => ["project_plaque.py", {angle, rim}]));
  const rows = purposes(cases);
  for (let i = 0; i < rows.length; i += 2) {
    const loose = rows[i], stopped = rows[i + 1];
    assert.equal(loose.ready, false, loose.said);
    assert.match(find(loose, "part connections").says, /no load path.*Plaque/i);
    assert.equal(stopped.ready, true, JSON.stringify(stopped.purpose.blocked));
  }
});

test("a reference name cannot supply a mass for an external body in use()", runtime, () => {
  const [external] = purposes([["project_rod.py", {}, {for: "a moving guide", modelled_on: "a pin holder", holds: []}]]);
  assert.equal(external.ready, false);
  assert.match(find(external, "holds").says, /separate payload.*mass/);
});

test("an action described by a holder still needs the actual payload and mounting path", runtime, () => {
  const cases = [
    {for: "keeps my phone upright on the wall by the bed", modelled_on: "a magnetic phone holder"},
    {for: "keeps headphones off the desk", modelled_on: "a headphone hanger"},
  ];
  for (const result of purposes(cases.map(p => ["project_shelf_seat.py", {seat: "flat"}, {...p, mounts: null}]))) {
    assert.equal(result.ready, false, result.said);
    assert.match(find(result,"holds").says, /mass/);
    assert.match(find(result,"mounts").says, /into the world/);
  }
});

test("a nearly level sleeve relies on friction, never a geometric stop", runtime, () => {
  const angles = [0, 1, 10, 20, 30, 45];
  const rows = purposes(angles.map(angle => ["project_shelf_seat.py", {seat: "sleeve", angle}]));
  for (const [i, result] of rows.entries()) {
    const angle = angles[i], notes = result.purpose.not_checked.join(" ");
    assert.equal(result.ready, angle <= 20, JSON.stringify({angle, blocked: result.purpose.blocked}));
    if (!angle) {
      assert.doesNotMatch(notes, /downhill/);
    } else if (angle <= 20) {
      assert.match(notes, /Slide.*downhill.*sliding/i);
      const stop = result.purpose.gravity_stops[0];
      assert.equal(stop.status, "not_checked");
      assert.equal(stop.reason, "friction_required");
      assert.equal(stop.capacity_verified, false);
      near(stop.required_static_mu, Math.tan(angle * Math.PI / 180), 0.001, "inclined guide friction");
    } else {
      assert.match(find(result, "part connections").says, /no load path/i);
    }
  }
});

test("a loose segment on one ledge reports sliding and tipping separately", runtime, () => {
  const [slope, tip, flat] = purposes(["chute", "corner", "flat"].map(seat => ["project_shelf_seat.py", {seat}]));
  for (const result of [slope, tip, flat]) assert.equal(result.ready, true, JSON.stringify(result.purpose.blocked));
  assert.match(slope.purpose.not_checked.join(" "), /Slide.*downhill.*sliding/i);
  assert.match(tip.purpose.not_checked.join(" "), /centre of mass.*Slide.*tipping/i);
  assert.doesNotMatch(flat.purpose.not_checked.join(" "), /downhill path|projects beyond/);
});

test("a compound-angle bore needs an actual stop, including on off-centre contacts", runtime, () => {
  const axis = {yaw: 0, slope: 11, roll: 0, point: true};
  const [through, blind, shifted, press] = purposes([
    {open: true}, {}, {...axis, radius: 4.2, offset: 0.05}, {...axis, radius: 3.95},
  ].map(p => ["project_sloped_insert.py", p]));
  assert.equal(through.ready, false, through.said);
  assert.match(find(through, "part connections").says, /no load path.*Pin/i);
  for (const seat of [blind, shifted]) assert.equal(seat.ready, true, JSON.stringify(seat.purpose.blocked));
  assert.ok(blind.purpose.classes.includes("holder"));
  assert.match(blind.purpose.not_checked.join(" "), /no separate payload/i);
  assert.equal(press.purpose.gravity_stops[0].status, "not_checked");
  assert.equal(press.purpose.gravity_stops[0].reason, "initial_overlap");
  assert.match(press.purpose.not_checked.join(" "), /Pin.*unverified/i);
});

test("a failed stop check reports uncertainty for the seat and everything resting on it", runtime, () => {
  const checker = fileURLToPath(new URL("./cad_purpose_project_check.py", import.meta.url));
  const r = spawnSync(python, ["-I", "-B", "-c", `
import json, sys, tempfile
sys.path.insert(0, ${JSON.stringify(path.dirname(checker))})
from cad_purpose_project_check import purpose
import interlocks

def fail(*args, **kwargs):
    raise RuntimeError("forced BRep failure")

def inspect():
    with tempfile.TemporaryDirectory() as folder:
        return purpose("project_sloped_insert.py",
                       {"yaw": 0, "slope": 0, "roll": 0, "point": True, "cap": True}, folder)

full = inspect()
interlocks.MAX_TOTAL_BOOLEAN_OPS = 1
limited = inspect()
interlocks.verify_interface = fail
print(json.dumps([full, limited, inspect()]))
`], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const [p, limited, error] = JSON.parse(r.stdout.trim().split("\n").at(-1));
  assert.equal(p.ready, true, JSON.stringify(p.blocked));
  assert.equal(p.gravity_stops[0].status, "pass");
  assert.equal(limited.gravity_stops[0].reason, "untested_budget_exceeded");
  assert.equal(error.gravity_stops[0].reason, "probe_error");
  for (const result of [limited, error]) {
    assert.equal(result.gravity_stops[0].status, "not_checked");
    const check = result.requirements.find(x => x.requirement === "gravity stop");
    assert.equal(check.status, "not_checked");
    assert.match(check.says, /Cap/);
    assert.match(check.says, /Pin/);
    assert.doesNotMatch(JSON.stringify(result.requirements), /no load path/i);
  }
});

test("contact alone cannot hold a socket half or a vertical strap",runtime,()=>{
  const open=purposes([["project_captured.py",{strap:true}],["project_rod.py",{design:"ball"}]]);
  for(const r of open){
    assert.equal(r.ready,false);
    assert.match(find(r,"part connections").says,/no load path/i);
  }
});

test("a bar, tube or spring held loosely in bores or over a sleeve is carried by them, and its settling said to be unchecked", runtime, () => {
  const [rings, dip, stop, sleeve, close] = purposes([{}, { slope: 20 }, { slope: 45, design: "blind" }, { design: "sleeve", strap: true }, { air: 0.1 }].map(capturedFixture));
  for (const r of [rings, dip, stop, sleeve]) {
    assert.equal(r.ready, true, r.said + JSON.stringify(r.purpose.blocked));
    assert.equal(find(r, "support of"), undefined, r.said);
    assert.ok(r.purpose.not_checked.some((n) => SETTLES.test(n)), r.said + r.purpose.not_checked.join(" | "));
    assert.deepEqual(taped(r), [[3200, "pass"]], r.said);
  }
  // A close fit is contact as drawn: nothing to settle. The same bar, bought rather than held, weighs as much.
  assert.ok(!close.purpose.not_checked.some((n) => SETTLES.test(n)));
  assert.deepEqual(grams(close, ""), grams(rings, ""));
  const hardware = inspect("project_captured.py", "solid", {}, { design: "sleeve", strap: true }, (s) => s.replace('PURPOSE = {','PURPOSE = {'+JSON.stringify(fixedStrap).slice(1,-1)+',').replace('"holds": [{"body": "bar", "mass_g": 60}]', '"hardware": [{"body": "bar", "mass_g": 60}]').replace('"held:bar"', '"hardware:bar"'));
  assert.equal(hardware.valid, true, JSON.stringify(hardware.problems));
  assert.equal(hardware.purpose.ready, true, JSON.stringify(hardware.purpose.blocked));
  assert.ok(hardware.purpose.not_checked.some((n) => SETTLES.test(n)));
  assert.deepEqual(grams(hardware, ""), grams(sleeve, ""));
});

test("a pocket and a sleeve on separate tapes share no tube: either may have it, so each is checked with all of it", runtime, () => {
  const [r] = purposes([["project_captured.py", { design: "sleeve" }]]);
  assert.equal(r.ready, true, JSON.stringify(r.purpose.blocked));
  assert.deepEqual(taped(r).map(([area]) => area), [1600, 1600], JSON.stringify(r.purpose.requirements));
  for (const part of ["Left block", "Right block"]) {
    const [all, none] = grams(r, part);
    assert.ok(Math.abs(all - none - 60) <= 1, part + JSON.stringify(r.purpose.loads));
  }
  assert.ok(r.purpose.not_checked.some((n) => /which of the pieces that touch held:bar carries it/.test(n)));
});

test("shelves with rounded edges, or round bars, bear a load by the same gaps as square ones", runtime, () => {
  const cases = [1, 4].flatMap((edge) => [{ foot: 0.15 }, { foot: 0.4 }, { low: 0.15 }, {}].map((p) => ({ edge, drill_x: 12, ...p })));
  for (const [i, r] of shelves(cases).entries()) {
    const level = i % 4 === 3;
    assert.deepEqual(taped(r), level ? [[4800, "pass"]] : [[3200, "fail"], [1600, "pass"]], r.said + JSON.stringify(r.purpose.requirements));
    assert.equal(r.ready, level, r.said);
  }
});

test("a loose bar that would slide out, or that one tape has to hold down on another, is not carried", runtime, () => {
  const loose = { length: 200, bar_x: 55 };           // its middle is past both blocks: the far one holds its end down
  // Friction on its own weight holds it to 21.8 degrees (0.4), so not at 25; the test above has it at 20.
  // A bore drawn to the bar's own size, or under it, still prints with some air: that proves no clamp.
  const airs = [0.3, 0.1, 0, -0.05], all = purposes([...airs.map((air) => ({ ...loose, air })), ...airs.map((air) => ({ ...loose, air, strap: true })), { slope: 25 }, { slope: 45, length: 160 }].map(capturedFixture));
  const tied = all.splice(airs.length, airs.length);
  for (const r of all) {
    assert.equal(r.ready, false, r.said);
    assert.equal(find(r, "support of held:bar")?.status, "not_modelled", r.said + JSON.stringify(r.purpose.requirements));
    assert.ok(!r.purpose.not_checked.some((n) => SETTLES.test(n)), r.said);
  }
  for (const r of tied) assert.equal(r.ready, true, "one structure holds both ends, loose or pressed in: " + r.said + JSON.stringify(r.purpose.blocked));
});

test("purpose distinguishes explicitly declared material from an unassigned density scenario", () => {
  const cadDir = fileURLToPath(new URL("../src/cad/", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-purpose-mat-"));
  try {
    const runPy = (scriptBody) => {
      const scriptPath = path.join(dir, "case.py");
      fs.writeFileSync(scriptPath, scriptBody);
      const code = [
        "import json, sys, types",
        "sys.modules.setdefault('numpy', types.ModuleType('numpy'))",
        "sys.path.insert(0, sys.argv[1])",
        "import purpose",
        "p, err = purpose.read(sys.argv[2])",
        "assert err is None, err",
        "compiled = purpose.compile_purpose(p)",
        "inspected = purpose.inspect_purpose({'output': sys.argv[3], 'name': 'part', 'script': sys.argv[2], 'mode': 'solid'})",
        "print(json.dumps({'compiled': {'material': compiled['material'], 'material_declared': compiled['material_declared'], 'density': compiled['density']}, 'inspected': {'material': inspected['material'], 'material_declared': inspected['material_declared']}}))",
      ].join("\n");
      const r = spawnSync("python3", ["-I", "-B", "-c", code, cadDir, scriptPath, dir], { encoding: "utf8", timeout: 15000 });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };

    const omitted = runPy('PURPOSE = {"for": "protective camera case", "modelled_on": "silicone bumper"}\n');
    assert.equal(omitted.compiled.material, "unspecified");
    assert.equal(omitted.compiled.material_declared, false);
    assert.equal(omitted.inspected.material, "unspecified");
    assert.equal(omitted.inspected.material_declared, false);

    const blank = runPy('PURPOSE = {"for": "protective camera case", "modelled_on": "silicone bumper", "material": "   "}\n');
    assert.equal(blank.compiled.material, "unspecified");
    assert.equal(blank.compiled.material_declared, false);
    assert.equal(blank.inspected.material_declared, false);

    const explicitPla = runPy('PURPOSE = {"for": "desktop tray", "modelled_on": "valet tray", "material": "PLA"}\n');
    assert.equal(explicitPla.compiled.material, "pla");
    assert.equal(explicitPla.compiled.material_declared, true);
    assert.equal(explicitPla.inspected.material, "pla");
    assert.equal(explicitPla.inspected.material_declared, true);

    const explicitTpu = runPy('PURPOSE = {"for": "protective camera case", "modelled_on": "silicone bumper", "material": "TPU"}\n');
    assert.equal(explicitTpu.compiled.material, "tpu");
    assert.equal(explicitTpu.compiled.material_declared, true);
    assert.equal(explicitTpu.compiled.density, 1.21);
    assert.equal(explicitTpu.inspected.material, "tpu");
    assert.equal(explicitTpu.inspected.material_declared, true);

    const gradedTpu = runPy('PURPOSE = {"for": "protective camera case", "modelled_on": "silicone bumper", "material": "TPU 95A"}\n');
    assert.equal(gradedTpu.compiled.material, "tpu 95a");
    assert.equal(gradedTpu.compiled.material_declared, true);
    assert.equal(gradedTpu.compiled.density, 1.22);
    assert.equal(gradedTpu.inspected.material, "tpu 95a");
    assert.equal(gradedTpu.inspected.material_declared, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("purpose resolves graded TPU Shore densities across whitespace and hyphen spellings", () => {
  const cadDir = fileURLToPath(new URL("../src/cad/", import.meta.url));
  const cases = [
    ["TPU", 1.21],
    ["TPU 75A", 1.17],
    ["TPU75A", 1.17],
    ["TPU-75A", 1.17],
    ["TPU 85A", 1.18],
    ["TPU85A", 1.18],
    ["Bambu TPU 85A", 1.18],
    ["TPU 90A", 1.24],
    ["TPU-90A", 1.24],
    ["TPU90A", 1.24],
    ["TPU 95A", 1.22],
    ["TPU 95A HF", 1.22],
    ["TPU-95A-HF", 1.22],
    ["TPU95A", 1.22],
    ["TPU for AMS", 1.26],
    ["TPU-for-AMS", 1.26],
    ["TPU AMS", 1.26],
    ["TPU 68D", 1.26],
    ["TPU68D", 1.26],
    ["Bambu TPU for AMS", 1.26],
  ];
  const code = [
    "import json, sys, types",
    "sys.modules.setdefault('numpy', types.ModuleType('numpy'))",
    "sys.path.insert(0, sys.argv[1])",
    "import purpose",
    "cases = json.loads(sys.argv[2])",
    "out = []",
    "for mat, expected in cases:",
    "    c = purpose.compile_purpose({'for': 'protective pouch', 'modelled_on': 'silicone pouch', 'material': mat})",
    "    out.append({'input': mat, 'material': c['material'], 'material_declared': c['material_declared'], 'density': c['density'], 'expected': expected})",
    "print(json.dumps(out))",
  ].join("\n");
  const r = spawnSync("python3", ["-I", "-B", "-c", code, cadDir, JSON.stringify(cases)], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  for (const row of JSON.parse(r.stdout)) {
    assert.equal(row.material_declared, true, row.input);
    assert.equal(row.density, row.expected, `${row.input}: got ${row.density}, expected ${row.expected}`);
  }
});

test("3MF assemblies preserve exact graded TPU densities (75A/85A/90A/95A HF/68D/TPU for AMS) in mass and CoM", runtime, () => {
  const beam = (rho) => [rho, 12, 0], blocks = (left, right) => [[left, 16, -50], [right, 16, 50]];
  const { PC, TPU75A, TPU85A, TPU90A, TPU95A, TPUAMS } = RHO;
  const [t90, t95hf, tams, t68d, t85, t75] = purposes([
    balance({ materials: "PC,PC,TPU 90A" }, { material: "TPU" }),
    balance({ materials: "PC,PC,TPU 95A HF" }, { material: "TPU 95A HF" }),
    balance({ materials: "PC,PC,TPU for AMS" }, { material: "TPU 68D" }),
    balance({ materials: "PC,PC,TPU 68D" }),
    balance({ materials: "PC,PC,TPU 85A" }),
    balance({ materials: "PC,PC,TPU 75A" }),
  ]);
  weighed(t90, rests(PC, beam(PC), ...blocks(PC, TPU90A)), [["Foot", "PC", 7.2], ["Beam", "PC", 14.4], ["Left", "PC", 19.2], ["Right", "TPU 90A", 19.84]]);
  weighed(t95hf, rests(PC, beam(PC), ...blocks(PC, TPU95A)), [["Foot", "PC", 7.2], ["Beam", "PC", 14.4], ["Left", "PC", 19.2], ["Right", "TPU 95A HF", 19.52]]);
  weighed(tams, rests(PC, beam(PC), ...blocks(PC, TPUAMS)), [["Foot", "PC", 7.2], ["Beam", "PC", 14.4], ["Left", "PC", 19.2], ["Right", "TPU for AMS", 20.16]]);
  weighed(t68d, rests(PC, beam(PC), ...blocks(PC, TPUAMS)), [["Foot", "PC", 7.2], ["Beam", "PC", 14.4], ["Left", "PC", 19.2], ["Right", "TPU 68D", 20.16]]);
  weighed(t85, rests(PC, beam(PC), ...blocks(PC, TPU85A)), [["Foot", "PC", 7.2], ["Beam", "PC", 14.4], ["Left", "PC", 19.2], ["Right", "TPU 85A", 18.88]]);
  weighed(t75, rests(PC, beam(PC), ...blocks(PC, TPU75A)), [["Foot", "PC", 7.2], ["Beam", "PC", 14.4], ["Left", "PC", 19.2], ["Right", "TPU 75A", 18.72]]);
});

test("joint checks keep declared jolt_g even when an ambiguous-carrier held body is present", runtime, () => {
  // Two separate wall-taped blocks both touching held:bar (so doubts is non-empty), plus a joint on Left block with jolt_g: 0.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-purpose-jolt-"));
  try {
    const scriptPath = path.join(dir, "jolt_joint.py");
    fs.writeFileSync(scriptPath, `
from build123d import Box, Compound, Pos
P = {"jolt": 0.0}
PURPOSE = {
  "for": "indoor wall brackets with a hinged lip",
  "modelled_on": "indoor bracket",
  "jolt_g": {"$param": "jolt"},
  "holds": [{"body": "box", "mass_g": 60}],
  "mounts": [{"body": "wall", "by": "tape"}],
  "joints": [{"name": "hinge", "between": ["Left", "Arm"], "holds_nm": 2.0}]
}
def left_shape():
  return Pos(0, 4, 0) * Box(40, 8, 40) + Pos(16, 16, 0) * Box(8, 24, 16)
def right_shape():
  return Pos(0, 4, 0) * Box(40, 8, 40) + Pos(-16, 16, 0) * Box(8, 24, 16)
def arm_shape():
  return Box(12, 30, 12)
def build():
  p = project_3mf(materials=["PLA"])
  p.add_part(Pos(-80, 0, 0) * left_shape(), name="Left", object="Left", filament=1)
  p.add_part(Pos(0, 0, 0) * arm_shape(), name="Arm", object="Arm", filament=1)
  p.add_part(Pos(80, 0, 0) * right_shape(), name="Right", object="Right", filament=1)
  return p
def use():
  left = Pos(-30, 0, 0) * left_shape(); left.label = "Left"
  right = Pos(30, 0, 0) * right_shape(); right.label = "Right"
  arm = Pos(-30, 23, 0) * arm_shape(); arm.label = "Arm"
  # Held box sits between Left and Right cheeks on their sides (ambiguous carrier -> doubts non-empty).
  held = Pos(0, 16, 0) * Box(20, 16, 16); held.label = "held:box"
  wall = Pos(0, -10, 0) * Box(400, 20, 300); wall.label = "world:wall"
  return Compound(children=[left, arm, right, held, wall])
`);
    const zero = inspect(scriptPath, "solid", {}, { jolt: 0.0 });
    const shock = inspect(scriptPath, "solid", {}, { jolt: 1.5 });
    const zeroJointLoads = zero.purpose.loads.filter((l) => l.joint === "hinge");
    const shockJointLoads = shock.purpose.loads.filter((l) => l.joint === "hinge");
    assert.ok(zeroJointLoads.length >= 1, JSON.stringify(zero.purpose.requirements));
    assert.ok(zeroJointLoads.every((l) => !/ g from /.test(l.case)), "jolt_g: 0 must not fabricate a shock from loop index j: " + JSON.stringify(zeroJointLoads));
    assert.ok(shockJointLoads.some((l) => l.case.startsWith("gravity + 1.5 g from")), JSON.stringify(shockJointLoads));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("motion checks fail when a motion separates bodies fused into one printed solid, and pass when they translate or rotate together", runtime, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-purpose-fused-motion-"));
  try {
    const mkScript = (tag, movers, pathSpec) => {
      const p = path.join(dir, `${tag}.py`);
      fs.writeFileSync(p, `
from build123d import Box, Compound, Pos
P = {}
PURPOSE = {
  "for": "a two-colour tile tested in motion",
  "modelled_on": "a coaster",
  "motions": [{"name": "move", "movers": ${movers}, "path": ${pathSpec}}]
}
def build():
  proj = project_3mf(materials=["PLA", "PETG"])
  proj.add_part(Pos(0, 0, 2) * Box(40, 40, 4), name="Base", object="Tile", filament=1)
  proj.add_part(Pos(0, 0, 5) * Box(20, 20, 2), name="Inlay", object="Tile", filament=2)
  return proj
def use():
  base = Pos(0, 0, 2) * Box(40, 40, 4); base.label = "Base"
  inlay = Pos(0, 0, 5) * Box(20, 20, 2); inlay.label = "Inlay"
  obstacle = Pos(0, 0, -50) * Box(120, 120, 4); obstacle.label = "world:bench"
  return Compound(children=[base, inlay, obstacle])
`);
      return p;
    };
    const split = inspect(mkScript("split", '{"s": ["Inlay"]}', '[{"s": [0, 0, 0]}, {"s": [10, 0, 0]}]'));
    assert.equal(split.ready, false);
    assert.equal(find(split, "motion move: printed pieces stay whole")?.status, "fail", JSON.stringify(split.purpose.requirements));
    const together = inspect(mkScript("together", '{"s": ["Base", "Inlay"]}', '[{"s": [0, 0, 0]}, {"s": [10, 0, 0]}]'));
    assert.equal(together.ready, true, JSON.stringify(together.purpose.blocked));
    const rotated = inspect(mkScript("rotated", '{"s": {"bodies": ["Base", "Inlay"], "axes": [[0, 0, 1]], "about": [0, 0, 0]}}', '[{"s": [0, 0, 0, 0]}, {"s": [0, 0, 0, 90]}]'));
    assert.equal(rotated.ready, true, JSON.stringify(rotated.purpose.blocked));
    // Rotating only the inlay by 1440 degrees must NOT alias to identity at sampled poses.
    const spin1440 = inspect(mkScript("spin1440", '{"s": {"bodies": ["Inlay"], "axes": [[0, 0, 1]], "about": [0, 0, 0]}}', '[{"s": [0, 0, 0, 0]}, {"s": [0, 0, 0, 1440]}]'));
    assert.equal(spin1440.ready, false);
    assert.equal(find(spin1440, "motion move: printed pieces stay whole")?.status, "fail", JSON.stringify(spin1440.purpose.requirements));
    // Large angle paths differing by 0.017 deg (1800 vs 1800.017) must NOT pass via relative tolerance rtol=1e-5.
    const drift1800 = inspect(mkScript("drift1800", '{"a": {"bodies": ["Base"], "axes": [[0, 0, 1]], "about": [0, 0, 0]}, "b": {"bodies": ["Inlay"], "axes": [[0, 0, 1]], "about": [0, 0, 0]}}', '[{"a": [0, 0, 0, 0], "b": [0, 0, 0, 0]}, {"a": [0, 0, 0, 1800], "b": [0, 0, 0, 1800.017]}]'));
    assert.equal(drift1800.ready, false);
    assert.equal(find(drift1800, "motion move: printed pieces stay whole")?.status, "fail", JSON.stringify(drift1800.purpose.requirements));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutating a 3MF part STL, removing a face, or substituting both parts.step and 0.stl invalidates verification", runtime, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-purpose-stl-tamper-"));
  try {
    const scriptPath = path.join(dir, "tamper.py");
    fs.writeFileSync(scriptPath, `
from build123d import Box, Compound, Pos
P = {}
PURPOSE = {
  "for": "a desk tray",
  "modelled_on": "valet tray",
  "mounts": [{"body": "desk", "by": "rests"}]
}
def build():
  proj = project_3mf(materials=["PLA"])
  proj.add_part(Pos(0, 0, 5) * Box(40, 40, 10), name="Tray", object="Tray", filament=1)
  return proj
def use():
  tray = Pos(0, 0, 5) * Box(40, 40, 10); tray.label = "Tray"
  desk = Pos(0, 0, -5) * Box(200, 200, 10); desk.label = "world:desk"
  return Compound(children=[tray, desk])
`);
    // 1. Shift the exported printable part STL after build() wrote it.
    const shifted = inspect(scriptPath, "solid", {}, {}, undefined, (runDir) => {
      const target = path.join(runDir, "part.parts", "0.stl");
      const raw = fs.readFileSync(target);
      const count = raw.readUInt32LE(80);
      for (let i = 84; i < 84 + 50 * count; i += 50) {
        for (const off of [12, 24, 36]) raw.writeFloatLE(raw.readFloatLE(i + off) + 15, i + off);
      }
      fs.writeFileSync(target, raw);
    });
    assert.equal(shifted.ready, false);
    assert.equal(shifted._part_stls_verified, false);
    assert.equal(find(shifted, "printable part meshes")?.status, "fail", JSON.stringify(shifted.purpose.requirements));

    // 2. Drop one triangle/face from 0.stl so it is no longer watertight.
    const openMesh = inspect(scriptPath, "solid", {}, {}, undefined, (runDir) => {
      const target = path.join(runDir, "part.parts", "0.stl");
      const raw = fs.readFileSync(target);
      const count = raw.readUInt32LE(80);
      assert.ok(count > 2);
      const truncated = Buffer.from(raw.subarray(0, 84 + 50 * (count - 1)));
      truncated.writeUInt32LE(count - 1, 80);
      fs.writeFileSync(target, truncated);
    });
    assert.equal(openMesh.ready, false);
    assert.equal(openMesh._part_stls_verified, false);
    assert.match(find(openMesh, "printable part meshes")?.says ?? "", /watertight/i);

    // 3. Substitute BOTH parts.step and 0.stl with a 10 mm tray while leaving 40 mm part.step intact.
    const substituted = inspect(scriptPath, "solid", {}, {}, undefined, (runDir) => {
      const code = `from build123d import Box, Compound, Pos, export_step, export_stl
small = Pos(0, 0, 5) * Box(10, 10, 10)
export_stl(small, ${JSON.stringify(path.join(runDir, "part.parts", "0.stl"))})
export_step(Compound(children=[small]), ${JSON.stringify(path.join(runDir, "part.parts", "parts.step"))})`;
      const r = spawnSync(python, ["-I", "-B", "-c", code], { encoding: "utf8", timeout: 60000 });
      assert.equal(r.status, 0, r.stderr);
    });
    assert.equal(substituted.ready, false);
    assert.equal(substituted._part_stls_verified, false);
    assert.match(find(substituted, "printable part meshes")?.says ?? "", /model\.step/i);

    // 4. Replace the 40 mm tray in BOTH parts.step and 0.stl with two disconnected halves separated by a 0.32 mm gap.
    const splitTray = inspect(scriptPath, "solid", {}, {}, undefined, (runDir) => {
      const code = `from build123d import Box, Compound, Pos, export_step, export_stl
halves = Compound(children=[Pos(-10.08, 0, 5) * Box(19.84, 40, 10), Pos(10.08, 0, 5) * Box(19.84, 40, 10)])
export_stl(halves, ${JSON.stringify(path.join(runDir, "part.parts", "0.stl"))})
export_step(Compound(children=[halves]), ${JSON.stringify(path.join(runDir, "part.parts", "parts.step"))})`;
      const r = spawnSync(python, ["-I", "-B", "-c", code], { encoding: "utf8", timeout: 60000 });
      assert.equal(r.status, 0, r.stderr);
    });
    assert.equal(splitTray.ready, false);
    assert.equal(splitTray._part_stls_verified, false);
    assert.match(find(splitTray, "printable part meshes")?.says ?? "", /connected solid|model\.step/i);

    // 5. Keep BOTH STEP files intact for a thin 40x40x0.8 mm plate while replacing ONLY 0.stl with two watertight halves separated by 0.32 mm.
    const thinPlatePath = path.join(dir, "thin_plate.py");
    fs.writeFileSync(thinPlatePath, `
from build123d import Box, Compound, Pos
P = {}
PURPOSE = {
  "for": "a thin desk coaster plate",
  "modelled_on": "coaster",
  "mounts": [{"body": "desk", "by": "rests"}]
}
def build():
  proj = project_3mf(materials=["PLA"])
  proj.add_part(Pos(0, 0, 0.4) * Box(40, 40, 0.8), name="Plate", object="Plate", filament=1)
  return proj
def use():
  plate = Pos(0, 0, 0.4) * Box(40, 40, 0.8); plate.label = "Plate"
  desk = Pos(0, 0, -5) * Box(200, 200, 10); desk.label = "world:desk"
  return Compound(children=[plate, desk])
`);
    const stlOnlySplit = inspect(thinPlatePath, "solid", {}, {}, undefined, (runDir) => {
      const code = `from build123d import Box, Compound, Pos, export_stl
halves = Compound(children=[Pos(-10.08, 0, 0.4) * Box(19.84, 40, 0.8), Pos(10.08, 0, 0.4) * Box(19.84, 40, 0.8)])
export_stl(halves, ${JSON.stringify(path.join(runDir, "part.parts", "0.stl"))})`;
      const r = spawnSync(python, ["-I", "-B", "-c", code], { encoding: "utf8", timeout: 60000 });
      assert.equal(r.status, 0, r.stderr);
    });
    assert.equal(stlOnlySplit.ready, false);
    assert.equal(stlOnlySplit._part_stls_verified, false);
    assert.match(find(stlOnlySplit, "printable part meshes")?.says ?? "", /connected mesh component/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("symlinked and >1 MiB sidecar project manifests are refused by purpose.py and structural_binding.py", runtime, () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cad-outside-"));
  try {
    const outsideManifest = path.join(outside, "evil.project.json");
    fs.writeFileSync(outsideManifest, JSON.stringify({ version: 1, objects: [], materials: ["PLA"] }));
    const sym = inspect(barFile, "solid", {}, { ...couponP, new_project: true }, undefined, (runDir) => {
      fs.unlinkSync(path.join(runDir, "part.project.json"));
      fs.symlinkSync(outsideManifest, path.join(runDir, "part.project.json"));
    });
    assert.equal(sym.ready, false);
    assert.match(sym.purpose.blocked.join(" "), /symlink/i);
    assert.equal(sym.purpose.structural.status, "refused");
    assert.match(sym.purpose.structural.refusal.message, /symlink/i);

    const huge = inspect(barFile, "solid", {}, { ...couponP, new_project: true }, undefined, (runDir) => {
      const orig = JSON.parse(fs.readFileSync(path.join(runDir, "part.project.json"), "utf8"));
      orig.pad = "x".repeat(1024 * 1024 + 256);
      fs.writeFileSync(path.join(runDir, "part.project.json"), JSON.stringify(orig));
    });
    assert.equal(huge.ready, false);
    assert.match(huge.purpose.blocked.join(" "), /exceeds/i);
    assert.equal(huge.purpose.structural.status, "refused");
    assert.match(huge.purpose.structural.refusal.message, /exceeds/i);

    const mixed = inspect(barFile, "solid", {}, { ...couponP, new_project: true }, undefined, (runDir) => {
      const orig = JSON.parse(fs.readFileSync(path.join(runDir, "part.project.json"), "utf8"));
      orig.base = "kit";
      orig.edits = [];
      fs.writeFileSync(path.join(runDir, "part.project.json"), JSON.stringify(orig));
    });
    assert.equal(mixed.ready, false);
    assert.match(mixed.purpose.blocked.join(" "), /mix objects with base or edits/i);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("use() cannot silently drop a payload, count it twice or bury one in another", runtime, () => {
  const change = (from,to) => inspect("held_twins.py","solid",{},{},s=>s.replace(from,to));
  const missed = change(', {"body": "right", "mass_g": 100}', "");
  assert.equal(missed.ready, false);
  assert.match(missed.purpose.blocked.join(" "), /held:right/);
  const repeated = change('"right", "mass_g"', '"left", "mass_g"');
  assert.equal(repeated.ready, false);
  assert.match(repeated.purpose.blocked.join(" "), /once|duplicate/i);
  const duplicate = change("held:right","held:left");
  assert.match(duplicate.purpose.blocked.join(" "), /held:left/);
  const overlapping = change("Pos(25, 0, 18)", "Pos(-20, 0, 18)");
  assert.equal(overlapping.ready, false);
  assert.match(overlapping.purpose.blocked.join(" "), /held:left.*held:right/);
});

test("a mistyped service load, eye or reach cannot become a smaller default", runtime, () => {
  const r = spawnSync(python,["-I","-B","-c",`
import sys
sys.path.insert(0,sys.argv[1])
from purpose import compile_purpose
for key, value in [('jolt_g','5'),('jolt_g',-4),('press_n',True),('press_n','80 N'),
                   ('reach_mm','500'),('reach_mm',0),('user',[0,1,True]),('faces','phone'),
                   ('faces',{'body':'phone','within_deg':-1}),('faces',{'body':'phone','within_deg':'5'})]:
    try:
        out=compile_purpose({'for':'test','modelled_on':'sample',key:value})
    except ValueError as e:
        assert key in str(e), str(e)
    else:
        assert any(error for name,error in out['requirements'] if name==key), (key,value)
`,path.dirname(worker)],{encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
});

test("a tape sizing check cannot verify adhesive capacity or treat edge peel as static shear", runtime, () => {
  const [small,larger,heavy] = purposes([["project_brackets.py",{}], ["load_arm.py",{}],
    ["project_brackets.py",{third:true,wide:130,drill_x:12},{holds:[{body:"drill",mass_g:1200}]}]]);
  assert.deepEqual(taped(heavy), [[4800,"fail"]]);
  const under = find(small,"tape on wall, sustained");
  assert.equal(under.status,"fail",under.says);
  assert.ok(under.reference_area_mm2 > 800 * 5.7);
  assert.match(under.says,/area/i);
  const tape = find(larger,"tape on wall, sustained");
  assert.equal(tape.status,"pass",tape.says);
  assert.equal(tape.unverified_capacity,true);
  assert.doesNotMatch(tape.says,/allowed/);
  assert.match(tape.says,/unverified/);
  assert.match(tape.source,/3m\.com/);
  assert.ok(larger.purpose.not_checked.some(n=>/peel/i.test(n)));
});

test("a sideways push can spin a stand without translating it or tipping it",runtime,()=>{
  const r=spawnSync(python,["-I","-B","-c",`
import sys,numpy as np
sys.path.insert(0,sys.argv[1])
from purpose import _Contact
sq=np.array([[-10,-10,0],[10,-10,0],[10,10,0],[-10,10,0]],float)
g={'area':400.,'centroid':np.zeros(3),'normal':np.array([0,0,-1.]),'tri':sq[[[0,1,2],[0,2,3]]],'static_mu':.4}
c=_Contact(g,'rests',[('load',1000.,np.zeros(3))])
F=np.array([0.,0.,-10.])
push=np.array([0.,1.,0.])
M=np.zeros(3)
for side in [-1,1]:
    # Even all 10 N at a radius of sqrt(200) can supply < 57 N mm.
    p=np.array([100.*side,0.,0.])
    row=c.row(*c.press(F,M,p,push))
    assert not row['tips'] and row['slides'] and row['required_static_mu']>.70, row
    assert abs(row['twist_n_mm']-100)<1e-8
    pressed=c.worst_presses(F,M,np.array([M,p]),np.array([push,push]))
    assert any(k==1 for _,k in pressed), pressed
    # A single force through the centre of pressure demands no friction couple,
    # even off-centre. Tipping onset at the actual edge has no restoring margin.
    load=F+push
    line=c.row(load,np.cross(np.array([5.*side,0.,0.]),load))
    assert not line['tips'] and not line['slides'] and abs(line['required_static_mu']-.1)<1e-9, line
    assert c.row(F,np.cross(np.array([10.*side,0.,0.]),F))['tips']
`,path.dirname(worker)],{encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
});

test("duplicate, overwritten or misspelled PURPOSE data cannot silently weaken a load",runtime,()=>{
  const r=spawnSync(python,["-I","-B","-c",`
import sys,tempfile,pathlib
sys.path.insert(0,sys.argv[1])
from purpose import read,compile_purpose
with tempfile.TemporaryDirectory() as tmp:
    file=pathlib.Path(tmp)/'case.py'
    for text in ["PURPOSE={'holds':[{'body':'cup','mass_g':500,'mass_g':50}]}",
                 "PURPOSE={}\\nif True: PURPOSE={'jolt_g':10}",
                 "PURPOSE={}\\nPURPOSE['jolt_g']=9", "PURPOSE={}\\nPURPOSE.update({'jolt_g':9})"]:
        file.write_text(text)
        assert read(file)[1], text
for data in [{'user':[0,0,1],'reach_mm':200},{'user':[0,0,1],'faces':{}},{'press_n':10},{'jolts_g':7},{'press_N':110},{'for':True},{'mounts':{}},{'holds':False},
             {'mounts':[{'body':'desk','by':'rests','static_muu':.08}]},
             {'mounts':[{'body':'wall','by':'tape'},{'body':'wall','by':'tape'}]}]:
    try:
        out=compile_purpose({'for':'assembly','modelled_on':'sample',**data})
        assert any(error for _,error in out['requirements']), data
    except ValueError: pass
`,path.dirname(worker)],{encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
});

test("parallel pads on different levels cannot be merged into one bearing or adhesive plane",runtime,()=>{
  for(const by of ["rests","tape"]){
    const r=inspect("shelf_base.py", "solid", {}, {}, s=>s.replaceAll('tray','block').replace('"by": "rests"', '"by": "'+by+'"')
      .replace("return Pos(0, 0, 2.5) * Box(100, 60, 5)", "return Pos(0,0,10)*Box(100,60,4) + Pos(-30,0,4)*Box(20,20,8) + Pos(30,0,6)*Box(20,20,4)")
      .replace("base = Pos(0, 0, 0 + 2.5) * Box(100, 60, 5)", "base = build()")
      .replace("Pos(0, 0, -10) * Box(300, 20, 20)", "Pos(0,0,-10)*Box(300,120,20) + Pos(30,0,2)*Box(50,70,4)"));
    assert.equal(r.valid,true,r.said);
    assert.equal(r.ready,false,JSON.stringify(r.purpose.requirements));
    assert.ok(r.purpose.requirements.some(q=>q.status==="not_modelled" && /plane|flat patch/.test(q.says)),JSON.stringify(r.purpose));
  }
});

test("a structural weight load follows the actual held object's centre of mass and cannot be counted twice", runtime, ()=>{
  const runLoad=(point,{repeat=false,z=13,normal=[0,0,1],edit=""}={})=>bar({},s=>{
    const weight='{"name":"gravity", "weight_of":"load", "normal":'+JSON.stringify(normal)+(point?', "point_mm":'+point:'')+'}';
    return s.replace('"structural":{"body"', '"holds":[{"body":"load","mass_g":10}], "structural":{"duty":"instantaneous","body"')
      .replace(/"loads":\[.*\],/,'"loads":['+weight+(repeat?','+weight.replace('"gravity"','"duplicate"'):'')+'],')
      .replaceAll('"can_pull":False','"can_pull":True')
      .replace('    return Compound(children=[b])','    weight = Pos(-5,20,'+z+')*Box(8,20,10)'+edit+'; weight.label="held:load"\n    return Compound(children=[b, weight])');
  }).purpose;
  const weigh=(...args)=>runLoad(...args).structural;
  const misplaced=weigh("[-5,5,8]");
  assert.equal(misplaced.status,"refused");
  assert.match(misplaced.refusal.message,/line of action/);
  assert.match(weigh("[-5,20,8]",{repeat:true}).refusal.message,/once/);
  for(const [point,z] of [[null,13],["[-5,20,8]",8]]){
    const result=weigh(point);
    assert.equal(result.status,"ok",JSON.stringify(result.refusal));
    assert.deepEqual(result.loads[0].point_mm.map(v=>Math.round(v)),[-5,20,z]);
    assert.equal(result.loads[0].weight_of,"load");
    assert.equal(result.loads[0].area_mm2,160,"8 × 20 mm footprint on a 10 × 40 mm bar");
    assert.match(result.loads[0].contact_basis,/shared horizontal footprint/);
    assert.ok(Math.abs(result.loads[0].force_n[2]+.0981)<1e-4);
  }
  const bored=weigh(null,{edit:" - Pos(-5,20,13)*Box(2,8,20)"});
  assert.equal(bored.status,"ok",JSON.stringify(bored.refusal));
  assert.equal(bored.loads[0].area_mm2,144,"the bore transmits no pressure");
  assert.match(weigh(null,{normal:[0,1,0]}).refusal.message,/upward horizontal seat/);
  const gap=runLoad(null,{z:13.2});
  assert.match(gap.structural.refusal.message,/no flat face on the selected seat/);
  const contact=gap.requirements.find(row=>row.contact_body==="load");
  assert.equal(contact.unverified_contact,true);
  near(contact.gap_mm,.2,1e-6);
  // COM is still above the footprint, but too far from its centre for full linear bearing.
  const eccentric=weigh(null,{edit:" + Pos(-5,32,20)*Box(8,22,8)"});
  assert.equal(eccentric.refusal.code,"load-would-lift");
  assert.equal(eccentric.displacement,null);
});

test("counterweight threshold keeps payload and hardware fixed, checks every edge and re-optimises shocks", runtime, () => {
  const result = spawnSync(python, ["-I", "-B", "-c", `
import sys, math, numpy as np
sys.path.insert(0,sys.argv[1])
from purpose import _Contact, G
ring=np.array([[-20,-20,0],[20,-20,0],[20,20,0],[-20,20,0]],float)
g=dict(area=1600.,centroid=np.zeros(3),normal=np.array([0,0,-1.]),tri=ring[[[0,1,2],[0,2,3]]])
body=[('foot',200.,np.array([0.,0.,15.])),('stem',200.,np.array([0.,0.,15.]))]
def limit(fixed,j=0.,force=()):
    return _Contact(g,'rests',body+fixed).balance_limit(body,fixed,j,force)
# A thin reserve and the same overhang must never both be reported as 0.0 mm.
stand=_Contact(g,'rests',body)
for x in (19.998,20.,20.002):
    down=np.array([0.,0.,-1.])
    row=stand.row(down,np.cross(np.array([x,0.,0.]),down))
    assert row['tips']==(x>=20.) and abs(row['tip_margin_mm']-(20.-x))<1.e-10, row
# The moment of a 100 g payload at x=50 mm is balanced by 150 g at x=0.
outboard=[('tool',100.,np.array([50.,0.,60.]))]
assert abs(limit(outboard)['tip_or_lift_threshold_g']-150) < 1e-7
assert limit(outboard)['modelled_printed_mass_g']==400
hardware=[('bolt',50.,np.array([-20.,0.,15.]))]
assert abs(limit(outboard+hardware)['tip_or_lift_threshold_g']-50) < 1e-7
# Worst force direction in a spherical 0.4 g jolt is tangent to that sphere.
payload=[('tool',100.,np.array([0.,0.,60.]))]
height=20*math.sqrt(1-.4**2)/.4
need=100*(60-height)/(height-15)
assert abs(limit(payload,.4)['tip_or_lift_threshold_g']-need) < 1e-7
assert limit(payload) is None and limit(outboard,.99) is None
# Gravity and a 1 N push at 70 mm about a rim 20 mm from the centre.
for sign in (-1,1):
    forces=np.array([[.1,0,0],[0,sign,0]])
    for at in [np.array([0.,0.,70.]),np.array([[0.,0.,10.],[0.,0.,70.]])]:
        q=limit(payload,0.,[(at,forces)])
        assert abs(q['tip_or_lift_threshold_g']-(70*1000/(20*G)-100)) < 1e-7
# A normal pull at the centre can lift off without any edge torque.
assert abs(limit(payload,0.,[(np.zeros(3),np.array([[0.,0.,2.]]))])['tip_or_lift_threshold_g']-(2000/G-100))<1e-7
`,path.dirname(worker)],{encoding:"utf8"});
  assert.equal(result.status,0,result.stderr);
});

test("a loose group of hardware needs a chain of contact back to the printed part", runtime, () => {
  const evaluate = z => inspect("strip_square.py", "solid", {}, {}, () => `from build123d import *
P = {}
PURPOSE = {"for": "a self-contained counterweight", "modelled_on": "window balance", "material": "PLA",
           "hardware": [{"body": "weight", "mass_g": 10}]}
def build():
    return Pos(0, 0, 4) * Box(20, 20, 8)
def use():
    part = build()
    part.label = "body"
    lower = Pos(0, 0, ${z}) * Box(10, 10, 10)
    upper = Pos(0, 0, ${z + 10}) * Box(10, 10, 10)
    lower.label = upper.label = "hardware:weight"
    return Compound(children=[part, upper, lower])
`);
  const loose = evaluate(70);
  assert.equal(loose.valid, true);
  assert.equal(loose.ready, false);
  assert.match(loose.purpose.blocked.join(), /hardware:weight.*printed part/);
  const attached = evaluate(13);
  assert.equal(attached.ready, true, attached.purpose.blocked.join());
  assert.match(attached.purpose.not_checked.join(), /hardware.*retention/i);
});

test("a connection without a support cannot disappear from a ready result", runtime, () => {
  const run = (method, details) => inspect("strip_square.py", "solid", {}, {}, () => `from build123d import *
P = {"print_in_place": False}
PURPOSE = {"for": "a two-piece case", "modelled_on": "sliding case", "material": "PLA",
           "connections": [{"name": "clasp", "by": "${method}", "between": ["Base", "Lid"]${details}}]}
def build():
    return Compound(children=[Pos(0, 0, 4) * Box(20, 20, 8), Pos(40, 0, 4) * Box(20, 20, 8)])
def use():
    base, lid = build().solids()
    lid = Pos(-40, 0, 8) * lid
    base.label, lid.label = "Base", "Lid"
    return Compound(children=[base, lid])
`);
  const missing = run("magnet", ', "pairs": [["a", "b"]], "retention": "bond"');
  assert.equal(missing.valid, true);
  assert.equal(missing.ready, false);
  assert.match(missing.purpose.blocked.join(), /hardware/);
  assert.match(missing.purpose.blocked.join(), /mounts/);
  const mechanical = run("snap", "");
  assert.equal(mechanical.ready, true, mechanical.purpose.blocked.join());
  assert.equal(find(mechanical, "connection clasp").unverified_capacity, true);
  assert.match(mechanical.purpose.not_checked.join(), /load capacity of clasp/);
});

test("connection inputs reject ignored loads, duplicate physical sites and unmodelled acceleration", runtime, () => {
  const r = spawnSync(python, ["-I", "-B", "-c", `
import sys
sys.path.insert(0, sys.argv[1])
from purpose import compile_purpose
from connections import connections
magnet = dict(name="seam", by="magnet", between=["Base","Lid"], pairs=[["a","b"]], retention="bond")
assert len(connections({"connections":[magnet, dict(magnet, name="other", pairs=[["c","d"]])]})) == 2
for bad in ([dict(magnet, open_n=500)], [dict(magnet, pair_specs=[])],
            [dict(name="snap", by="snap", between=["a","b"], release_max_n=1)],
            [magnet, dict(magnet, name="copy")],
            [magnet, dict(magnet, name="reversed", between=["Lid","Base"], pairs=[["b","a"]])],
            [magnet, dict(magnet, name="again", pairs=[["a","c"]])]):
    try: connections({"connections": bad})
    except ValueError: pass
    else: raise AssertionError(bad)
# A disc in the middle of a stack can act on two distinct seams.
back = dict(magnet, name="back", between=["Lid","Frame"], pairs=[["b","c"]])
assert len(connections({"connections": [magnet, back]})) == 2
request = compile_purpose({"for":"a two-piece toy","modelled_on":"a puzzle","jolt_g":3})
assert any(k=="mounts" and problem for k, problem in request["requirements"])
`, path.dirname(worker)], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});
