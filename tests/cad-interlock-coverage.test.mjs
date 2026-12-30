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
    timeout: 180000,
  });
  if (res.status !== 0) {
    throw new Error(`Python exited ${res.status}:\nSTDERR:\n${res.stderr}\nSTDOUT:\n${res.stdout}`);
  }
  const lastLine = res.stdout.trim().split("\n").at(-1);
  return JSON.parse(lastLine);
}

test(
  "Finding #2: partial direction claims (sideways-only plug) never report a complete pass, while non-orthogonal 3D spanning sets pass cleanly",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import tempfile
from pathlib import Path
from build123d import Box, Align, Pos, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
import build123d as cad
import joint_evidence
from project3mf import export, export_parts, project_factory
from purpose import inspect_purpose

# Straight through-hole plug: locked along +/-X and +/-Y, slides freely out +/-Z!
hole = Box(6, 6, 12).moved(Location((0, 0, 6)))
block = Box(20, 20, 12).moved(Location((0, 0, 6))) - hole
plug = Box(6, 6, 12).moved(Location((0, 0, 6)))

# 1. Sideways-only plug declared for [1,0,0] only -> must NOT claim blanket pass; marks partial_directions & not_checked (non-blocking)
with tempfile.TemporaryDirectory() as tmp:
    sp = Path(tmp) / "design.py"
    sp.write_text("PURPOSE = " + repr({
        "for": "plug in block",
        "modelled_on": "through plug",
        "interlocks": [{
            "printed_object": "BlockPlug",
            "anchored": "Block",
            "flex": "Plug",
            "directions": [[1, 0, 0]],
            "name": "Plug sideways",
        }],
    }) + "\\n")
    proj = project_factory({})(materials=["PETG", "TPU 95A"])
    proj.add_part(block, name="Block", filament=1, object="BlockPlug")
    proj.add_part(plug, name="Plug", filament=2, object="BlockPlug")
    out_base = Path(tmp) / "part"
    export(proj, out_base, "solid")
    export_parts(proj, out_base)
    res_partial = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))

# 2. Captive dovetail tested with 4 non-orthogonal tetrahedral 3D spanning directions -> complete_3d=True, full pass!
with BuildSketch(Plane.XY) as sk:
    with BuildLine():
        Polyline((-2.5, -2.5), (-4.5, -6.5), (4.5, -6.5), (2.5, -2.5), (-2.5, -2.5))
    make_face()
key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
pad = Box(10, 4, 2.0).moved(Location((0, -0.5, 4.0))) + key
housing = Box(24, 12, 8.0).moved(Location((0, -4.5, 4.0))) - pad

tetra = [[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]]
res_tetra = joint_evidence.measure(
    [{"printed_object": "Clamp", "anchored": "Housing", "flex": "Pad", "directions": tetra, "name": "Tetra pad"}],
    [],
    [{"plate": 1, "object": "Clamp", "parts": [("Housing", housing), ("Pad", pad)], "filaments": [1, 2]}],
)

# 3. 3 non-orthogonal vectors in the +Z hemisphere -> NOT spanning (complete_3d=False)
hemi = [[1, 0, 1], [-1, 1, 1], [-1, -1, 1]]
res_hemi = joint_evidence.measure(
    [{"printed_object": "Clamp", "anchored": "Housing", "flex": "Pad", "directions": hemi, "name": "Hemi pad"}],
    [],
    [{"plate": 1, "object": "Clamp", "parts": [("Housing", housing), ("Pad", pad)], "filaments": [1, 2]}],
)

print(json.dumps({
    "partial": {
        "ready": res_partial["ready"],
        "blocked": res_partial["blocked"],
        "req": [r for r in res_partial["requirements"] if r["requirement"] == "interlocks"],
        "ev": res_partial.get("interlocks"),
    },
    "tetra": {
        "status": res_tetra["status"],
        "partial_directions": res_tetra.get("partial_directions", False),
        "unverified_capacity": res_tetra.get("unverified_capacity", False),
        "dc": res_tetra["interfaces"][0]["direction_coverage"],
    },
    "hemi": {
        "status": res_hemi["status"],
        "partial_directions": res_hemi.get("partial_directions", False),
        "unverified_capacity": res_hemi.get("unverified_capacity", False),
        "dc": res_hemi["interfaces"][0]["direction_coverage"],
    },
}))
`);

    // 1. Sideways-only plug: non-blocking not_checked, explicit untested axes, never "All 1/1 ... passed"
    assert.equal(out.partial.ready, true);
    assert.deepEqual(out.partial.blocked, []);
    assert.equal(out.partial.req[0].status, "not_checked");
    assert.equal(out.partial.req[0].unverified_capacity, true);
    assert.equal(out.partial.ev.partial_directions, true);
    assert.equal(out.partial.ev.interfaces[0].direction_coverage.complete_3d, false);
    assert.ok(out.partial.ev.interfaces[0].direction_coverage.untested_axes.includes("+Z"));
    assert.ok(out.partial.ev.interfaces[0].direction_coverage.untested_axes.includes("-Z"));
    assert.doesNotMatch(out.partial.ev.says, /^All \d+\/\d+ interlock interfaces passed/);

    // 2. Non-orthogonal 4-vector tetrahedral spanning set -> complete_3d=true, clean pass
    assert.equal(out.tetra.status, "pass");
    assert.equal(out.tetra.partial_directions, false);
    assert.equal(out.tetra.unverified_capacity, false);
    assert.equal(out.tetra.dc.complete_3d, true);
    assert.deepEqual(out.tetra.dc.untested_axes, []);

    // 3. Hemisphere-only non-orthogonal set -> complete_3d=false, flagged as partial
    assert.equal(out.hemi.status, "pass");
    assert.equal(out.hemi.partial_directions, true);
    assert.equal(out.hemi.unverified_capacity, true);
    assert.equal(out.hemi.dc.complete_3d, false);
    assert.ok(out.hemi.dc.untested_axes.includes("-Z"));
  }
);

test(
  "Findings #4 & #5: 33 captive dots (complexity cap) stays ready as non-blocking not_checked with cap advice; declared co-print without use() measures cleanly",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 180000 },
  () => {
    const out = runPy(`
import tempfile
from pathlib import Path
from build123d import Box, Compound, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
import build123d as cad
from project3mf import export, export_parts, project_factory
from purpose import inspect_purpose

