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
  spawnSync(py, ["-I", "-c", "import build123d, OCP, numpy"], { timeout: 60000 }).status === 0;

function runPy(script) {
  const res = spawnSync(py, ["-B", "-I", "-"], {
    input: `import sys, json\nsys.path.insert(0, ${JSON.stringify(CAD_DIR)})\n${script}`,
    encoding: "utf8",
    timeout: 120000,
  });
  if (res.status !== 0) {
    throw new Error(`Python exited ${res.status}:\nSTDERR:\n${res.stderr}\nSTDOUT:\n${res.stdout}`);
  }
  const lastLine = res.stdout.trim().split("\n").at(-1);
  return JSON.parse(lastLine);
}

test(
  "Design 1: dual-end captive dovetail living hinge passes both ends and rejects open-rail free dovetail slide",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
from interlocks import verify_interlocks

with BuildSketch(Plane.XY) as sk_l:
    with BuildLine():
        Polyline((-11, -2.5), (-16, -4.5), (-16, 4.5), (-11, 2.5), (-11, -2.5))
    make_face()
with BuildSketch(Plane.XY) as sk_r:
    with BuildLine():
        Polyline((11, -2.5), (16, -4.5), (16, 4.5), (11, 2.5), (11, -2.5))
    make_face()

left_key = extrude(sk_l.sketch, 6).moved(Location((0, 0, 2)))
right_key = extrude(sk_r.sketch, 6).moved(Location((0, 0, 2)))
web = Box(22, 5, 1.2).moved(Location((0, 0, 5)))
flex_bridge = left_key + right_key + web

left_shell_captive = Box(9, 14, 10).moved(Location((-15.5, 0, 5))) - flex_bridge
right_shell_captive = Box(9, 14, 10).moved(Location((15.5, 0, 5))) - flex_bridge

captive_res = verify_interlocks(
    [
        {"name": "left_end_captive", "kind": "captive_dovetail", "anchored": "left shell", "flex": "flex_bridge", "directions": "axes", "distance_mm": 12.0},
        {"name": "right_end_captive", "kind": "captive_dovetail", "anchored": "right_shell", "flex": "flex_bridge", "directions": "axes", "distance_mm": 12.0},
    ],
    {
        "left_shell": {"solid": left_shell_captive},
        "right_shell": right_shell_captive,
        "flex_bridge": flex_bridge,
    },
)

right_key_open = extrude(sk_r.sketch, 10)
right_shell_open = Box(9, 14, 10).moved(Location((15.5, 0, 5))) - right_key_open
open_slide_res = verify_interlocks(
    {
        "name": "open_rail_dovetail",
        "kind": "captive_dovetail",
        "anchored": "right_shell_open",
        "flex": "right_key_open",
        "directions": [
            {"label": "pull_-X", "vector": [-1, 0, 0], "distance_mm": 10.0},
            {"label": "slide_+Z", "vector": [0, 0, 1], "distance_mm": 10.0},
            {"label": "slide_-Z", "vector": [0, 0, -1], "distance_mm": 10.0},
        ],
    },
    {"right_shell_open": right_shell_open, "right_key_open": right_key_open},
)

print(json.dumps({"captive": captive_res, "open_slide": open_slide_res}))
`);

    assert.equal(out.captive.status, "pass");
    assert.equal(out.captive.assumptions.adhesion_assumed, false);
    assert.match(out.captive.lock_depth_definition, /2\*V\/A/i);
    assert.equal(out.captive.summary.total_interfaces, 2);
    assert.equal(out.captive.summary.passed_interfaces, 2);
    assert.equal(out.captive.summary.locked_directions, 12);
    assert.equal(out.captive.summary.budget_exhausted, false);
    assert.ok(out.captive.summary.boolean_ops_used > 0);
    assert.ok(out.captive.limits.some((l) => /rigid/i.test(l)));
    assert.ok(out.captive.limits.some((l) => /sampl/i.test(l)));
    assert.ok(out.captive.limits.some((l) => /strength/i.test(l)));
    assert.ok(out.captive.limits.some((l) => /pull-through/i.test(l) && /fatigue/i.test(l) && /peel/i.test(l)));

    assert.equal(out.open_slide.status, "fail");
    const iface = out.open_slide.interfaces[0];
    assert.equal(iface.reason, "free_withdrawal");
    const byLabel = Object.fromEntries(iface.directions.map((d) => [d.label, d]));
    assert.equal(byLabel["pull_-X"].status, "pass");
    assert.equal(byLabel["pull_-X"].evidence.near_seat_passed, true);
    assert.ok(byLabel["pull_-X"].evidence.lock_depth_mm >= 0.3);
    assert.equal(byLabel["slide_+Z"].status, "fail");
    assert.equal(byLabel["slide_+Z"].reason, "free_withdrawal");
    assert.equal(byLabel["slide_+Z"].path_proven_open, true);
    assert.equal(byLabel["slide_-Z"].status, "fail");
    assert.equal(byLabel["slide_-Z"].reason, "free_withdrawal");
    assert.equal(byLabel["slide_-Z"].path_proven_open, true);
  }
);

test(
  "Design 2: unrelated insert-through T-key strap anchor verifies thick/thin keys, clearance take-up, and rejects grazing slop",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Location
from interlocks import verify_interlocks

slot = Box(4, 4, 3).moved(Location((0, 0, 1.5)))
plate = Box(18, 18, 3).moved(Location((0, 0, 1.5))) - slot

stem = Box(3.6, 3.6, 8).moved(Location((0, 0, 4)))
thick_head = Box(10, 10, 2.5).moved(Location((0, 0, -1.25)))
thick_key = stem + thick_head

# Thin key (0.7 mm) with realistic 0.4 mm axial clearance/take-up before hitting the Z=0 seat
thin_head_cleared = Box(10, 10, 0.7).moved(Location((0, 0, -0.75)))
thin_stem_cleared = Box(3.6, 3.6, 8.4).moved(Location((0, 0, 3.8)))
thin_key = thin_stem_cleared + thin_head_cleared

# Grazing contact slop: 0.04 mm overlap along a 12 mm wall starting at Z=0.2 (within max_free_play_mm, 4.8 mm^3 vol > 0.5, depth ~ 0.04 mm < 0.3)
wall_base = Box(6, 10, 14).moved(Location((-3, 0, 7)))
step_slop = Box(0.04, 10, 12).moved(Location((0.02, 0, 6.2)))
slop_anchor = wall_base + step_slop
slop_slider = Box(6, 10, 10).moved(Location((3, 0, -5)))

thick_res = verify_interlocks(
    {"name": "thick_t_key", "kind": "insert_through", "anchored": "plate", "flex": "thick_key",
     "directions": [{"label": "pull_+Z", "vector": [0, 0, 1], "distance_mm": 15.0},
                    {"label": "slip_+X", "vector": [1, 0, 0], "distance_mm": 10.0},
                    {"label": "slip_-X", "vector": [-1, 0, 0], "distance_mm": 10.0}]},
    {"plate": plate, "thick_key": thick_key},
)

thin_res = verify_interlocks(
    {"name": "thin_t_key_with_clearance", "kind": "insert_through", "anchored": "plate", "flex": "thin_key",
     "directions": [{"label": "pull_+Z", "vector": [0, 0, 1], "distance_mm": 20.0}]},
    {"plate": plate, "thin_key": thin_key},
    max_free_play_mm=1.0,
)

slop_res = verify_interlocks(
    {"name": "grazing_slop", "kind": "slip_out", "anchored": "slop_anchor", "flex": "slop_slider",
     "directions": [{"label": "slide_+Z", "vector": [0, 0, 1], "distance_mm": 12.0}]},
    {"slop_anchor": slop_anchor, "slop_slider": slop_slider},
)

print(json.dumps({"thick": thick_res, "thin": thin_res, "slop": slop_res}))
`);

    assert.equal(out.thick.status, "pass");
    assert.ok(out.thick.interfaces[0].directions[0].evidence.lock_depth_mm > 1.0);

    assert.equal(out.thin.status, "pass");
    const thinEv = out.thin.interfaces[0].directions[0].evidence;
    assert.equal(thinEv.near_seat_passed, true);
    assert.ok(thinEv.first_contact_mm >= 0.35 && thinEv.first_contact_mm <= 0.55);
    assert.ok(thinEv.lock_depth_mm >= 0.3);

    assert.equal(out.slop.status, "fail");
    assert.equal(out.slop.interfaces[0].reason, "contact_slop_below_lock_threshold");
    assert.equal(out.slop.interfaces[0].directions[0].path_proven_open, false);
    assert.ok(out.slop.interfaces[0].directions[0].evidence.interference_volume_mm3 > 0.5);
    assert.ok(out.slop.interfaces[0].directions[0].evidence.lock_depth_mm < 0.3);
  }
);

