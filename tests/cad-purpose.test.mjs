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

function inspect(fixture, mode = "solid", extra = {}, parameters = {}, edit = undefined) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-purpose-"));
  try {
    fs.writeFileSync(path.join(dir, "p.json"), JSON.stringify(parameters));
    const request = path.join(dir, "request.json");
    let script = path.join(fixtures, fixture);
    if (edit) {
      const source = fs.readFileSync(script, "utf8"), edited = edit(source);
      assert.notEqual(edited, source, "the edit changes the fixture");
      script = path.join(dir, "edited.py");
      fs.writeFileSync(script, edited);
    }
    fs.writeFileSync(request, JSON.stringify({ output: dir, name: "part", script, parameters: path.join(dir, "p.json"), mode, ...extra }));
    for (const step of ["build", "inspect"]) {
      const r = spawnSync(python, ["-I", "-B", worker, step, request], { encoding: "utf8", timeout: 240000 });
      assert.equal(r.status, 0, r.stderr);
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
  assert.match(rests.says, /tips over/);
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
  assert.match(r.purpose.blocked.join(" "), /Spread the tape or bring the load closer to it/);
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
  return purposes(cases.map(([p]) => [fixture, p])).map((r, i) => {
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

test("a collar that holds a drill by its sides carries it alone: a piece over the drill or against it lends no tape", runtime, () => {
  const alone = ["tape on wall, sustained (Left bracket)", /peak tension 4[45][0-9.]* kPa.* over 1600 mm\^2/], collar = "one";
  const all = verdicts("project_brackets.py", [[{ collar, above: 1 }, alone], [{ collar, above: 0.35 }, alone], [{ collar, above: 0.01 }, alone], [{ collar, above: 0.35, air: 0.3 }, alone],
    [{ collar, above: 0.1, lip: true }, alone], [{ collar, side: true }, alone], [{ collar: "two" }, null]]);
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
  const [level, near] = verdicts("project_brackets.py", [[{ wide }, null], [{ wide, low }, null], [{ wide, low, drill_x: -22 }, ["tape on wall, sustained (Left bracket)", /over 1600 mm\^2/]]]);
  for (const r of [level, near]) assert.match(find(r, "tape on wall, sustained").says, /over 3200 mm\^2/, r.said);
});

test("a load nothing bears neither keeps a post from tipping nor is left out where it tips it", runtime, () => {
  const [, , , lid] = verdicts("project_posts.py", [[{}, ["rests on desk (Left post)", /^gravity with weight held elsewhere: tips over/]], [{ arm: 20 }, ["rests on desk (Left post)", /^gravity: tips over/]],
    [{ foot: 160 }, null], [{ foot: 160, lid: true }, null]]);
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
  const [fine, , sheet, over] = verdicts("project_brackets.py", [[{}, null], [{ apart: 39.7 }, null], [{ sheet: true }, null], [{ apart: 30, sheet: true }, null],
    [{ apart: 2 }, ["Left bracket and Right bracket are apart", /same space in use\(\), about [0-9.]+ mm deep/]], [{ apart: 2 }, ["tape on wall, sustained", /over 1680 mm\^2/]],
    [{ apart: 2, sheet: true }, ["Left bracket and Right bracket are apart", /same space/]]]);
  for (const r of [fine, sheet]) assert.match(find(r, "mounts wall").says, /^3200 mm\^2/, r.said);      // 0.15 mm thin: both its faces are within reach of the wall
  assert.match(find(over, "mounts wall").says, /^2800 mm\^2/, "a lap thinner than a press fit counts once");
});

test("a bracket lends its tape only to what it carries, not to a drill beside it or one that brushes it", runtime, () => {
  const alone = ["tape on wall, sustained (Left bracket)", /over 1600 mm\^2/];
  const [far] = verdicts("project_brackets.py", [[{ apart: 200 }, alone], [{ apart: 40, drill_x: -26 }, alone], [{ apart: 39.7, drill_x: -26 }, alone], [{ side: true }, alone], [{ apart: 40 }, null]]);
  assert.equal(find(far, "tape on wall, sustained (Right bracket)").status, "pass");
  assert.deepEqual([...new Set(far.purpose.loads.map((l) => l.part))], ["Left bracket", "Right bracket"]);
  // The same wall listed twice is one surface.
  const twice = inspect("project_brackets.py", "solid", {}, { apart: 200 }, (s) => s.replace('{"body": "wall", "by": "tape"}', '{"body": "wall", "by": "tape"}, {"body": "wall", "by": "tape"}'));
  assert.equal(twice.ready, false);
  assert.match(find(twice, "tape on wall, sustained (Left bracket)").says, /over 1600 mm\^2/);
});

test("a thin shim under a base, separate or not, adds no footprint: the stand tips just the same", runtime, () => {
  const cases = [];
  for (const shim of ["part", "apart", "small", "gap"]) cases.push([{ shim }, ["rests on desk", /^gravity: tips over/]], [{ shim, tin_x: 20 }, null]);
  const all = verdicts("project_shim.py", cases);
  all.forEach((r, i) => {
    assert.match(find(r, "mounts desk").says, /^8000 mm\^2/, r.said);
    assert.ok(Math.abs(r.purpose.loads[0].tip_margin_mm - all[i % 2].purpose.loads[0].tip_margin_mm) < 0.5, r.said + JSON.stringify(r.purpose.loads[0]));
  });
});

test("a load does not cross a gap: every printed piece needs something real that carries it", runtime, () => {
  const [, air, lean] = verdicts("project_stand.py", [[{ case: "tower" }, null], [{ case: "in_the_air" }, ["Stop carried", /22\.0 mm from Stand, .*so nothing carries held:tin either/]],
    [{ case: "leaning" }, ["Stop carried", /only leaning on held:tin/]], [{ case: "in_the_air", fused: true }, ["Stop carried", /22\.0 mm/]]]);
  assert.match(air.purpose.blocked[0], /held:<name> body with its mass/);
  assert.ok(lean.purpose.requirements.every((q) => q.requirement !== "Stop carried" || !/either/.test(q.says)));
});

test("a bought rod, a jar under its lid and a split socket carry what they bear, but not what they miss or only touch", runtime, () => {
  const lost = (says) => ["Carried piece carried", says];
  const all = verdicts("project_rod.py", [[{}, null], [{ design: "mast" }, null], [{ design: "lid" }, null], [{ design: "ball" }, null], [{ wrong: "short" }, lost(/2\.0 mm from Base/)],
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