# 1. 33 disconnected dots exceeding MAX_SOLIDS_PER_SIDE=32 -> non-blocking not_checked, cap advice (no bogus "closed BRep" advice)
dots = [Box(2, 2, 2).moved(Location((i * 4.0, 0, 1.0))) for i in range(33)]
plate = Box(140, 10, 4).moved(Location((64.0, 0, 2.0)))
with tempfile.TemporaryDirectory() as tmp:
    sp = Path(tmp) / "design.py"
    sp.write_text("PURPOSE = " + repr({
        "for": "grip pad array",
        "modelled_on": "dotted mat",
        "interlocks": [{
            "printed_object": "DotMat",
            "anchored": "Plate",
            "flex": "Dots",
            "directions": "axes",
            "name": "33 dots",
        }],
    }) + "\\n")
    proj = project_factory({})(materials=["PETG", "TPU 95A"])
    proj.add_part(plate, name="Plate", filament=1, object="DotMat")
    proj.add_part(Compound(children=dots), name="Dots", filament=2, object="DotMat")
    out_base = Path(tmp) / "part"
    export(proj, out_base, "solid")
    export_parts(proj, out_base)
    res_33 = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))

# 2. Valid declared co-printed interlock WITHOUT use() -> actually measured, ready=True, status='pass'
with BuildSketch(Plane.XY) as sk:
    with BuildLine():
        Polyline((-2.5, -2.5), (-4.5, -6.5), (4.5, -6.5), (2.5, -2.5), (-2.5, -2.5))
    make_face()
key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
locked_pad = Box(10, 4, 2.0).moved(Location((0, -0.5, 4.0))) + key
housing = Box(24, 12, 8.0).moved(Location((0, -4.5, 4.0))) - locked_pad
with tempfile.TemporaryDirectory() as tmp:
    sp = Path(tmp) / "design.py"
    sp.write_text("PURPOSE = " + repr({
        "for": "captive pad bumper",
        "modelled_on": "edge bumper",
        "interlocks": [{
            "printed_object": "Bumper",
            "anchored": "Housing",
            "flex": "Pad",
            "directions": "axes",
            "name": "Pad",
        }],
    }) + "\\n")
    proj = project_factory({})(materials=["PETG", "TPU 95A"])
    proj.add_part(housing, name="Housing", filament=1, object="Bumper")
    proj.add_part(locked_pad, name="Pad", filament=2, object="Bumper")
    out_base = Path(tmp) / "part"
    export(proj, out_base, "solid")
    export_parts(proj, out_base)
    # NO part.use.step!
    res_no_use_pass = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))

# 3. Unretained flat butt joint WITHOUT use() -> still measured and FAILS (ready=False)!
flat_pad = Box(10, 3, 4.0).moved(Location((0, 3.0, 4.0)))
flat_host = Box(24, 12, 8.0).moved(Location((0, -4.5, 4.0)))
with tempfile.TemporaryDirectory() as tmp:
    sp = Path(tmp) / "design.py"
    sp.write_text("PURPOSE = " + repr({
        "for": "flat pad bumper",
        "modelled_on": "edge bumper",
        "interlocks": [{
            "printed_object": "Bumper",
            "anchored": "Housing",
            "flex": "Pad",
            "directions": "axes",
            "name": "Flat pad",
        }],
    }) + "\\n")
    proj = project_factory({})(materials=["PETG", "TPU 95A"])
    proj.add_part(flat_host, name="Housing", filament=1, object="Bumper")
    proj.add_part(flat_pad, name="Pad", filament=2, object="Bumper")
    out_base = Path(tmp) / "part"
    export(proj, out_base, "solid")
    export_parts(proj, out_base)
    res_no_use_fail = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))

def pick(r):
    return {
        "ready": r["ready"],
        "blocked": r["blocked"],
        "req": [row for row in r["requirements"] if row["requirement"] == "interlocks"],
        "use_req": [row for row in r["requirements"] if row["requirement"] == "use"],
        "ev": r.get("interlocks"),
    }