test(
  "Rejects distant unrelated obstacle (excessive free play) and enforces aggregate BRep budget without falsely claiming open path",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Location
from interlocks import verify_interlocks

# Flex block at X=[0, 10], distant unrelated wall at X=[42, 50] (32 mm free travel before contact!)
flex_block = Box(10, 10, 10).moved(Location((5, 0, 5)))
distant_wall = Box(8, 20, 20).moved(Location((46, 0, 5)))

distant_res = verify_interlocks(
    {"name": "distant_obstacle", "anchored": "distant_wall", "flex": "flex_block",
     "directions": [{"label": "pull_+X", "vector": [1, 0, 0], "distance_mm": 45.0}]},
    {"distant_wall": distant_wall, "flex_block": flex_block},
    max_free_play_mm=2.0,
)

# Aggregate budget cap exhaustion must fail as untested_budget_exceeded and NEVER claim path_proven_open
slot = Box(4, 4, 3).moved(Location((0, 0, 1.5)))
plate = Box(18, 18, 3).moved(Location((0, 0, 1.5))) - slot
key = Box(3.6, 3.6, 8).moved(Location((0, 0, 4))) + Box(10, 10, 2.5).moved(Location((0, 0, -1.25)))
budget_res = verify_interlocks(
    {"name": "tiny_budget", "anchored": "plate", "flex": "key", "directions": "axes"},
    {"plate": plate, "key": key},
    max_total_boolean_ops=2,
)

print(json.dumps({"distant": distant_res, "budget": budget_res}))
`);

    assert.equal(out.distant.status, "fail");
    const dDir = out.distant.interfaces[0].directions[0];
    assert.equal(dDir.reason, "excessive_free_play");
    assert.equal(dDir.path_proven_open, false);
    assert.equal(dDir.evidence.near_seat_passed, false);
    assert.ok(dDir.evidence.first_contact_mm >= 31.0);
    assert.ok(dDir.evidence.distant_witness && dDir.evidence.distant_witness.lock_depth_mm > 1.0);

    assert.equal(out.budget.status, "fail");
    assert.equal(out.budget.summary.budget_exhausted, true);
    assert.equal(out.budget.interfaces[0].reason, "untested_budget_exceeded");
    for (const d of out.budget.interfaces[0].directions) {
      if (d.reason === "untested_budget_exceeded") {
        assert.equal(d.path_proven_open, false);
      }
    }
  }
);

test(
  "Explicitly rejects same-body/alias both sides, ambiguous keys, threshold weakening, duplicate directions, overlaps, butt joints, and mesh-only inputs",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import math, trimesh
from build123d import Box, Location
from interlocks import verify_interlocks

a = Box(10, 10, 10).moved(Location((0, 0, 5)))
b = Box(10, 10, 10).moved(Location((10, 0, 5)))
b_ov = Box(10, 10, 10).moved(Location((8, 0, 5)))
mesh_box = trimesh.creation.box(extents=[10, 10, 10])

res = {
    "same_name": verify_interlocks({"anchored": "a", "flex": "a", "directions": [[1, 0, 0]]}, {"a": a}),
    "same_alias": verify_interlocks({"anchored": "left shell", "flex": "left_shell", "directions": [[1, 0, 0]]}, {"left_shell": a}),
    "same_instance": verify_interlocks({"anchored": "k1", "flex": "k2", "directions": [[1, 0, 0]]}, {"k1": a, "k2": a}),
    "ambiguous_keys": verify_interlocks({"anchored": "left shell", "flex": "b", "directions": [[1, 0, 0]]}, {"left shell": a, "left_shell": b_ov, "b": b}),
    "lower_min_lock": verify_interlocks({"anchored": "a", "flex": "b", "min_lock_mm": 0.01, "directions": [[1, 0, 0]]}, {"a": a, "b": b}),
    "raise_free_play": verify_interlocks({"anchored": "a", "flex": "b", "max_free_play_mm": 50.0, "directions": [[1, 0, 0]]}, {"a": a, "b": b}),
    "dup_dirs": verify_interlocks({"anchored": "a", "flex": "b", "directions": [[1, 0, 0], [5, 0, 0]]}, {"a": a, "b": b}),
    "malformed_bool": verify_interlocks({"anchored": "a", "flex": "b", "distance_mm": True, "directions": [[1, 0, 0]]}, {"a": a, "b": b}),
    "malformed_nan": verify_interlocks({"anchored": "a", "flex": "b", "directions": [[math.nan, 0, 0]]}, {"a": a, "b": b}),
    "overlap": verify_interlocks({"anchored": "a", "flex": "b", "directions": [[1, 0, 0]]}, {"a": a, "b": b_ov}),
    "butt": verify_interlocks({"anchored": "a", "flex": "b", "directions": [[1, 0, 0]]}, {"a": a, "b": b}),
    "mesh_direct": verify_interlocks({"anchored": "a", "flex": "m", "directions": [[1, 0, 0]]}, {"a": a, "m": mesh_box}),
    "mesh_dict": verify_interlocks({"anchored": "a", "flex": "m", "directions": [[1, 0, 0]]}, {"a": a, "m": {"mesh": mesh_box}}),
}
print(json.dumps(res))
`);

    assert.equal(out.same_name.interfaces[0].reason, "same_body_both_sides");
    assert.equal(out.same_alias.interfaces[0].reason, "same_body_both_sides");
    assert.equal(out.same_instance.interfaces[0].reason, "same_body_both_sides");
    assert.equal(out.ambiguous_keys.interfaces[0].reason, "ambiguous_body_match");
    assert.equal(out.lower_min_lock.interfaces[0].reason, "threshold_below_engine_floor");
    assert.equal(out.raise_free_play.interfaces[0].reason, "threshold_below_engine_floor");
    assert.equal(out.dup_dirs.interfaces[0].reason, "duplicate_direction");
    assert.equal(out.malformed_bool.interfaces[0].reason, "invalid_interface");
    assert.equal(out.malformed_nan.interfaces[0].reason, "invalid_interface");
    assert.equal(out.overlap.interfaces[0].reason, "initial_overlap");
    assert.equal(out.butt.interfaces[0].reason, "free_withdrawal");
    assert.equal(out.butt.interfaces[0].directions[0].path_proven_open, true);
    assert.equal(out.mesh_direct.interfaces[0].reason, "unsupported_mesh_only");
    assert.equal(out.mesh_dict.interfaces[0].reason, "unsupported_mesh_only");
  }
);

