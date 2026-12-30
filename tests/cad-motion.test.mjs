// Motions, stops, pins and springs measured on use()'s bodies (src/cad/motion.py), on assemblies whose answers are
// known by hand (cad_motion_check.py). Needs a Python with the pinned CAD runtime: CAD_PYTHON, or
// CAD_E2E_DATA_DIR/runtime/bin/python.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const check = fileURLToPath(new URL("./cad_motion_check.py", import.meta.url));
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

test("a bearing transition is located to four millionths of a millimetre from either direction", runtime, () => {
  const result = spawnSync(python, ["-I", "-B", "-c", `
import sys
sys.path.insert(0, sys.argv[1])
from motion import _engagement_edge
for direction in (1, -1):
    boundary = direction * 0.047123
    got = _engagement_edge(lambda s: direction * (s - boundary) >= 0, 0, direction * 0.125)
    assert abs(got - boundary) < 0.000004, (got, boundary)
`, path.resolve(path.dirname(check), "../src/cad")], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
});

test("near-threshold pin engagement uses distinct ray samples throughout refinement", runtime, () => {
  const result = spawnSync(python, ["-I", "-B", "-c", `
import sys
sys.path.insert(0, sys.argv[1])
import motion
import numpy as np
from types import SimpleNamespace as Obj

# An ideal pin shoulder inside a single sampling span. At the two ends the
# measurement excludes epsilon (0.001 mm), and the decision allows 0.0001 mm.
edge = 0.047123
axis = np.array([0., 0., 1.])
motion._cylinder_intervals = lambda *args: (np.zeros(3), axis, 1., [(0., 0.2)])
move = Obj(matrix=lambda *args: np.eye(4))
verts = np.array([[0, 0, 0], [0, 0, 0.2]])
pin = Obj(name='pin', move=move, verts=verts, solid=Obj(
    ray_cast=lambda a,b: [Obj(distance=0.05)] if a[2] >= edge else []))
bore = Obj(name='bore', move=move, verts=verts, solid=Obj(
    ray_cast=lambda a,b: [Obj(normal=-np.array(a[:2] + [0.]))]))
pair = Obj(a=pin, b=bore, run=Obj(parts=1, tick=lambda: None, pose=lambda *args: {}), travel=lambda i: 0.)
for delta, expected in [(-0.000003, 'pass'), (0.000003, 'fail')]:
    spec = {'least_mm': 0.2 - edge - 0.001 + 0.0001 + delta}
    got, _ = motion._engaged(pair, pin, spec, np.eye(3))
    assert got['status'] == expected, got
`, path.resolve(path.dirname(check), "../src/cad")], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
});

// Three processes at once, each starting the CAD kernel only once.
const groups = [
  ["insertion", "insertion_blocked", "thin_vane", "swallowed", "coarse_sphere", "rail_wraps", "rail_open", "roles", "bounded", "declarations"],
  ["sweep_limits", "jaw_opens", "jaw_opens_aimed", "jaw_stops_short", "jaw_too_far", "pin_too_short", "spring_goes_solid", "spring_binds", "spring_crushed", "spring_loose", "spring_forces", "spring_unseated", "spring_rubs", "spring_hits_spring"],
  ["sliding_fit_is_no_stop", "bearing", "bearing_undeclared", "press_allowed", "press_too_deep", "bar_through_bearing", "ball_joint", "hinge", "lofted", "cones", "pin_disengaged", "pin_stepped", "thin_stop", "pin_narrow_overreport", "ultra_thin_stop", "pin_multi_land_overreport", "ultra_thin_stop_rotated_45", "pin_square_guide"],
];
let running;
const results = async (name) => {
  running ??= groups.map((names) =>
    promisify(execFile)(python, ["-I", "-B", check, ...names], { timeout: 280000, maxBuffer: 1 << 26 }).then((r) => JSON.parse(r.stdout)),
  );
  return (await running[groups.findIndex((names) => names.includes(name))])[name];
};
const row = (result, what) => result.rows.find((r) => r.requirement === (what ? `motion m: ${what}` : "motion m"));
const pair = (result, ...names) => result.record.pairs.find((p) => names.every((n) => p.between.includes(n)));
const near = (value, wanted, within) => assert.ok(Math.abs(value - wanted) <= within, `${value} is not within ${within} of ${wanted}`);
const statuses = (result) => [...new Set(result.rows.map((r) => r.status))];

test("a phone with a thick wallet goes round the beam and down on its rest, its least gap and pose measured", runtime, async () => {
  const r = await results("insertion");
  assert.deepEqual(statuses(r), ["pass"], JSON.stringify(r.rows));
  const wallet = pair(r, "Beam", "held:wallet");
  assert.equal(wallet.least_mm, 1.3);
  assert.equal(wallet.measured, "exact");
  assert.ok(wallet.certain_mm >= 0.5 && wallet.certain_mm <= 1.3, "the clearance asked for holds between the poses too");
  assert.equal(r.record.stops[0].past_mm, 0);
  near(r.record.stops[0].area_mm2, 180, 0.5);
});

test("the wallet on the phone's back is what a blocked insertion hits, reported with the pose", runtime, async () => {
  const r = await results("insertion_blocked");
  const clears = row(r, "clears");
  assert.equal(clears.status, "fail");
  assert.match(clears.says, /held:wallet, 1\.70 mm deep, with phone at \[0, 3, /);
  assert.match(clears.fix, /^Move the path round it/);
  const wallet = pair(r, "Beam", "held:wallet");
  // Its bottom is 10 mm up and the beam's top 60: they first meet with the phone 50 mm up.
  near(wallet.first_at.phone[2], 50, 1.6);
  assert.equal(pair(r, "Beam", "held:phone"), undefined, "5 mm away all along, so not among the close ones");
});

test("a wall thinner than the pose spacing is found, and so is a body wholly inside another", runtime, async () => {
  assert.match(row(await results("thin_vane"), "clears").says, /Slider runs into Vane/);
  assert.match(row(await results("swallowed"), "clears").says, /Pea runs into Block/);
});

test("a ball the kernel meshes half a millimetre off its surface is still measured to a hundredth", runtime, async () => {
  const p = pair(await results("coarse_sphere"), "Ball", "Block");
  assert.equal(p.status, "fail");
  near(p.least_mm, 0.1, 0.002);
});

test("a gap the CAD kernel overstates is not taken from it", runtime, async () => {
  const { kernel, swept } = await results("cones");
  assert.ok(kernel > 13, `the kernel now measures this pair as ${kernel}: pick another one it gets wrong`);
  const p = pair(swept, "A", "B");
  assert.equal(p.status, "fail");
  assert.equal(p.measured, "mesh");
  near(p.least_mm, 12.68, 0.02);
});

test("a loft no mesh follows closely is measured on its solid, and how far its mesh strays is stated", runtime, async () => {
  const r = await results("lofted");
  assert.deepEqual(statuses(r), ["pass"], JSON.stringify(r.rows));
  const p = pair(r, "Handle", "Block");
  assert.equal(p.measured, "exact");
  near(p.least_mm, 0.15, 0.002);
  assert.ok(r.notes.some((n) => /Handle within 0\.0\d mm/.test(n)), r.notes.join(" | "));
});

test("a spring jaw opens on its pin to its stop: gap, engagement, spring length and force", runtime, async () => {
  for (const name of ["jaw_opens", "jaw_opens_aimed"]) {
    const r = await results(name);
    assert.deepEqual(statuses(r), ["pass"], JSON.stringify(r.rows));
    near(pair(r, "Base", "hardware:pin").least_mm, 0.05, 0.001);
    const [stop] = r.record.stops, [pin] = r.record.engagement, [spring] = r.record.springs;
    assert.ok(stop.past_mm <= 0.03, String(stop.past_mm));
    near(stop.area_mm2, Math.PI * (2.5 ** 2 - 2 ** 2), 0.2);
    near(pin.least_mm, 12, pin.accuracy_mm);
    near(pin.most_mm, 20, pin.accuracy_mm);
    assert.deepEqual(pin.at, { jaw: [8, 0, 0] });
    near(spring.longest_mm, 20, 0.02);
    near(spring.shortest_mm, 12, 0.02);
    near(spring.least_n, 5, 0.01);
    near(spring.most_n, 9, 0.01);
    near(spring.above_solid_mm, 2, 0.02);
    near(spring.stroke_used_percent, 90, 0.01);
    assert.match(row(r, "spring hardware:spring").says, /nominal.*90%/);
    assert.match(r.notes.join(" "), /spring rate.*coil bind/i);
    assert.equal(spring.at_stop, true);
    assert.deepEqual(spring.shortest_at, { jaw: [8, 0, 0] });
  }
});

test("a path that ends short of its stop, or goes past it, fails with the distance", runtime, async () => {
  const short = await results("jaw_stops_short");
  assert.match(row(short, "stops at the end").says, /within 0\.2 mm past the end of the path: 1\.00 mm is still between them/);
  assert.equal(row(short, "clears").status, "pass");
  assert.match(row(await results("jaw_too_far"), "clears").says, /Jaw runs into hardware:sleeve/);
});

test("a pin sliding in a bore of its own size touches it and is no stop", runtime, async () => {
  const r = await results("sliding_fit_is_no_stop");
  assert.equal(row(r, "clears").status, "pass");
  assert.equal(row(r, "stops at the end").status, "fail");
});

test("a pin counts as engaged only where its bore holds it on every side", runtime, async () => {
  assert.match(row(await results("pin_too_short"), "hardware:pin engaged").says, /only 12\.0 mm of hardware:pin is held in Base \(15 mm needed\)/);
  assert.equal(row(await results("rail_wraps"), "Pin engaged").status, "pass");
  // The sides of a slot as wide as the pin are close to it and let it lift out.
  const open = await results("rail_open");
  assert.equal(row(open, "Pin engaged").status, "fail");
  assert.equal(open.record.engagement[0].least_mm, 0);
});

test("a zero margin cannot waive coil bind or justify a force at or past solid height", runtime, async () => {
  for (const name of ["spring_binds", "spring_crushed"]) {
    const r = await results(name);
    const spring = r.record.springs[0];
    assert.equal(spring.status, "fail");
    assert.equal(spring.most_n, null);
    assert.equal(spring.least_n, 5);
    assert.ok(spring.stroke_used_percent >= 100);
    assert.match(row(r, "spring hardware:spring").says, /coil bind.*jaw at .8, 0, 0./i);
    assert.doesNotMatch(JSON.stringify(r.rows), /presses with 9/);
  }
});

test("a spring near solid, loose, or outside its forces fails, each with the pose", runtime, async () => {
  assert.match(row(await results("spring_goes_solid"), "spring hardware:spring").says, /pressed to 12\.00 mm, too near its solid length of 11\.9 mm .* with jaw at \[8, 0, 0\]/);
  assert.match(row(await results("spring_loose"), "spring hardware:spring").says, /is loose: its seats are 20\.00 mm apart and it is 19 mm long, with jaw at \[0, 0, 0\]/);
  const forces = (await results("spring_forces")).rows.filter((r) => r.status === "fail").map((r) => r.says);
  assert.equal(forces.length, 2);
  assert.match(forces[0], /only 5\.0 N \(6 N needed\) with jaw at \[0, 0, 0\]/);
  assert.match(forces[1], /9\.0 N \(8 N allowed\) with jaw at \[8, 0, 0\]/);
});

test("a spring drawn off its seat is not measured, and one that rubs on what it goes round fails", runtime, async () => {
  const off = await results("spring_unseated");
  assert.equal(row(off).status, "not_modelled");
  assert.match(row(off).fix, /^Model hardware:spring from seat to seat in use\(\): its end is 1\.00 mm short of Jaw/);
  assert.match(row(await results("spring_rubs"), "clears").says, /hardware:spring runs into hardware:sleeve, 0\.10 mm deep/);
});

test("surfaces that bear on each other pass only when listed, and press in no deeper than allowed", runtime, async () => {
  assert.deepEqual(statuses(await results("bearing")), ["pass"]);
  const undeclared = row(await results("bearing_undeclared"), "clears");
  assert.equal(undeclared.status, "fail");
  assert.match(undeclared.fix, /list the two in "pairs" with "clear_mm": 0/);
  const pressed = await results("press_allowed");
  assert.deepEqual(statuses(pressed), ["pass"]);
  near(pair(pressed, "Shoe", "Track").deep_mm, 0.15, 0.005);
  near(pair(await results("press_too_deep"), "Shoe", "Track").deep_mm, 0.3, 0.005);
});

test("a bar right through what it may bear on fails, though every corner they share is on both surfaces", runtime, async () => {
  const p = pair(await results("bar_through_bearing"), "Bar", "Block");
  assert.equal(p.status, "fail");
  assert.ok(p.deep_mm > 1.9, String(p.deep_mm));
});

test("the facets of a ball in its socket do not hide its neck running into the rim", runtime, async () => {
  const { free, hits } = await results("ball_joint");
  assert.deepEqual(statuses(free), ["pass"], JSON.stringify(free.rows));
  assert.equal(row(hits, "clears").status, "fail");
  assert.ok(pair(hits, "Ball", "Socket").deep_mm > 0.2);
  assert.deepEqual(pair(hits, "Ball", "Socket").at, { ball: [0, 0, 0, 30, 62] });
});

test("a hinged lid turns about its axis and is stopped by what stands behind it, at the angle it meets it", runtime, async () => {
  const { open, too_far } = await results("hinge");
  assert.deepEqual(statuses(open), ["pass"]);
  // 40 cos a - 2 sin a = -30 at a = 135.9 degrees.
  const angle = pair(too_far, "Lid", "Post").first_at.lid[3];
  assert.ok(angle <= -135.8 && angle >= -139, String(angle));
});

test("hardware: bodies are real, screen: zones are not obstacles, and a body must be named so it can be told apart", runtime, async () => {
  const r = await results("roles");
  assert.deepEqual(statuses(r.zone), ["pass"], "the zone lies across the path");
  assert.equal(r.zone.record.pairs_checked, 1);
  assert.deepEqual(statuses(r.by_role), ["pass"], "rod is hardware:rod");
  assert.match(row(r.zone_moved).says, /screen: zone is drawn for reference/);
  assert.match(row(r.unknown).says, /^Show Slidr in use\(\), or name it as it is labelled there: use\(\) has Slider, hardware:rod/);
  assert.match(row(r.twins).says, /more than one is labelled Slider/);
  assert.match(row(r.twin_obstacles, "clears").says, /Slider runs into held:pin \(2\)/, "neither of two bodies with one label is passed over");
});

test("work is bounded, and running out of it never passes", runtime, async () => {
  const { long, out_of_time } = await results("bounded");
  assert.deepEqual(statuses(long), ["not_modelled"]);
  assert.ok(long.record.pairs[0].poses <= 400, String(long.record.pairs[0].poses));
  assert.deepEqual(statuses(out_of_time), ["not_modelled"]);
  assert.match(row(out_of_time).fix, /^Shorten or simplify the motions/);
});

test("what could go unseen between poses is stated, and that bodies were moved as rigid ones", runtime, async () => {
  const r = await results("jaw_opens");
  assert.match(r.notes[0], /at most 0\.20 mm apart, so a gap smaller by up to 0\.10 mm, or a contact that deep, could go unseen/);
  assert.match(r.notes.at(-1), /^in motions: bending .* friction/);
  assert.ok(r.record.pairs.every((p) => p.spacing_mm <= 0.2 + 1e-9));
});

test("a declaration with a mistake is refused with what to correct, never checked in part", runtime, async () => {
  const d = await results("declarations");
  assert.deepEqual(d.none, [[], []]);
  assert.equal(d.good, 1);
  for (const [name, { motions, problems }] of Object.entries(d.wrong)) {
    assert.equal(motions, 0, name);
    assert.equal(problems.length, 1, name);
    assert.match(problems[0][1], /^Correct motion /, name);
  }
  assert.match(d.wrong.misspelt.problems[0][1], /has no "clear": it takes .*clear_mm/);
  assert.match(d.wrong.left_out.problems[0][1], /waypoint 1 needs "b"/);
  assert.match(d.twice[0][1], /same name/);
  assert.match(d.many[0][1], /at most 8 motions/);
});

test("two deforming springs that collide during travel fail motion clearance", runtime, async () => {
  const r = await results("spring_hits_spring");
  assert.equal(r.record.status, "fail", JSON.stringify(r.rows));
  const hit = pair(r, "hardware:spring_a", "hardware:spring_b");
  assert.ok(hit, JSON.stringify(r.record.pairs));
  assert.equal(hit.status, "fail");
  assert.ok(hit.overlap_mm3 > 0, JSON.stringify(hit));
});

test("a completely disengaged pin never passes a positive engagement requirement", runtime, async () => {
  const r = await results("pin_disengaged");
  assert.equal(r.record.status, "fail", JSON.stringify(r.rows));
  assert.equal(row(r, "Pin engaged").status, "fail");
  assert.equal(r.record.engagement[0].least_mm, 0);
});

test("stepped collars joined by a thin shaft do not receive fictitious engagement across the neck", runtime, async () => {
  const r = await results("pin_stepped");
  assert.equal(r.record.status, "fail", JSON.stringify(r.rows));
  assert.equal(row(r, "Pin engaged").status, "fail");
  assert.equal(r.record.engagement[0].least_mm, 0);
});

test("a thin mechanical stop (0.5 mm thick) passes when contacted within within_mm", runtime, async () => {
  const r = await results("thin_stop");
  assert.equal(r.record.status, "pass", JSON.stringify(r.rows));
  assert.equal(row(r, "stops at the end").status, "pass");
  assert.equal(r.record.stops[0].past_mm, 0);
  assert.ok(r.record.stops[0].area_mm2 >= 60, JSON.stringify(r.record.stops[0]));
});

test("coarse axial sampling never over-reports 0.14 mm pin engagement past a 0.24 mm requirement", runtime, async () => {
  const r = await results("pin_narrow_overreport");
  assert.equal(r.record.status, "fail", JSON.stringify(r.rows));
  assert.equal(row(r, "Pin engaged").status, "fail");
  assert.ok(r.record.engagement[0].least_mm <= 0.16 && r.record.engagement[0].least_mm >= 0.12, JSON.stringify(r.record.engagement[0]));
});

test("two 0.08 mm tabs separated by 0.02 mm with within_mm=5 still register as a valid stop with accurate area", runtime, async () => {
  const r = await results("ultra_thin_stop");
  assert.equal(r.record.status, "pass", JSON.stringify(r.rows));
  assert.equal(row(r, "stops at the end").status, "pass");
  assert.ok(Math.abs(r.record.stops[0].past_mm - 0.02) <= 0.015, JSON.stringify(r.record.stops[0]));
  assert.ok(r.record.stops[0].area_mm2 >= 60 && r.record.stops[0].area_mm2 <= 68, JSON.stringify(r.record.stops[0]));
});

test("eight 0.4 mm bearing lands (3.2 mm actual) do not over-report past a 3.4 mm requirement", runtime, async () => {
  const r = await results("pin_multi_land_overreport");
  assert.equal(r.record.status, "fail", JSON.stringify(r.rows));
  assert.equal(row(r, "Pin engaged").status, "fail");
  assert.ok(r.record.engagement[0].least_mm >= 3.1 && r.record.engagement[0].least_mm <= 3.25, JSON.stringify(r.record.engagement[0]));
});

test("two 0.08 mm tabs and travel direction rotated 45 degrees still register as a valid stop with accurate area", runtime, async () => {
  const r = await results("ultra_thin_stop_rotated_45");
  assert.equal(r.record.status, "pass", JSON.stringify(r.rows));
  assert.equal(row(r, "stops at the end").status, "pass");
  assert.ok(Math.abs(r.record.stops[0].past_mm - 0.02) <= 0.015, JSON.stringify(r.record.stops[0]));
  assert.ok(r.record.stops[0].area_mm2 >= 60 && r.record.stops[0].area_mm2 <= 68, JSON.stringify(r.record.stops[0]));
});

test("a 4 mm round pin inside a 4.6 mm square guide still measures 10 mm engagement", runtime, async () => {
  const r = await results("pin_square_guide");
  assert.equal(r.record.status, "pass", JSON.stringify(r.rows));
  assert.equal(row(r, "Pin engaged").status, "pass");
  assert.ok(Math.abs(r.record.engagement[0].least_mm - 10.0) <= 0.1, JSON.stringify(r.record.engagement[0]));
});

test("a swept path catches sub-step crossings, and endpoints alone never prove their gap along the path",runtime,async()=>{
  const {shims,together,passing}=await results("sweep_limits");
  const crossed=pair(shims,"Slider","Stop");
  assert.equal(crossed.status,"fail");
  assert.ok(crossed.overlap_mm3>.1);
  assert.deepEqual(statuses(together),["not_modelled"]);
  const clear=pair(passing,"Slider","Stop");
  assert.equal(clear.status,"pass");
  assert.ok((clear.more_than_mm??clear.least_mm)<=1.5,JSON.stringify(clear));
});

test("unresolved clearance between sampled poses is visible on the check itself",runtime,async()=>{
  const r=await results("jaw_opens");
  assert.equal(row(r,"clears").sampled_only,true);
  assert.ok(r.record.pairs.some(p=>p.sampled_only));
  assert.match(row(r,"clears").says,/sampled|between poses/);
});