print(json.dumps({
    "dots33": pick(res_33),
    "no_use_pass": pick(res_no_use_pass),
    "no_use_fail": pick(res_no_use_fail),
}))
`);

    // 1. 33 dots: non-blocking not_checked, accurate cap advice
    assert.equal(out.dots33.ready, true);
    assert.deepEqual(out.dots33.blocked, []);
    assert.equal(out.dots33.req[0].status, "not_checked");
    assert.equal(out.dots33.ev.inconclusive_only, true);
    assert.match(out.dots33.ev.fix, /cap exceeded/i);
    assert.doesNotMatch(out.dots33.ev.fix, /Provide unique, unambiguous closed BRep/i);

    // 2. Valid declared co-print without use() -> measured, ready=true, status='pass', no 'use' requirement error
    assert.equal(out.no_use_pass.ready, true);
    assert.deepEqual(out.no_use_pass.blocked, []);
    assert.deepEqual(out.no_use_pass.use_req, []);
    assert.equal(out.no_use_pass.req[0].status, "pass");

    // 3. Flat butt joint without use() -> measured and FAILS (ready=false)
    assert.equal(out.no_use_fail.ready, false);
    assert.equal(out.no_use_fail.req[0].status, "fail");
    assert.equal(out.no_use_fail.ev.interfaces[0].reason, "free_withdrawal");
  }
);

test(
  "Findings #6–#11: plain rigid grade grouping (PLA Basic+Matte, PETG+PETG HF, 3-slot PETG stripe) vs filled/flex separation, loose soft pad on anchor slot, piece counts, non-null failed_directions, use()-frame dedup, and stiffer-family anchor",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import tempfile
from pathlib import Path
from build123d import Box, Compound, Align, Pos, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
import build123d as cad
import joint_evidence
from project3mf import export, export_parts, project_factory
from purpose import inspect_purpose

body = Pos(0, 0, 0) * Box(40, 20, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
stripe = Pos(0, 0, 6) * Box(10, 4, 1, align=(Align.CENTER, Align.CENTER, Align.MIN))

def run_no_use_materials(mats):
    with tempfile.TemporaryDirectory() as tmp:
        sp = Path(tmp) / "design.py"
        sp.write_text('PURPOSE = {"for": "shell", "modelled_on": "simple cover"}\\n')
        proj = project_factory({})(materials=mats)
        proj.add_part(body, name="Shell", filament=1, object="Cover")
        proj.add_part(stripe, name="Accent", filament=2, object="Cover")
        out_base = Path(tmp) / "part"
        export(proj, out_base, "solid")
        export_parts(proj, out_base)
        r = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))
        return {"ready": r["ready"], "req": [x for x in r["requirements"] if x["requirement"] == "interlocks"]}

# Finding #6: PLA Basic + PLA Matte and PETG + PETG HF suppressed; PLA + PLA-CF and PLA + Support kept separate
pla_bm = run_no_use_materials(["PLA Basic", "PLA Matte"])
petg_hf = run_no_use_materials(["PETG", "PETG HF"])
pla_cf = run_no_use_materials(["PLA Basic", "PLA-CF"])
tpu_grades = run_no_use_materials(["TPU 90A", "TPU 75A"])

# Finding #6 (3-slot): PETG + TPU + second PETG colour stripe -> once TPU declared, PETG stripe NOT flagged as undeclared_material_slot
with BuildSketch(Plane.XY) as sk:
    with BuildLine():
        Polyline((-2.5, -2.5), (-4.5, -6.5), (4.5, -6.5), (2.5, -2.5), (-2.5, -2.5))
    make_face()
key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
locked_pad = Box(10, 4, 2.0).moved(Location((0, -0.5, 4.0))) + key
housing = Box(28, 12, 8.0).moved(Location((0, -4.5, 4.0))) - locked_pad
petg_stripe = Box(8, 2, 1.0).moved(Location((8, -4.5, 8.5)))
pieces_3slot = [{
    "plate": 1,
    "object": "Clamp",
    "parts": [("Housing", housing), ("Locked pad", locked_pad), ("PETG stripe", petg_stripe)],
    "filaments": [1, 2, 3],
    "stock": {
        "kinds": {"petg": [housing], "tpu-95a": [locked_pad], "petg-hf": [petg_stripe]},
        "names": {"Housing": {"petg"}, "Locked_pad": {"tpu-95a"}, "PETG_stripe": {"petg-hf"}},
    },
}]
res_3slot = joint_evidence.measure(
    [{"printed_object": "Clamp", "anchored": "Housing", "flex": "Locked pad", "directions": "axes", "name": "Locked pad"}],
    [],
    pieces_3slot,
)

# Finding #7: Loose soft TPU pad on the anchor slot must NOT disappear!
loose_tpu = Box(6, 6, 2.0).moved(Location((12, 3.0, 4.0)))
pieces_soft_anchor = [{
    "plate": 1,
    "object": "Grip",
    "parts": [("Soft base", locked_pad), ("Rigid insert", housing), ("Loose soft pad", loose_tpu)],
    "filaments": [2, 1, 2],
    "stock": {
        "kinds": {"petg": [housing], "tpu-95a": [locked_pad, loose_tpu]},
        "names": {"Soft_base": {"tpu-95a"}, "Rigid_insert": {"petg"}, "Loose_soft_pad": {"tpu-95a"}},
    },
}]
res_soft_anchor = joint_evidence.measure(
    [{"printed_object": "Grip", "anchored": "Soft base", "flex": "Rigid insert", "directions": "axes", "name": "Reversed"}],
    [],
    pieces_soft_anchor,
)

# Finding #8 & #9: 3 separate TPU trims in one omitted part -> total_unverified=3 (pieces), non-null failed_directions
trim1 = Box(4, 2, 2.0).moved(Location((-8, 2.5, 4.0)))
trim2 = Box(4, 2, 2.0).moved(Location((0, 2.5, 4.0)))
trim3 = Box(4, 2, 2.0).moved(Location((8, 2.5, 4.0)))
pieces_3trims = [{
    "plate": 1,
    "object": "Clamp",
    "parts": [
        ("Housing", housing),
        ("Locked pad", locked_pad),
        ("Trims", trim1),
        ("Trims", trim2),
        ("Trims", trim3),
    ],
    "filaments": [1, 2, 2, 2, 2],
}]
res_3trims = joint_evidence.measure(
    [{"printed_object": "Clamp", "anchored": "Housing", "flex": "Locked pad", "directions": "axes", "name": "Locked pad"}],
    [],
    pieces_3trims,
)

# Finding #10: Pad verified via use() body is NOT double-reported as no_interlock_declared_on_object
res_use_only = joint_evidence.measure(
    [{"anchored": "Housing", "flex": "Locked pad", "directions": "axes", "name": "Use pad"}],
    [("Housing", housing), ("Locked pad", locked_pad)],
    [{"plate": 1, "object": "Clamp", "parts": [("Housing", housing), ("Locked pad", locked_pad)], "filaments": [1, 2]}],
)

# Finding #11: Large TPU grip (8000 mm^3) + smaller PETG core (1000 mm^3) -> example declaration picks PETG core as anchored, TPU grip as flex!
big_tpu = Box(40, 20, 10).moved(Location((0, 0, 5)))
small_petg = Box(10, 10, 10).moved(Location((0, 0, 5)))
check_roles = joint_evidence.unassessed_multimaterial_check([{
    "plate": 1,
    "object": "Handle",
    "parts": [("TPU grip", big_tpu), ("PETG core", small_petg)],
    "filaments": [1, 2],
    "stock": {
        "kinds": {"tpu-95a": [big_tpu], "petg": [small_petg]},
        "names": {"TPU_grip": {"tpu-95a"}, "PETG_core": {"petg"}},
    },
}])

print(json.dumps({
    "pla_bm": pla_bm,
    "petg_hf": petg_hf,
    "pla_cf": pla_cf,
    "tpu_grades": tpu_grades,
    "res_3slot": {"status": res_3slot["status"], "coverage": res_3slot["coverage"]},
    "res_soft_anchor": {"status": res_soft_anchor["status"], "coverage": res_soft_anchor["coverage"]},
    "res_3trims": {"coverage": res_3trims["coverage"], "says": res_3trims["says"]},
    "res_use_only": {"status": res_use_only["status"], "coverage": res_use_only["coverage"], "limits": res_use_only["limits"]},
    "check_roles": check_roles,
}))
`);

    // #6: Plain rigid same-polymer suppressed; filled & multi-hardness TPU kept separate
    assert.equal(out.pla_bm.ready, true);
    assert.deepEqual(out.pla_bm.req, []);
    assert.equal(out.petg_hf.ready, true);
    assert.deepEqual(out.petg_hf.req, []);
    assert.equal(out.pla_cf.ready, true);
    assert.equal(out.pla_cf.req[0].status, "not_checked");
    assert.equal(out.tpu_grades.ready, true);
    assert.equal(out.tpu_grades.req[0].status, "not_checked");

    // #6 (3-slot): PETG stripe is NOT flagged as undeclared_material_slot
    assert.equal(out.res_3slot.status, "pass");
    assert.equal(out.res_3slot.coverage.total_unverified, 0);

    // #7: Loose soft pad on anchor slot is reported as unassessed (NOT silently dropped!)
    assert.equal(out.res_soft_anchor.coverage.total_unverified, 1);
    assert.equal(out.res_soft_anchor.coverage.omitted_unverified[0].part, "Loose soft pad");

    // #8 & #9: 3 separate trims counted as 3 unverified pieces, and failed_directions has real labels (no nulls!)
    assert.equal(out.res_3trims.coverage.total_unverified, 3);
    assert.equal(out.res_3trims.coverage.unverified_parts, 1);
    assert.match(out.res_3trims.says, /3 unverified pieces/);
    const failedDirs = out.res_3trims.coverage.omitted_unverified[0].failed_directions;
    assert.ok(Array.isArray(failedDirs) && failedDirs.length > 0);
    assert.ok(failedDirs.every((d) => typeof d === "string" && d.length > 0));

    // #10: use()-frame verified pad is NOT double-reported as no_interlock_declared_on_object
    assert.equal(out.res_use_only.status, "pass");
    assert.equal(out.res_use_only.coverage.total_unverified, 0);
    assert.equal(out.res_use_only.coverage.assembly_frame_only.length, 1);
    assert.equal(out.res_use_only.coverage.assembly_frame_only[0].part, "Locked pad");

    // #11: Large TPU grip + smaller PETG core -> PETG core is anchored, TPU grip is flex!
    assert.equal(out.check_roles.objects[0].anchored_candidates[0], "PETG core");
    assert.equal(out.check_roles.example_declaration[0].anchored, "PETG core");
    assert.equal(out.check_roles.example_declaration[0].flex, "TPU grip");
  }
);