test(
  "Regression: 10-pad 60-direction captive array fits well inside boolean budget, rejects late bulge beyond free play, and separates insufficient checking from geometric defects",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
from interlocks import verify_interlocks

# 1. 10 captive dovetail pads x 6 axes = 60 signed directions (zero-adhesion close contact)
solids = {}
ifaces = []
for i in range(10):
    ox = i * 30.0
    with BuildSketch(Plane.XY) as sk:
        with BuildLine():
            Polyline((ox - 2.5, -3.0), (ox - 4.5, -7.0), (ox + 4.5, -7.0), (ox + 2.5, -3.0), (ox - 2.5, -3.0))
        make_face()
    key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
    pad = Box(12, 6, 2.0).moved(Location((ox, 0, 4.0))) + key
    housing = Box(16, 12, 8.0).moved(Location((ox, -5.0, 4.0))) - pad
    solids[f"housing_{i}"] = housing
    solids[f"pad_{i}"] = pad
    ifaces.append({
        "name": f"pad_anchor_{i}",
        "kind": "captive_dovetail",
        "anchored": f"housing_{i}",
        "flex": f"pad_{i}",
        "directions": "axes",
        "distance_mm": 8.0,
        "max_free_play_mm": 0.3,
    })

multi_res = verify_interlocks(ifaces, solids)

# 2. Late unrelated bulge at +0.7 mm (beyond max_free_play_mm=0.3) must NOT pass fast-path witness at 1.0 mm
slider = Box(6, 6, 6).moved(Location((0, 0, 3)))
late_bulge = Box(4, 10, 10).moved(Location((5.7, 0, 3)))  # gap = 5.7 - 2 - 3 = 0.7 mm > 0.3 mm
late_res = verify_interlocks(
    {"name": "late_bulge", "anchored": "late_bulge", "flex": "slider",
     "directions": [{"label": "pull_+X", "vector": [1, 0, 0], "distance_mm": 6.0}],
     "max_free_play_mm": 0.3},
    {"late_bulge": late_bulge, "slider": slider},
)

# 3. Budget exhaustion must report insufficient_checking and NOT "Add a positive near-seat mechanical stop"
budget_res = verify_interlocks(ifaces[:1], solids, max_total_boolean_ops=2)

print(json.dumps({"multi": multi_res, "late": late_res, "budget": budget_res}))
`);

    assert.equal(out.multi.status, "pass");
    assert.equal(out.multi.summary.total_interfaces, 10);
    assert.equal(out.multi.summary.passed_interfaces, 10);
    assert.equal(out.multi.summary.locked_directions, 60);
    assert.equal(out.multi.summary.budget_exhausted, false);
    assert.ok(out.multi.summary.boolean_ops_used <= 160, `Expected <=160 boolean ops for 60 directions, got ${out.multi.summary.boolean_ops_used}`);

    assert.equal(out.late.status, "fail");
    assert.equal(out.late.interfaces[0].reason, "excessive_free_play");
    assert.equal(out.late.interfaces[0].failure_kind, "geometric_defect");
    assert.equal(out.late.interfaces[0].directions[0].evidence.near_seat_passed, false);

    assert.equal(out.budget.status, "fail");
    assert.equal(out.budget.summary.budget_exhausted, true);
    assert.equal(out.budget.summary.inconclusive_interfaces, 1);
    assert.equal(out.budget.summary.geometric_defect_interfaces, 0);
    assert.equal(out.budget.interfaces[0].failure_kind, "insufficient_checking");
    assert.doesNotMatch(out.budget.fix, /Add a positive near-seat mechanical stop/i);
    assert.match(out.budget.says, /insufficient checking|no geometric escape/i);
  }
);

test(
  "joint_evidence extends coverage to omitted comparable pieces and reports unverified/ornamental/unassessed parts without false failures",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import json
from build123d import Box, Align, Pos
import joint_evidence

def captive_pair(cx):
    slot_body = Pos(cx, 0, 0) * Box(14, 14, 12, align=(Align.CENTER, Align.CENTER, Align.MIN))
    neck = Pos(cx, 0, 0) * Box(4, 4, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
    head = Pos(cx, 0, 4) * Box(9, 9, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
    cavity = neck + head
    base_cut = slot_body - cavity
    insert = (Pos(cx, 0, -2) * Box(4, 4, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
              + Pos(cx, 0, 4) * Box(9, 9, 4, align=(Align.CENTER, Align.CENTER, Align.MIN)))
    return base_cut, insert

b0, ins_a = captive_pair(0)
b1, ins_b = captive_pair(20)
b2, ins_c = captive_pair(40)
rigid_bar = b0 + b1 + b2 + Pos(20, 0, 8) * Box(54, 14, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))

# Ornamental flat flush strip on top of rigid_bar (same filament slot 2, zero undercut)
accent_stripe = Pos(20, 0, 12) * Box(10, 4, 1, align=(Align.CENTER, Align.CENTER, Align.MIN))

# Separated unrelated same-filament piece (not touching rigid_bar)
remote_tab = Pos(120, 0, 0) * Box(6, 6, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))

# 1. Partial declaration (1 of 3 captive inserts) -> auto-extends to all 3/3
pieces_clean = [{
    "plate": 1,
    "object": "Carrier",
    "parts": [
        ("Carrier body", rigid_bar),
        ("Insert A", ins_a),
        ("Insert B", ins_b),
        ("Insert C", ins_c),
    ],
    "filaments": [1, 2, 2, 2],
}]
decls_one = [{
    "printed_object": "Carrier",
    "anchored": "Carrier body",
    "flex": "Insert A",
    "directions": "axes",
    "name": "Insert A",
}]
res_clean = joint_evidence.measure(decls_one, [], pieces_clean)

# 2. Same object + ornamental flush strip + remote tab + second undeclared multi-material object
lid_body = Pos(0, 60, 0) * Box(30, 30, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid_seal = Pos(0, 60, 6) * Box(10, 10, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
pieces_mixed = [
    {
        "plate": 1,
        "object": "Carrier",
        "parts": [
            ("Carrier body", rigid_bar),
            ("Insert A", ins_a),
            ("Insert B", ins_b),
            ("Insert C", ins_c),
            ("Accent stripe", accent_stripe),
            ("Remote tab", remote_tab),
        ],
        "filaments": [1, 2, 2, 2, 2, 2],
    },
    {
        "plate": 1,
        "object": "Lid",
        "parts": [
            ("Lid body", lid_body),
            ("Lid seal", lid_seal),
        ],
        "filaments": [1, 2],
    },
]
res_mixed = joint_evidence.measure(decls_one, [], pieces_mixed)

# 3. Ambiguous capture rules on same object/slot -> omitted Insert C stays unassessed (no guessing)
decls_ambig = [
    {"printed_object": "Carrier", "anchored": "Carrier body", "flex": "Insert A", "directions": "axes", "name": "Insert A"},
    {"printed_object": "Carrier", "anchored": "Carrier body", "flex": "Insert B", "directions": [[0, 0, 1]], "name": "Insert B"},
]
res_ambig = joint_evidence.measure(decls_ambig, [], pieces_clean)

# 4. Informational notes when PURPOSE.interlocks is omitted completely
mm_notes = joint_evidence.unassessed_multimaterial_notes(pieces_mixed)
single_mat_notes = joint_evidence.unassessed_multimaterial_notes([{
    "plate": 1, "object": "Mono", "parts": [("A", lid_body), ("B", lid_seal)], "filaments": [1, 1]
}])

print(json.dumps({
    "clean": {"status": res_clean["status"], "says": res_clean["says"], "coverage": res_clean["coverage"]},
    "mixed": {"status": res_mixed["status"], "says": res_mixed["says"], "coverage": res_mixed["coverage"], "limits": res_mixed["limits"]},
    "ambig": {"status": res_ambig["status"], "says": res_ambig["says"], "coverage": res_ambig["coverage"]},
    "mm_notes": mm_notes,
    "single_mat_notes": single_mat_notes,
}))
`);

    // 1. Clean 1-of-3 declaration auto-extends to 3/3 verified
    assert.equal(out.clean.status, "pass");
    assert.equal(out.clean.coverage.explicit_declared, 1);
    assert.equal(out.clean.coverage.implicit_extended, 2);
    assert.equal(out.clean.coverage.implicit_passed, 2);
    assert.equal(out.clean.coverage.total_verified, 3);
    assert.equal(out.clean.coverage.total_candidates, 3);
    assert.equal(out.clean.coverage.total_unverified, 0);
    assert.match(out.clean.says, /All 3\/3 interlock interfaces passed \(1 explicit \+ 2 implicitly extended/);

    // 2. Ornamental flush strip + remote tab + undeclared second object do NOT auto-fail, and all 3 are named unverified
    assert.equal(out.mixed.status, "pass");
    assert.equal(out.mixed.coverage.explicit_declared, 1);
    assert.equal(out.mixed.coverage.implicit_passed, 2);
    assert.equal(out.mixed.coverage.implicit_unverified, 1);
    assert.equal(out.mixed.coverage.unassessed, 2);
    assert.equal(out.mixed.coverage.total_verified, 3);
    assert.equal(out.mixed.coverage.total_candidates, 6);
    const byPart = Object.fromEntries(out.mixed.coverage.omitted_unverified.map((o) => [o.part, o]));
    assert.equal(byPart["Accent stripe"].coverage, "implicit_unverified");
    assert.equal(byPart["Accent stripe"].reason, "free_withdrawal");
    assert.equal(byPart["Remote tab"].coverage, "unassessed");
    assert.equal(byPart["Remote tab"].reason, "not_in_contact_with_anchor");
    assert.equal(byPart["Lid seal"].coverage, "unassessed");
    assert.equal(byPart["Lid seal"].reason, "no_interlock_declared_on_object");
    assert.match(out.mixed.says, /3\/6 interlock interfaces passed/);
    assert.match(out.mixed.says, /Accent stripe/);
    assert.match(out.mixed.says, /Remote tab/);
    assert.match(out.mixed.says, /Lid seal/);
    assert.ok(out.mixed.limits.some((l) => l.includes("Accent stripe") && l.includes("Lid seal")));

    // 3. Ambiguous rules never guess
    assert.equal(out.ambig.status, "pass");
    assert.equal(out.ambig.coverage.explicit_declared, 2);
    assert.equal(out.ambig.coverage.implicit_extended, 0);
    assert.equal(out.ambig.coverage.unassessed, 1);
    assert.equal(out.ambig.coverage.omitted_unverified[0].part, "Insert C");
    assert.equal(out.ambig.coverage.omitted_unverified[0].reason, "multiple_capture_rules");

    // 4. Multi-material notes when PURPOSE.interlocks is absent
    assert.equal(out.mm_notes.length, 2);
    assert.ok(out.mm_notes.some((n) => n.includes("Carrier") && n.includes("Insert A")));
    assert.ok(out.mm_notes.some((n) => n.includes("Lid") && n.includes("Lid seal")));
    assert.deepEqual(out.single_mat_notes, []);
  }
);