test(
  "Follow-up B, C, D, F: global direction cap stays ready with declared count; hinge half B, unknown loose anchor-slot part & cross-object use() name stay unverified; mixed inconclusive+defect prioritizes defect; split/extended partial directions aggregate cleanly",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 180000 },
  () => {
    const out = runPy(`
import tempfile
from pathlib import Path
from build123d import Box, Compound, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
import build123d as cad
import joint_evidence
from project3mf import export, export_parts, project_factory
from purpose import inspect_purpose

def make_captive_key(cx):
    with BuildSketch(Plane.XY) as sk:
        with BuildLine():
            Polyline((cx - 2.5, -2.5), (cx - 4.5, -6.5), (cx + 4.5, -6.5), (cx + 2.5, -2.5), (cx - 2.5, -2.5))
        make_face()
    key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
    return Box(10, 4, 2.0).moved(Location((cx, -0.5, 4.0))) + key

# B: 22 separately named dots x 6 axes = 132 directions (> 128 cap) -> non-blocking not_checked, explicit_declared=22
dots22 = [Box(2, 2, 2).moved(Location((i * 4.0, 0, 1.0))) for i in range(22)]
plate22 = Box(100, 10, 4).moved(Location((42.0, 0, 2.0)))
with tempfile.TemporaryDirectory() as tmp:
    sp = Path(tmp) / "design.py"
    decls22 = [
        {"printed_object": "Dots22", "anchored": "Plate", "flex": f"Dot {i}", "directions": "axes", "name": f"Dot {i}"}
        for i in range(22)
    ]
    sp.write_text("PURPOSE = " + repr({"for": "dot array", "modelled_on": "grip mat", "interlocks": decls22}) + "\\n")
    proj = project_factory({})(materials=["PETG", "TPU 95A"])
    proj.add_part(plate22, name="Plate", filament=1, object="Dots22")
    for i, d in enumerate(dots22):
        proj.add_part(d, name=f"Dot {i}", filament=2, object="Dots22")
    out_base = Path(tmp) / "part"
    export(proj, out_base, "solid")
    export_parts(proj, out_base)
    res_b = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))

# C1: Two PETG halves joined by a TPU living hinge; Half A declared, Half B merely touches hinge (detached from Half A) -> Half B MUST be unverified!
pad_a = make_captive_key(0.0)
half_a = Box(16, 12, 8.0).moved(Location((0.0, -4.5, 4.0))) - pad_a
hinge_web = Box(30, 4, 2.0).moved(Location((12.0, -0.5, 4.0))) + pad_a
half_b = Box(16, 12, 8.0).moved(Location((26.0, -4.5, 4.0)))  # detached from half_a by 10 mm!
connected_stripe = Box(6, 2, 1.0).moved(Location((0.0, -4.5, 8.5)))  # touches half_a at Z=8.0
res_c1 = joint_evidence.measure(
    [{"printed_object": "Hinge", "anchored": "Half A", "flex": "Hinge web", "directions": "axes", "name": "Half A lock"}],
    [],
    [{
        "plate": 1, "object": "Hinge",
        "parts": [("Half A", half_a), ("Hinge web", hinge_web), ("Half B", half_b), ("Stripe", connected_stripe)],
        "filaments": [1, 2, 1, 3],
        "stock": {
            "kinds": {"petg": [half_a, half_b], "tpu-95a": [hinge_web], "petg-hf": [connected_stripe]},
            "names": {"Half_A": {"petg"}, "Hinge_web": {"tpu-95a"}, "Half_B": {"petg"}, "Stripe": {"petg-hf"}},
        },
    }],
)

# C2: Unknown materials (no stock metadata) with a loose part on the anchor slot -> MUST be unverified!
loose_anchor_slot = Box(6, 6, 4.0).moved(Location((40.0, 0.0, 4.0)))
res_c2 = joint_evidence.measure(
    [{"printed_object": "Mystery", "anchored": "Half A", "flex": "Pad A", "directions": "axes", "name": "Pad A"}],
    [],
    [{
        "plate": 1, "object": "Mystery",
        "parts": [("Half A", half_a), ("Pad A", pad_a), ("Loose anchor piece", loose_anchor_slot)],
        "filaments": [1, 2, 1],
    }],
)

# C3: use() check on "Pad A" MUST NOT clear an unchecked "Pad A" on a second printed_object!
pad_other = make_captive_key(0.0).moved(Location((60.0, 0.0, 0.0)))
host_other = Box(16, 12, 8.0).moved(Location((60.0, -4.5, 4.0))) - pad_other
res_c3 = joint_evidence.measure(
    [{"anchored": "Half A", "flex": "Pad A", "directions": "axes", "name": "Use Pad A"}],
    [("Half A", half_a), ("Pad A", pad_a)],
    [
        {"plate": 1, "object": "Obj1", "parts": [("Half A", half_a), ("Pad A", pad_a)], "filaments": [1, 2]},
        {"plate": 1, "object": "Obj2", "parts": [("Host 2", host_other), ("Pad A", pad_other)], "filaments": [1, 2]},
    ],
)

# D1: Inconclusive (33 dots cap) listed FIRST + real defect (flat pad) SECOND -> MUST block with defect's fix & name!
dots33 = Compound(children=[Box(2, 2, 2).moved(Location((i * 4.0, 30.0, 1.0))) for i in range(33)])
flat_pad = Box(10, 3, 4.0).moved(Location((0.0, 3.0, 4.0)))
pieces_d = [{
    "plate": 1, "object": "Mixed",
    "parts": [("Host", half_a), ("Dots33", dots33), ("Flat pad", flat_pad)],
    "filaments": [1, 2, 2],
}]
res_d1_inc_first = joint_evidence.measure(
    [
        {"printed_object": "Mixed", "anchored": "Host", "flex": "Dots33", "directions": "axes", "name": "Dots33"},
        {"printed_object": "Mixed", "anchored": "Host", "flex": "Flat pad", "directions": "axes", "name": "Flat pad"},
    ],
    [],
    pieces_d,
)
res_d1_def_first = joint_evidence.measure(
    [
        {"printed_object": "Mixed", "anchored": "Host", "flex": "Flat pad", "directions": "axes", "name": "Flat pad"},
        {"printed_object": "Mixed", "anchored": "Host", "flex": "Dots33", "directions": "axes", "name": "Dots33"},
    ],
    [],
    pieces_d,
)

# D2: Inconclusive explicit joint + omitted loose piece -> not_checked, says mentions omitted piece, unverified_capacity=True!
res_d2 = joint_evidence.measure(
    [{"printed_object": "Mixed", "anchored": "Host", "flex": "Dots33", "directions": "axes", "name": "Dots33"}],
    [],
    pieces_d,
)

# F1: Split rows on same (anchored, flex) pair (±Z in row 1, ±X/±Y in row 2) -> combined complete_3d=True, partial_directions=0!
res_f1 = joint_evidence.measure(
    [
        {"printed_object": "Clamp", "anchored": "Half A", "flex": "Pad A", "directions": [[0, 0, 1], [0, 0, -1]], "name": "Pad A Z"},
        {"printed_object": "Clamp", "anchored": "Half A", "flex": "Pad A", "directions": [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]], "name": "Pad A XY"},
    ],
    [],
    [{"plate": 1, "object": "Clamp", "parts": [("Half A", half_a), ("Pad A", pad_a)], "filaments": [1, 2]}],
)

# F2: One-direction rule extended to second pad -> BOTH pads counted in partial_directions (2)!
pad_b = make_captive_key(24.0)
rail2 = Box(48, 12, 8.0).moved(Location((12.0, -4.5, 4.0))) - pad_a - pad_b
res_f2 = joint_evidence.measure(
    [{"printed_object": "Rail", "anchored": "Rail body", "flex": "Pad A", "directions": [[1, 0, 0]], "name": "Pad A"}],
    [],
    [{"plate": 1, "object": "Rail", "parts": [("Rail body", rail2), ("Pad A", pad_a), ("Pad B", pad_b)], "filaments": [1, 2, 2]}],
)

print(json.dumps({
    "b": {"ready": res_b["ready"], "req": [r for r in res_b["requirements"] if r["requirement"] == "interlocks"], "ev": res_b.get("interlocks")},
    "c1": {"coverage": res_c1["coverage"]},
    "c2": {"coverage": res_c2["coverage"]},
    "c3": {"coverage": res_c3["coverage"]},
    "d1_inc_first": {"status": res_d1_inc_first["status"], "says": res_d1_inc_first["says"], "fix": res_d1_inc_first.get("fix")},
    "d1_def_first": {"status": res_d1_def_first["status"], "says": res_d1_def_first["says"], "fix": res_d1_def_first.get("fix")},
    "d2": {"status": res_d2["status"], "says": res_d2["says"], "unverified_capacity": res_d2.get("unverified_capacity"), "coverage": res_d2["coverage"]},
    "f1": {"status": res_f1["status"], "partial_directions": res_f1.get("partial_directions", False), "coverage": res_f1["coverage"]},
    "f2": {"status": res_f2["status"], "partial_directions": res_f2.get("partial_directions", False), "coverage": res_f2["coverage"]},
}))
`);

    // B: 22 named dots -> non-blocking not_checked, explicit_declared=22
    assert.equal(out.b.ready, true);
    assert.equal(out.b.req[0].status, "not_checked");
    assert.equal(out.b.ev.coverage.explicit_declared, 22);

    // C1: Half B is unverified, connected PETG stripe is skipped
    assert.equal(out.c1.coverage.total_unverified, 1);
    assert.equal(out.c1.coverage.omitted_unverified[0].part, "Half B");

    // C2: Loose unknown-material part on anchor slot is unverified
    assert.equal(out.c2.coverage.total_unverified, 1);
    assert.equal(out.c2.coverage.omitted_unverified[0].part, "Loose anchor piece");

    // C3: Ambiguous "Pad A" across 2 printed objects is NOT cleared by use()
    assert.equal(out.c3.coverage.total_unverified, 2);

    // D1: Inconclusive + defect in BOTH orders fails with Flat pad's defect fix/says
    assert.equal(out.d1_inc_first.status, "fail");
    assert.match(out.d1_inc_first.says, /Flat pad/);
    assert.match(out.d1_inc_first.fix, /mechanical stop/i);
    assert.equal(out.d1_def_first.status, "fail");
    assert.match(out.d1_def_first.says, /Flat pad/);
    assert.match(out.d1_def_first.fix, /mechanical stop/i);

    // D2: Inconclusive + omitted loose piece -> not_checked, unverified_capacity=true, says names Flat pad
    assert.equal(out.d2.status, "not_checked");
    assert.equal(out.d2.unverified_capacity, true);
    assert.equal(out.d2.coverage.total_unverified, 1);
    assert.match(out.d2.says, /Flat pad/);

    // F1: Split rows covering all 6 axes combine to complete_3d -> partial_directions=false
    assert.equal(out.f1.status, "pass");
    assert.equal(out.f1.partial_directions, false);
    assert.equal(out.f1.coverage.partial_directions, 0);

    // F2: Extended 1-direction rule counts BOTH Pad A and Pad B as partial (2)
    assert.equal(out.f2.status, "pass");
    assert.equal(out.f2.partial_directions, true);
    assert.equal(out.f2.coverage.partial_directions, 2);
  }
);

test(
  "Residual #2 (Repro S & C6): slim 0.2/0.5 mm hinge gaps and loose sibling in a multi-solid part are caught, while flush stripes (0 / 0.02 mm) and bonded stripe chains pass",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Compound, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
import joint_evidence

with BuildSketch(Plane.XY) as sk:
    with BuildLine():
        Polyline((-2.5, -2.5), (-4.5, -6.5), (4.5, -6.5), (2.5, -2.5), (-2.5, -2.5))
    make_face()
key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
pad_a = Box(10, 4, 2.0).moved(Location((0.0, -0.5, 4.0))) + key
hinge_web = Box(24, 4, 2.0).moved(Location((6.0, -0.5, 4.0))) + pad_a
half_a = Box(16, 12, 8.0).moved(Location((0.0, -4.5, 4.0))) - hinge_web  # X in [-8, 8]

def check_gap(gap_mm):
    half_b = Box(16, 12, 8.0).moved(Location((8.0 + gap_mm + 8.0, -4.5, 4.0)))
    return joint_evidence.measure(
        [{"printed_object": "Hinge", "anchored": "Half A", "flex": "Hinge web", "directions": "axes", "name": "Half A lock"}],
        [],
        [{
            "plate": 1, "object": "Hinge",
            "parts": [("Half A", half_a), ("Hinge web", hinge_web), ("Half B", half_b)],
            "filaments": [1, 2, 1],
            "stock": {
                "kinds": {"petg": [half_a, half_b], "tpu-95a": [hinge_web]},
                "names": {"Half_A": {"petg"}, "Hinge_web": {"tpu-95a"}, "Half_B": {"petg"}},
            },
        }],
    )

gap_02 = check_gap(0.2)
gap_05 = check_gap(0.5)

# C6: One part ("Decor") has 1 solid touching Half A at Z=8.0 AND 1 loose solid 40 mm away -> MUST count 1 unverified piece!
touching_solid = Box(6, 4, 1.0).moved(Location((0.0, -4.5, 8.5)))
loose_solid = Box(6, 4, 1.0).moved(Location((48.0, -4.5, 8.5)))
res_c6 = joint_evidence.measure(
    [{"printed_object": "Hinge", "anchored": "Half A", "flex": "Hinge web", "directions": "axes", "name": "Half A lock"}],
    [],
    [{
        "plate": 1, "object": "Hinge",
        "parts": [("Half A", half_a), ("Hinge web", hinge_web), ("Decor", touching_solid), ("Decor", loose_solid)],
        "filaments": [1, 2, 3, 3],
        "stock": {
            "kinds": {"petg": [half_a], "tpu-95a": [hinge_web], "petg-hf": [touching_solid, loose_solid]},
            "names": {"Half_A": {"petg"}, "Hinge_web": {"tpu-95a"}, "Decor": {"petg-hf"}},
        },
    }],
)

# Flush stripe at 0.02 mm + second stripe bonded on top of the first (bonded stripe chain) -> 0 unverified!
stripe_1 = Box(6, 4, 1.0).moved(Location((0.0, -4.5, 8.52)))  # 0.02 mm above Half A top (Z=8.0)
stripe_2 = Box(4, 2, 1.0).moved(Location((0.0, -4.5, 9.52)))  # touches stripe_1 at Z=9.02
res_chain = joint_evidence.measure(
    [{"printed_object": "Hinge", "anchored": "Half A", "flex": "Hinge web", "directions": "axes", "name": "Half A lock"}],
    [],
    [{
        "plate": 1, "object": "Hinge",
        "parts": [("Half A", half_a), ("Hinge web", hinge_web), ("Stripe 1", stripe_1), ("Stripe 2", stripe_2)],
        "filaments": [1, 2, 3, 3],
        "stock": {
            "kinds": {"petg": [half_a], "tpu-95a": [hinge_web], "petg-hf": [stripe_1, stripe_2]},
            "names": {"Half_A": {"petg"}, "Hinge_web": {"tpu-95a"}, "Stripe_1": {"petg-hf"}, "Stripe_2": {"petg-hf"}},
        },
    }],
)

print(json.dumps({
    "gap_02": {"coverage": gap_02["coverage"]},
    "gap_05": {"coverage": gap_05["coverage"]},
    "c6": {"coverage": res_c6["coverage"]},
    "chain": {"status": res_chain["status"], "coverage": res_chain["coverage"]},
}))
`);

    assert.equal(out.gap_02.coverage.total_unverified, 1);
    assert.equal(out.gap_02.coverage.omitted_unverified[0].part, "Half B");
    assert.equal(out.gap_05.coverage.total_unverified, 1);
    assert.equal(out.gap_05.coverage.omitted_unverified[0].part, "Half B");

    assert.equal(out.c6.coverage.total_unverified, 1);
    assert.equal(out.c6.coverage.omitted_unverified[0].part, "Decor");
    assert.equal(out.c6.coverage.omitted_unverified[0].component_count, 1);

    assert.equal(out.chain.status, "pass");
    assert.equal(out.chain.coverage.total_unverified, 0);
  }
);

test(
  "Automatic advisory geometric screen on omitted PURPOSE.interlocks: distinguishes 0/8 unretained vs 2/2 captive vs mixed soft parts, skips rigid-only/colour-only, caps complexity, and never blocks",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import tempfile, time
from pathlib import Path
from build123d import Box, Compound, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
import build123d as cad
import joint_evidence
from project3mf import export, export_parts, project_factory
from purpose import inspect_purpose

def make_captive_key(cx):
    with BuildSketch(Plane.XY) as sk:
        with BuildLine():
            Polyline((cx - 2.5, -2.5), (cx - 4.5, -6.5), (cx + 4.5, -6.5), (cx + 2.5, -2.5), (cx - 2.5, -2.5))
        make_face()
    key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
    return Box(10, 4, 2.0).moved(Location((cx, -0.5, 4.0))) + key

# 1. Positive unrelated fixture: 2 captive dovetail TPU pads on PETG clamp, PURPOSE.interlocks omitted (no use())
cap1 = make_captive_key(0.0)
cap2 = make_captive_key(24.0)
clamp_body = Box(48, 12, 8.0).moved(Location((12.0, -4.5, 4.0))) - cap1 - cap2
t0 = time.perf_counter()
with tempfile.TemporaryDirectory() as tmp:
    sp = Path(tmp) / "design.py"
    sp.write_text('PURPOSE = {"for": "jaw clamp with captive cushions", "modelled_on": "bench clamp"}\\n')
    proj = project_factory({})(materials=["PETG", "TPU 95A"])
    proj.add_part(clamp_body, name="Clamp body", filament=1, object="Clamp")
    proj.add_part(Compound(children=[cap1, cap2]), name="Cushions", filament=2, object="Clamp")
    out_base = Path(tmp) / "part"
    export(proj, out_base, "solid")
    export_parts(proj, out_base)
    res_pos = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))
pos_ms = round((time.perf_counter() - t0) * 1000.0, 1)

# 2. Negative fixture (0/8 pads): 4 grouped front pads + 4 grouped back pads sitting flush on PETG body (zero capture)
plate_8 = Box(80, 12, 8.0).moved(Location((30.0, 0.0, 4.0)))
front_4 = [Box(8, 2, 4.0).moved(Location((i * 18.0, 7.0, 4.0))) for i in range(4)]
back_4 = [Box(8, 2, 4.0).moved(Location((i * 18.0, -7.0, 4.0))) for i in range(4)]
t1 = time.perf_counter()
res_neg8 = joint_evidence.unassessed_multimaterial_check([{
    "plate": 1, "object": "Guard",
    "parts": [("Body", plate_8)] + [("Front pads", p) for p in front_4] + [("Back pads", p) for p in back_4],
    "filaments": [1] + [2] * 8,
    "stock": {
        "kinds": {"petg": [plate_8], "tpu-95a": front_4 + back_4},
        "names": {"Body": {"petg"}, "Front_pads": {"tpu-95a"}, "Back_pads": {"tpu-95a"}},
    },
}])
neg8_ms = round((time.perf_counter() - t1) * 1000.0, 1)

# 3. Mixed fixture: 1 captive pad + 1 flush unretained pad in same multi-solid part
unret = Box(10, 2, 4.0).moved(Location((24.0, 2.5, 4.0)))
host_mix = Box(48, 12, 8.0).moved(Location((12.0, -4.5, 4.0))) - cap1
res_mix = joint_evidence.unassessed_multimaterial_check([{
    "plate": 1, "object": "MixedClamp",
    "parts": [("Body", host_mix), ("Pads", cap1), ("Pads", unret)],
    "filaments": [1, 2, 2],
    "stock": {
        "kinds": {"petg": [host_mix], "tpu-95a": [cap1, unret]},
        "names": {"Body": {"petg"}, "Pads": {"tpu-95a"}},
    },
}])

# 4. Irrelevant rigid+rigid (PLA + PLA-CF) -> not_checked, NO inferred_screen!
res_rigid = joint_evidence.unassessed_multimaterial_check([{
    "plate": 1, "object": "Bracket",
    "parts": [("Core", plate_8), ("Skin", front_4[0])],
    "filaments": [1, 2],
    "stock": {
        "kinds": {"pla": [plate_8], "pla-cf": [front_4[0]]},
        "names": {"Core": {"pla"}, "Skin": {"pla-cf"}},
    },
}])

# 5. Over-cap soft array (15 pads > 12 cap) -> capped=True, screened_components=12, non-blocking
pads_15 = [Box(4, 2, 4.0).moved(Location((i * 6.0, 7.0, 4.0))) for i in range(15)]
plate_15 = Box(100, 12, 8.0).moved(Location((42.0, 0.0, 4.0)))
res_cap = joint_evidence.unassessed_multimaterial_check([{
    "plate": 1, "object": "Mat15",
    "parts": [("Body", plate_15)] + [("Dots", p) for p in pads_15],
    "filaments": [1] + [2] * 15,
    "stock": {
        "kinds": {"petg": [plate_15], "tpu-95a": pads_15},
        "names": {"Body": {"petg"}, "Dots": {"tpu-95a"}},
    },
}])

print(json.dumps({
    "pos": {
        "ready": res_pos["ready"],
        "blocked": res_pos["blocked"],
        "req": [r for r in res_pos["requirements"] if r["requirement"] == "interlocks"],
        "ev": res_pos.get("interlocks"),
        "ms": pos_ms,
    },
    "neg8": {"ev": res_neg8, "ms": neg8_ms},
    "mix": res_mix,
    "rigid": res_rigid,
    "cap": res_cap,
}))
`);

    // 1. Positive 2/2 captive pads: advisory only, status='not_checked', ready=true, blocked=[]
    assert.equal(out.pos.ready, true);
    assert.deepEqual(out.pos.blocked, []);
    assert.equal(out.pos.req[0].status, "not_checked");
    assert.equal(out.pos.ev.status, "not_checked");
    assert.equal(out.pos.ev.blocking, false);
    assert.equal(out.pos.ev.inferred_screen.advisory_only, true);
    assert.equal(out.pos.ev.inferred_screen.screened_components, 2);
    assert.equal(out.pos.ev.inferred_screen.locked_all_axes, 2);
    assert.equal(out.pos.ev.inferred_screen.free_withdrawal, 0);

    // 2. Negative 0/8 unretained pads: status='not_checked', blocking=false, 0/8 locked, 8/8 open_path
    assert.equal(out.neg8.ev.status, "not_checked");
    assert.equal(out.neg8.ev.blocking, false);
    assert.equal(out.neg8.ev.inferred_screen.advisory_only, true);
    assert.equal(out.neg8.ev.inferred_screen.screened_components, 8);
    assert.equal(out.neg8.ev.inferred_screen.locked_all_axes, 0);
    assert.equal(out.neg8.ev.inferred_screen.open_path, 8);
    assert.equal(out.neg8.ev.inferred_screen.free_withdrawal, 8);
    assert.ok(out.neg8.ev.inferred_screen.objects[0].parts[0].open_axes.length > 0);
    assert.doesNotMatch(out.neg8.ev.says, /declared-free/i);
    assert.match(out.neg8.ev.says, /8 with an open path/);

    // 3. Mixed 1 locked + 1 unretained
    assert.equal(out.mix.status, "not_checked");
    assert.equal(out.mix.inferred_screen.locked_all_axes, 1);
    assert.equal(out.mix.inferred_screen.open_path, 1);

    // 4. Rigid+rigid (PLA + PLA-CF) -> skipped by soft-vs-rigid screen (no inferred_screen)
    assert.equal(out.rigid.status, "not_checked");
    assert.equal(out.rigid.inferred_screen, undefined);

    // 5. Over-cap 15 soft solids -> capped at 12, reports 12 of 15 screened, 3 not screened, non-blocking
    assert.equal(out.cap.status, "not_checked");
    assert.equal(out.cap.blocking, false);
    assert.equal(out.cap.inferred_screen.capped, true);
    assert.equal(out.cap.inferred_screen.screened_components, 12);
    assert.equal(out.cap.inferred_screen.not_screened, 3);
    assert.equal(out.cap.inferred_screen.total_soft_components, 15);
    assert.match(out.cap.says, /12 of 15 screened, 3 not screened/);
  }
);