test(
  "Multi-solid flex components are checked independently: one locked sibling never vouches for unretained or wrong-axis siblings",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import json
from build123d import Box, Compound, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
from interlocks import verify_interlocks
import joint_evidence

def make_captive_key(cx):
    with BuildSketch(Plane.XY) as sk:
        with BuildLine():
            Polyline((cx - 2.5, -2.5), (cx - 4.5, -6.5), (cx + 4.5, -6.5), (cx + 2.5, -2.5), (cx - 2.5, -2.5))
        make_face()
    key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
    pad = Box(10, 4, 2.0).moved(Location((cx, -0.5, 4.0))) + key
    return pad

def make_open_z_key(cx):
    # Locked in X/Y, but full-height Z=0..8 so it slides freely out +Z/-Z (wrong axis!)
    with BuildSketch(Plane.XY) as sk:
        with BuildLine():
            Polyline((cx - 2.5, -2.5), (cx - 4.5, -6.5), (cx + 4.5, -6.5), (cx + 2.5, -2.5), (cx - 2.5, -2.5))
        make_face()
    key = extrude(sk.sketch, 8.0)
    pad = Box(10, 4, 8.0).moved(Location((cx, -0.5, 4.0))) + key
    return pad

# Unrelated fixture: 4-station rigid rail housing
pad_locked_1 = make_captive_key(0.0)
pad_locked_2 = make_captive_key(24.0)
pad_locked_3 = make_captive_key(48.0)
pad_locked_4 = make_captive_key(72.0)

# Unretained sibling: flat surface pad sitting flush on Y=+1.5 (zero undercut)
pad_unretained = Box(10, 3, 4.0).moved(Location((24.0, 3.0, 4.0)))

# Wrong-axis sibling: open-rail dovetail at cx=24 (locked in X/Y, free in +Z/-Z)
pad_wrong_axis = make_open_z_key(24.0)

rail_all_locked = Box(96, 12, 8.0).moved(Location((36.0, -4.5, 4.0))) - pad_locked_1 - pad_locked_2 - pad_locked_3 - pad_locked_4
rail_one_unretained = Box(50, 12, 8.0).moved(Location((12.0, -4.5, 4.0))) - pad_locked_1
rail_wrong_axis = Box(50, 12, 8.0).moved(Location((12.0, -4.5, 4.0))) - pad_locked_1 - pad_wrong_axis

# 1. True single solid -> passes with flex_component_count=1
single_res = verify_interlocks(
    {"name": "single_pad", "anchored": "rail", "flex": "pad1", "directions": "axes", "distance_mm": 8.0},
    {"rail": rail_one_unretained, "pad1": pad_locked_1},
)

# 2. All 4 disconnected pads in one Compound -> all 4 checked and pass
all4_res = verify_interlocks(
    {"name": "four_pads", "anchored": "rail", "flex": "pads", "directions": "axes", "distance_mm": 8.0},
    {"rail": rail_all_locked, "pads": Compound(children=[pad_locked_1, pad_locked_2, pad_locked_3, pad_locked_4])},
)

# 3. 1 locked + 1 totally unretained sibling in one Compound -> MUST FAIL
unret_res = verify_interlocks(
    {"name": "grouped_unretained", "anchored": "rail", "flex": "pads", "directions": "axes", "distance_mm": 8.0},
    {"rail": rail_one_unretained, "pads": Compound(children=[pad_locked_1, pad_unretained])},
)

# 4. 1 fully locked + 1 wrong-axis sibling (slides out +Z/-Z) -> MUST FAIL on +Z/-Z only
wrong_axis_res = verify_interlocks(
    {"name": "grouped_wrong_axis", "anchored": "rail", "flex": "pads", "directions": "axes", "distance_mm": 8.0},
    {"rail": rail_wrong_axis, "pads": Compound(children=[pad_locked_1, pad_wrong_axis])},
)

# 5. Through joint_evidence.measure with purpose.py-style split piece['parts'] tuples sharing one name
pieces_multi = [{
    "plate": 1,
    "object": "ClampRail",
    "parts": [
        ("Rail body", rail_one_unretained),
        ("Front pads", pad_locked_1),
        ("Front pads", pad_unretained),
    ],
    "filaments": [1, 2, 2],
}]
je_fail = joint_evidence.measure(
    [{"printed_object": "ClampRail", "anchored": "Rail body", "flex": "Front pads", "directions": "axes", "name": "Front pads"}],
    [],
    pieces_multi,
)

# 6. Omitted multi-solid part ("Back pads") with 1 locked + 1 unretained sibling -> auto-extended and caught as implicit_unverified
pieces_omitted_multi = [{
    "plate": 1,
    "object": "ClampRail",
    "parts": [
        ("Rail body", rail_all_locked),
        ("Front pads", pad_locked_1),
        ("Front pads", pad_locked_2),
        ("Back pads", pad_locked_3),
        ("Back pads", pad_unretained),
    ],
    "filaments": [1, 2, 2, 2, 2],
}]
je_omitted = joint_evidence.measure(
    [{"printed_object": "ClampRail", "anchored": "Rail body", "flex": "Front pads", "directions": "axes", "name": "Front pads"}],
    [],
    pieces_omitted_multi,
)

print(json.dumps({
    "single": single_res,
    "all4": all4_res,
    "unret": unret_res,
    "wrong_axis": wrong_axis_res,
    "je_fail": {"status": je_fail["status"], "says": je_fail["says"], "iface": je_fail["interfaces"][0]},
    "je_omitted": {"status": je_omitted["status"], "coverage": je_omitted["coverage"]},
}))
`);

    // 1. True single solid
    assert.equal(out.single.status, "pass");
    assert.equal(out.single.interfaces[0].flex_component_count, 1);
    assert.equal(out.single.summary.flex_components_checked, 1);
    assert.equal(out.single.summary.flex_components_passed, 1);

    // 2. All 4 locked
    assert.equal(out.all4.status, "pass");
    assert.equal(out.all4.interfaces[0].flex_component_count, 4);
    assert.equal(out.all4.interfaces[0].components.length, 4);
    assert.ok(out.all4.interfaces[0].components.every((c) => c.status === "pass"));
    assert.equal(out.all4.summary.flex_components_checked, 4);
    assert.equal(out.all4.summary.flex_components_passed, 4);

    // 3. 1 locked + 1 totally unretained sibling -> FAILS
    assert.equal(out.unret.status, "fail");
    assert.equal(out.unret.interfaces[0].reason, "free_withdrawal");
    assert.equal(out.unret.interfaces[0].flex_component_count, 2);
    assert.equal(out.unret.summary.flex_components_checked, 2);
    assert.equal(out.unret.summary.flex_components_passed, 1);
    const unretComps = out.unret.interfaces[0].components;
    assert.equal(unretComps.filter((c) => c.status === "pass").length, 1);
    assert.equal(unretComps.filter((c) => c.status === "fail").length, 1);
    assert.equal(unretComps.find((c) => c.status === "fail").reason, "free_withdrawal");
    assert.match(out.unret.interfaces[0].says, /1\/2 disconnected flex components/);

    // 4. 1 locked + 1 wrong-axis sibling -> FAILS on +Z/-Z, passes on +/-X and +/-Y
    assert.equal(out.wrong_axis.status, "fail");
    assert.equal(out.wrong_axis.interfaces[0].reason, "free_withdrawal");
    const waDirs = Object.fromEntries(out.wrong_axis.interfaces[0].directions.map((d) => [d.label, d]));
    assert.equal(waDirs["[+1,+0,+0]"].status, "pass");
    assert.equal(waDirs["[-1,+0,+0]"].status, "pass");
    assert.equal(waDirs["[+0,+1,+0]"].status, "pass");
    assert.equal(waDirs["[+0,-1,+0]"].status, "pass");
    assert.equal(waDirs["[+0,+0,+1]"].status, "fail");
    assert.equal(waDirs["[+0,+0,-1]"].status, "fail");
    assert.equal(waDirs["[+0,+0,+1]"].path_proven_open, true);
    assert.equal(waDirs["[+0,+0,+1]"].failed_components.length, 1);

    // 5. joint_evidence.measure binds multi-solid printed_object parts and catches the unretained sibling
    assert.equal(out.je_fail.status, "fail");
    assert.equal(out.je_fail.iface.flex_component_count, 2);
    assert.equal(out.je_fail.iface.reason, "free_withdrawal");

    // 6. Omitted multi-solid "Back pads" is auto-extended and NOT falsely certified when 1 of 2 siblings is unretained
    assert.equal(out.je_omitted.status, "pass");
    assert.equal(out.je_omitted.coverage.explicit_declared, 1);
    assert.equal(out.je_omitted.coverage.implicit_unverified, 1);
    assert.equal(out.je_omitted.coverage.omitted_unverified[0].part, "Back pads");
  }
);

test(
  "Omitted PURPOSE.interlocks emits structured non-blocking not_checked for dissimilar multi-material prints and skips same-material colour changes",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import json, tempfile
from pathlib import Path
from build123d import Box, Align, Pos
import joint_evidence
from project3mf import export, export_parts, project_factory
from purpose import inspect_purpose
import build123d as cad

body = Pos(0, 0, 0) * Box(40, 20, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
pad1 = Pos(-12, 0, 6) * Box(6, 6, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
pad2 = Pos(12, 0, 6) * Box(6, 6, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
pad3 = Pos(-12, 0, -2) * Box(6, 6, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
pad4 = Pos(12, 0, -2) * Box(6, 6, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
accent = Pos(0, 0, 6) * Box(8, 4, 1, align=(Align.CENTER, Align.CENTER, Align.MIN))

# 1. Dissimilar multi-material (PETG + TPU) with 4 disconnected TPU components across 2 parts + 1 PETG colour accent
piece_dissimilar = {
    "plate": 1,
    "object": "Clamp",
    "parts": [
        ("Clamp body", body),
        ("Colour stripe", accent),
        ("Top pads", pad1),
        ("Top pads", pad2),
        ("Bottom pads", pad3),
        ("Bottom pads", pad4),
    ],
    "filaments": [1, 2, 3, 3, 3, 3],
    "stock": {
        "says": "PETG + TPU",
        "kinds": {"petg": [body, accent], "tpu": [pad1, pad2, pad3, pad4]},
        "names": {"Clamp_body": {"petg"}, "Colour_stripe": {"petg"}, "Top_pads": {"tpu"}, "Bottom_pads": {"tpu"}},
    },
}
check_dissimilar = joint_evidence.unassessed_multimaterial_check([piece_dissimilar])

# 2. Pure same-material multi-colour (two PLA colours) -> MUST return None (no warning, no blocker)
piece_same_mat = {
    "plate": 1,
    "object": "LogoTag",
    "parts": [("Base", body), ("Text", accent)],
    "filaments": [1, 2],
    "stock": {
        "says": "PLA",
        "kinds": {"pla": [body, accent]},
        "names": {"base": {"pla"}, "text": {"pla"}},
    },
}
check_same_mat = joint_evidence.unassessed_multimaterial_check([piece_same_mat])
notes_same_mat = joint_evidence.unassessed_multimaterial_notes([piece_same_mat])

# 3. End-to-end inspect_purpose with PURPOSE.interlocks omitted on a real PETG+TPU 3MF project -> non-blocking not_checked
with tempfile.TemporaryDirectory() as tmp:
    script_path = Path(tmp) / "design.py"
    script_path.write_text('''
PURPOSE = {
    "for": "cable clamp with soft pads",
    "modelled_on": "standard cable clamp",
    "material": "PETG",
}
''')
    proj = project_factory({})(materials=["PETG", "TPU 95A"])
    proj.add_part(body, name="Clamp body", filament=1, object="Clamp")
    proj.add_part(pad1 + pad2, name="Top pads", filament=2, object="Clamp")
    out_base = Path(tmp) / "part"
    export(proj, out_base, "solid")
    export_parts(proj, out_base)
    fused_use = body.fuse(pad1, pad2)
    cad.export_step(fused_use, str(out_base) + ".use.step")
    purpose_res = inspect_purpose({"output": tmp, "name": "part", "script": str(script_path)}, cad.import_step(str(out_base) + ".step"))

print(json.dumps({
    "dissimilar": check_dissimilar,
    "same_mat": check_same_mat,
    "notes_same_mat": notes_same_mat,
    "purpose_ready": purpose_res["ready"],
    "purpose_blocked": purpose_res["blocked"],
    "purpose_interlock_req": [r for r in purpose_res["requirements"] if r["requirement"] == "interlocks"],
    "purpose_interlock_ev": purpose_res.get("interlocks"),
}))
`);

    // 1. Dissimilar multi-material counts only TPU components (4), skips PETG colour stripe
    assert.equal(out.dissimilar.status, "not_checked");
    assert.equal(out.dissimilar.blocking, false);
    assert.equal(out.dissimilar.reason, "interlocks_not_declared");
    assert.equal(out.dissimilar.unverified_components, 4);
    assert.equal(out.dissimilar.unverified_parts, 2);
    assert.equal(out.dissimilar.objects[0].secondary_parts.length, 2);
    assert.ok(out.dissimilar.objects[0].secondary_parts.every((s) => s.part !== "Colour stripe"));
    assert.equal(out.dissimilar.example_declaration.length, 2);
    assert.equal(out.dissimilar.example_declaration[0].printed_object, "Clamp");
    assert.equal(out.dissimilar.example_declaration[0].anchored, "Clamp body");
    assert.equal(out.dissimilar.example_declaration[0].flex, "Top pads");

    // 2. Same-material multi-colour returns None / []
    assert.equal(out.same_mat, null);
    assert.deepEqual(out.notes_same_mat, []);

    // 3. End-to-end inspect_purpose is non-blocking (ready: true, blocked: []) and exposes structured not_checked
    assert.equal(out.purpose_ready, true);
    assert.deepEqual(out.purpose_blocked, []);
    assert.equal(out.purpose_interlock_req.length, 1);
    assert.equal(out.purpose_interlock_req[0].status, "not_checked");
    assert.equal(out.purpose_interlock_ev.status, "not_checked");
    assert.equal(out.purpose_interlock_ev.unverified_components, 2);
    assert.equal(out.purpose_interlock_ev.example_declaration[0].flex, "Top pads");
  }
);