test(
  "Opus p17 regressions: screen error stays ready/not_checked, separates open path from assumed >0.5 mm play, reports 12 of 20 screened + 8 not screened, and single captive pad stays not_checked",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import tempfile
from pathlib import Path
from build123d import Box, Compound, Location, Plane, BuildSketch, BuildLine, Polyline, make_face, extrude
import build123d as cad
import joint_evidence
from project3mf import export, export_parts, project_factory
from purpose import inspect_purpose

def make_captive_key(cx):
    with BuildSketch(Plane.XY) as sk:
        with BuildLine():
            Polyline((cx - 2.5, -2.5), (cx - 4.5, -6.5), (cx + 4.5, -6.5), (cx + 2.5, -2.5), (cx - 2.5, -2.5))
        make_face()
    key = extrude(sk.sketch, 4.0).moved(Location((0, 0, 2.0)))
    return Box(10, 4, 2.0).moved(Location((cx, -0.5, 4.0))) + key

# 1. Screen kernel error must NOT block the design or drop the co-print advisory
cap1 = make_captive_key(0.0)
body1 = Box(24, 12, 8.0).moved(Location((0.0, -4.5, 4.0))) - cap1
orig_verify = joint_evidence.verify_interlocks
def boom(*args, **kwargs):
    raise RuntimeError("injected BRep kernel failure")
joint_evidence.verify_interlocks = boom
try:
    with tempfile.TemporaryDirectory() as tmp:
        sp = Path(tmp) / "design.py"
        sp.write_text('PURPOSE = {"for": "bumper", "modelled_on": "edge bumper"}\\n')
        proj = project_factory({})(materials=["PETG", "TPU 95A"])
        proj.add_part(body1, name="Body", filament=1, object="Bumper")
        proj.add_part(cap1, name="Pad", filament=2, object="Bumper")
        out_base = Path(tmp) / "part"
        export(proj, out_base, "solid")
        export_parts(proj, out_base)
        res_err = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))
finally:
    joint_evidence.verify_interlocks = orig_verify

# 2. Three-pad handle: 1 captive + 1 open-path + 1 with a 0.8 mm play stop (> 0.5 mm assumed limit)
# Build a T-key with 0.8 mm axial clearance along +Z before hitting the plate (locked in +/-X, +/-Y, -Z; 0.8 mm play in +Z)
slot_c = Box(4, 4, 3).moved(Location((60.0, 0, 1.5)))
plate_c = Box(18, 18, 3).moved(Location((60.0, 0, 1.5))) - slot_c
stem_c = Box(3.8, 3.8, 5.8).moved(Location((60.0, 0, 2.1)))  # Z=-0.8..5.0, connects head_c and top_cap_c
head_c = Box(10, 10, 2.0).moved(Location((60.0, 0, -1.8)))  # top at Z=-0.8, 0.8 mm below plate Z=0!
top_cap_c = Box(10, 10, 2.0).moved(Location((60.0, 0, 4.0)))  # sits flush on plate Z=3..5
key_play = stem_c + head_c + top_cap_c
# Open-path flat pad at X=30
flat_pad = Box(8, 2, 4.0).moved(Location((30.0, 2.5, 4.0)))
body_3 = (Box(46, 12, 8.0).moved(Location((15.0, -4.5, 4.0))) - cap1) + plate_c
res_3pad = joint_evidence.unassessed_multimaterial_check([{
    "plate": 1, "object": "Handle3",
    "parts": [("Body", body_3), ("Captive", cap1), ("Flat", flat_pad), ("PlayKey", key_play)],
    "filaments": [1, 2, 2, 2],
    "stock": {
        "kinds": {"petg": [body_3], "tpu-95a": [cap1, flat_pad, key_play]},
        "names": {"Body": {"petg"}, "Captive": {"tpu-95a"}, "Flat": {"tpu-95a"}, "PlayKey": {"tpu-95a"}},
    },
}])