test(
  "No-use() dissimilar/multi-hardness projects emit non-blocking not_checked without requiring use(), same-material fast-paths, and partial explicit coverage marks unverified_capacity",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import json, tempfile
from pathlib import Path
from build123d import Box, Align, Pos, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
import build123d as cad
from project3mf import export, export_parts, project_factory
from purpose import inspect_purpose, _multimaterial_pieces, _materials

body = Pos(0, 0, 0) * Box(40, 20, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
pad1 = Pos(-12, 0, 6) * Box(6, 6, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
pad2 = Pos(12, 0, 6) * Box(6, 6, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
accent = Pos(0, 0, 6) * Box(8, 4, 1, align=(Align.CENTER, Align.CENTER, Align.MIN))

def run_no_use(materials_list, parts_spec, purpose_dict):
    with tempfile.TemporaryDirectory() as tmp:
        sp = Path(tmp) / "design.py"
        sp.write_text("PURPOSE = " + repr(purpose_dict) + "\\n")
        proj = project_factory({})(materials=materials_list)
        for name, geom, fl in parts_spec:
            proj.add_part(geom, name=name, filament=fl, object="Grip")
        out_base = Path(tmp) / "part"
        export(proj, out_base, "solid")
        export_parts(proj, out_base)
        # Intentionally DO NOT export part.use.step (no use() defined)
        res = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))
        light = _multimaterial_pieces(out_base, _materials(out_base))
        return res, len(light)

minimal_purpose = {"for": "handlebar grip sleeve", "modelled_on": "rubber grip sleeve"}

# 1. PETG + TPU 95A with no use()
res_petg_tpu, _ = run_no_use(["PETG", "TPU 95A"], [("Sleeve body", body, 1), ("Grip pads", pad1 + pad2, 2)], minimal_purpose)

# 2. Multi-hardness TPU 90A + TPU 75A with no use()
res_tpu_multi, _ = run_no_use(["TPU 90A", "TPU 75A"], [("Firm core", body, 1), ("Soft cushions", pad1 + pad2, 2)], minimal_purpose)

# 3. Unknown secondary material with no use() -> no accidental mass/unknown-material block
res_unknown, _ = run_no_use(["PETG", "CustomFlex"], [("Sleeve body", body, 1), ("Grip pads", pad1 + pad2, 2)], minimal_purpose)

# 4. Same-material multi-colour PLA + PLA with no use() -> fast-path zero BRep work, no interlocks warning
res_same_pla, light_same_pla = run_no_use(["PLA", "PLA"], [("Base", body, 1), ("Stripe", accent, 2)], minimal_purpose)

# 5. Passed explicit subset with coverage.total_unverified > 0 -> requirement row status='not_checked', unverified_capacity=True, ready=True
with BuildSketch(Plane.XY) as sk:
    with BuildLine():
        Polyline((-2.5, -2.5), (-4.5, -6.5), (4.5, -6.5), (2.5, -2.5), (-2.5, -2.5))
    make_face()
key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
locked_pad = Box(10, 4, 2.0).moved(Location((0, -0.5, 4.0))) + key
housing = Box(28, 12, 8.0).moved(Location((0, -4.5, 4.0))) - locked_pad
ornamental_pad = Box(6, 2, 2.0).moved(Location((9, 2.5, 4.0)))  # flush on +Y face, no undercut

def run_partial(interlock_decl):
    with tempfile.TemporaryDirectory() as tmp:
        sp = Path(tmp) / "design.py"
        sp.write_text("PURPOSE = " + repr({
            "for": "clamped bumper",
            "modelled_on": "edge bumper",
            "material": "PETG",
            "interlocks": interlock_decl,
        }) + "\\n")
        proj = project_factory({})(materials=["PETG", "TPU 95A"])
        proj.add_part(housing, name="Housing", filament=1, object="Bumper")
        proj.add_part(locked_pad, name="Locked pad", filament=2, object="Bumper")
        proj.add_part(ornamental_pad, name="Trim strip", filament=2, object="Bumper")
        out_base = Path(tmp) / "part"
        export(proj, out_base, "solid")
        export_parts(proj, out_base)
        cad.export_step(housing.fuse(locked_pad, ornamental_pad), str(out_base) + ".use.step")
        return inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))