# 3. 20 pieces (12 captive + 8 loose) -> 12 of 20 screened, 8 not screened
dots_12 = [Box(2, 2, 2).moved(Location((i * 4.0, 7.0, 4.0))) for i in range(12)]
dots_8 = [Box(2, 2, 2).moved(Location((i * 4.0, -7.0, 4.0))) for i in range(8)]
bar_20 = Box(60, 12, 8.0).moved(Location((24.0, 0.0, 4.0)))
res_20 = joint_evidence.unassessed_multimaterial_check([{
    "plate": 1, "object": "Mat20",
    "parts": [("Bar", bar_20)] + [("GroupA", d) for d in dots_12] + [("GroupB", d) for d in dots_8],
    "filaments": [1] + [2] * 20,
    "stock": {
        "kinds": {"petg": [bar_20], "tpu-95a": dots_12 + dots_8},
        "names": {"Bar": {"petg"}, "GroupA": {"tpu-95a"}, "GroupB": {"tpu-95a"}},
    },
}])

# 4. Single captive pad alone -> stays not_checked, unverified_components=1, ready=True
with tempfile.TemporaryDirectory() as tmp:
    sp = Path(tmp) / "design.py"
    sp.write_text('PURPOSE = {"for": "bumper", "modelled_on": "edge bumper"}\\n')
    proj = project_factory({})(materials=["PETG", "TPU 95A"])
    proj.add_part(body1, name="Body", filament=1, object="Bumper")
    proj.add_part(cap1, name="Pad", filament=2, object="Bumper")
    out_base = Path(tmp) / "part"
    export(proj, out_base, "solid")
    export_parts(proj, out_base)
    res_single_cap = inspect_purpose({"output": tmp, "name": "part", "script": str(sp)}, cad.import_step(str(out_base) + ".step"))

print(json.dumps({
    "err": {"ready": res_err["ready"], "blocked": res_err["blocked"], "req": [r for r in res_err["requirements"] if r["requirement"] == "interlocks"], "ev": res_err.get("interlocks")},
    "pad3": res_3pad,
    "mat20": res_20,
    "single_cap": {"ready": res_single_cap["ready"], "blocked": res_single_cap["blocked"], "req": [r for r in res_single_cap["requirements"] if r["requirement"] == "interlocks"], "ev": res_single_cap.get("interlocks")},
}))
`);

    // 1. Injected screen error -> ready=true, blocked=[], not_checked, original advisory intact
    assert.equal(out.err.ready, true);
    assert.deepEqual(out.err.blocked, []);
    assert.equal(out.err.req[0].status, "not_checked");
    assert.equal(out.err.ev.status, "not_checked");
    assert.equal(out.err.ev.unverified_components, 1);
    assert.equal(out.err.ev.inferred_screen.inconclusive, 1);
    assert.ok(out.err.ev.inferred_screen.objects[0].parts[0].reasons.includes("screen_error"));

    // 2. Three-pad handle: never says "declared-free", separates open path from >0.5 mm play
    assert.doesNotMatch(out.pad3.says, /declared-free/i);
    assert.equal(out.pad3.inferred_screen.locked_all_axes, 1);
    assert.equal(out.pad3.inferred_screen.open_path, 1);
    assert.equal(out.pad3.inferred_screen.excessive_play, 1);
    assert.match(out.pad3.says, /1 with an open path/);
    assert.match(out.pad3.says, /1 with more than 0\.5 mm of play/);

    // 3. 20 pieces -> 12 of 20 screened, 8 not screened
    assert.equal(out.mat20.inferred_screen.total_soft_components, 20);
    assert.equal(out.mat20.inferred_screen.screened_components, 12);
    assert.equal(out.mat20.inferred_screen.not_screened, 8);
    assert.match(out.mat20.says, /12 of 20 screened, 8 not screened/);

    // 4. Single captive pad alone stays not_checked and unverified
    assert.equal(out.single_cap.ready, true);
    assert.deepEqual(out.single_cap.blocked, []);
    assert.equal(out.single_cap.req[0].status, "not_checked");
    assert.equal(out.single_cap.ev.status, "not_checked");
    assert.equal(out.single_cap.ev.unverified_components, 1);
  }
);