res_partial_pass = run_partial([{
    "printed_object": "Bumper",
    "anchored": "Housing",
    "flex": "Locked pad",
    "directions": "axes",
    "name": "Locked pad",
}])

# 6. Explicit directional failure must stay status='fail' and block ready
res_explicit_fail = run_partial([{
    "printed_object": "Bumper",
    "anchored": "Housing",
    "flex": "Trim strip",
    "directions": "axes",
    "name": "Trim strip",
}])

def pick(r):
    return {
        "ready": r["ready"],
        "blocked": r["blocked"],
        "req": [row for row in r["requirements"] if row["requirement"] == "interlocks"],
        "ev": r.get("interlocks"),
    }

print(json.dumps({
    "petg_tpu": pick(res_petg_tpu),
    "tpu_multi": pick(res_tpu_multi),
    "unknown": pick(res_unknown),
    "same_pla": pick(res_same_pla),
    "light_same_pla": light_same_pla,
    "partial_pass": pick(res_partial_pass),
    "explicit_fail": pick(res_explicit_fail),
}))
`);

    // 1. PETG + TPU 95A without use()
    assert.equal(out.petg_tpu.ready, true);
    assert.deepEqual(out.petg_tpu.blocked, []);
    assert.equal(out.petg_tpu.req.length, 1);
    assert.equal(out.petg_tpu.req[0].status, "not_checked");
    assert.equal(out.petg_tpu.ev.unverified_components, 2);
    assert.equal(out.petg_tpu.ev.example_declaration[0].flex, "Grip pads");

    // 2. Multi-hardness TPU 90A + TPU 75A without use()
    assert.equal(out.tpu_multi.ready, true);
    assert.deepEqual(out.tpu_multi.blocked, []);
    assert.equal(out.tpu_multi.req.length, 1);
    assert.equal(out.tpu_multi.req[0].status, "not_checked");
    assert.equal(out.tpu_multi.ev.unverified_components, 2);
    assert.deepEqual(out.tpu_multi.ev.objects[0].materials, ["tpu-75a", "tpu-90a"]);

    // 3. Unknown secondary material without use() -> non-blocking not_checked, no mass error
    assert.equal(out.unknown.ready, true);
    assert.deepEqual(out.unknown.blocked, []);
    assert.equal(out.unknown.req.length, 1);
    assert.equal(out.unknown.req[0].status, "not_checked");
    assert.equal(out.unknown.ev.unverified_components, 2);

    // 4. Same-material multi-colour PLA + PLA -> fast-paths to 0 pieces, no interlocks row
    assert.equal(out.same_pla.ready, true);
    assert.deepEqual(out.same_pla.blocked, []);
    assert.equal(out.light_same_pla, 0);
    assert.deepEqual(out.same_pla.req, []);
    assert.equal(out.same_pla.ev, null);

    // 5. Passed explicit subset with total_unverified > 0 -> not_checked + unverified_capacity, stays ready
    assert.equal(out.partial_pass.ready, true);
    assert.deepEqual(out.partial_pass.blocked, []);
    assert.equal(out.partial_pass.req.length, 1);
    assert.equal(out.partial_pass.req[0].status, "not_checked");
    assert.equal(out.partial_pass.req[0].unverified_capacity, true);
    assert.equal(out.partial_pass.ev.unverified_capacity, true);
    assert.equal(out.partial_pass.ev.coverage.total_unverified, 1);

    // 6. Explicit directional failure -> stays fail and blocks ready
    assert.equal(out.explicit_fail.ready, false);
    assert.ok(out.explicit_fail.blocked.length > 0);
    assert.equal(out.explicit_fail.req.length, 1);
    assert.equal(out.explicit_fail.req[0].status, "fail");
  }
);
