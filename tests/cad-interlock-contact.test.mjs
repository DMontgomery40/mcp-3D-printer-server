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
  "Finding #1: tiny side rub or lip graze cannot hide 1.4 mm free play; sound dovetails and cleared T-keys still pass",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import math
from build123d import Box, Pos, Plane, Polygon, extrude
from interlocks import verify_interlocks

def B(x, y, z, p=(0, 0, 0)):
    return Pos(p[0], p[1], p[2] + z / 2.0) * Box(x, y, z)

shaft = B(9.6, 9.6, 4)
base = B(20, 20, 12) - B(10, 10, 12)
stop = B(10, 10, 3, (0, 0, 5.4)) - B(5, 5, 3, (0, 0, 5.4))
rub = B(0.21, 1, 1, (4.895, 0, 0))
lip = B(10, 10, 0.1, (0, 0, 4.05)) - B(9.58, 9.58, 0.1, (0, 0, 4.05))

def check_stop(name, anchor):
    return verify_interlocks(
        {"name": name, "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.3},
        {"a": anchor, "f": shaft},
    )

control = check_stop("control_no_rub", base + stop)
side_rub = check_stop("side_rub_then_stop", base + stop + rub)
lip_graze = check_stop("lip_graze_then_stop", base + stop + lip)

# Sound 14 deg x 4 mm dovetail (zero clearance)
u = 4.0 * math.tan(math.radians(14))
k_dove = extrude(Plane.YZ * Polygon((-4, 0), (4, 0), (4 + u, -4), (-4 - u, -4), align=None), 10, both=True)
a_dove = B(20, 24, 12, (0, 0, -12)) - k_dove
f_dove = k_dove + B(20, 8, 1.5)
sound_dove = verify_interlocks(
    {"name": "sound_dovetail", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.3},
    {"a": a_dove, "f": f_dove},
)

# Sound T-key with 0.1 mm axial clearance
kk = B(4, 4, 4) + B(9, 9, 4, (0, 0, 4))
a_t = B(14, 14, 12) - kk
f_t = B(3.8, 3.8, 6, (0, 0, -2)) + B(8.8, 8.8, 3.9, (0, 0, 4))
sound_t = verify_interlocks(
    {"name": "sound_t_0p1_clearance", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.3},
    {"a": a_t, "f": f_t},
)

print(json.dumps({
    "control": control,
    "side_rub": side_rub,
    "lip_graze": lip_graze,
    "sound_dove": sound_dove,
    "sound_t": sound_t,
}))
`);

    for (const key of ["control", "side_rub", "lip_graze"]) {
      const r = out[key];
      assert.equal(r.status, "fail", `${key} must fail`);
      assert.equal(r.summary.geometric_defect_interfaces, 1, `${key} must be a geometric defect`);
      assert.equal(r.summary.inconclusive_interfaces, 0);
      const iface = r.interfaces[0];
      assert.equal(iface.reason, "excessive_free_play", `${key} must report excessive_free_play`);
      assert.equal(iface.failure_kind, "geometric_defect");
      const ev = iface.directions[0].evidence;
      assert.equal(ev.near_seat_passed, false);
      assert.ok(ev.first_contact_mm >= 1.35 && ev.first_contact_mm <= 1.5, `${key} first_contact_mm=${ev.first_contact_mm}`);
    }

    assert.equal(out.sound_dove.status, "pass");
    assert.equal(out.sound_dove.interfaces[0].reason, "locked");
    assert.ok(out.sound_dove.interfaces[0].directions[0].evidence.first_contact_mm <= 0.16);

    assert.equal(out.sound_t.status, "pass");
    assert.equal(out.sound_t.interfaces[0].reason, "locked");
    assert.ok(out.sound_t.interfaces[0].directions[0].evidence.first_contact_mm <= 0.16);
  }
);

test(
  "Finding #3: shallow dovetails report inconclusive shallow_contact while true grazes, butt joints, and open slides stay geometric defects",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import math
from build123d import Box, Pos, Plane, Polygon, extrude, Location
from interlocks import verify_interlocks, INCONCLUSIVE_REASONS

def B(x, y, z, p=(0, 0, 0)):
    return Pos(p[0], p[1], p[2] + z / 2.0) * Box(x, y, z)

def dove(ang_deg, depth, w=8.0, L=20.0):
    u = depth * math.tan(math.radians(ang_deg))
    s = Plane.YZ * Polygon((-w / 2, 0), (w / 2, 0), (w / 2 + u, -depth), (-w / 2 - u, -depth), align=None)
    k = extrude(s, L / 2.0, both=True)
    return B(L, 24, 8 + depth, (0, 0, -8 - depth)) - k, k + B(L, w, 1.5)

cases = {}
for label, ang, d in [("d14_2", 14, 2), ("d20_2", 20, 2), ("d8_4", 8, 4), ("d14_3", 14, 3)]:
    a, f = dove(ang, d)
    cases[label] = verify_interlocks(
        {"name": label, "anchored": "a", "flex": "f", "directions": [[0, 0, 1]]},
        {"a": a, "f": f},
    )

# Mixed interface: +Z is shallow (14 deg x 2 mm) while +X is open slide -> geometric defect must win
a_sh, f_sh = dove(14, 2)
mixed = verify_interlocks(
    {"name": "shallow_plus_open_slide", "anchored": "a", "flex": "f", "directions": [[0, 0, 1], [1, 0, 0]]},
    {"a": a_sh, "f": f_sh},
)

# True grazing slop: 0.04 mm wall overlap (depth ~0.04 mm < 0.1 mm floor)
wall_base = Box(6, 10, 14).moved(Location((-3, 0, 7)))
step_slop = Box(0.04, 10, 12).moved(Location((0.02, 0, 6.2)))
slop = verify_interlocks(
    {"name": "grazing_slop", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]]},
    {"a": wall_base + step_slop, "f": Box(6, 10, 10).moved(Location((3, 0, -5)))},
)

# True thin detent/graze lips (< 0.1 mm hydraulic depth)
sh_lip = B(10, 10, 4)
wall_lip = B(14, 14, 12) - B(10, 10, 12)
thin_graze_lip = B(14, 14, 0.4, (0, 0, 4)) - B(9.9, 9.9, 0.4, (0, 0, 4))
tiny_graze = verify_interlocks(
    {"name": "thin_graze_lip", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]]},
    {"a": wall_lip + thin_graze_lip, "f": sh_lip},
)

# Flat butt joint
butt = verify_interlocks(
    {"name": "flat_butt", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]]},
    {"a": B(10, 10, 5, (0, 0, -5)), "f": B(10, 10, 5, (0, 0, 0))},
)

print(json.dumps({
    "in_set": "shallow_contact" in INCONCLUSIVE_REASONS,
    "cases": cases,
    "mixed": mixed,
    "slop": slop,
    "tiny_graze": tiny_graze,
    "butt": butt,
}))
`);

    assert.equal(out.in_set, true);

    for (const label of ["d14_2", "d20_2", "d8_4"]) {
      const r = out.cases[label];
      assert.equal(r.status, "fail");
      assert.equal(r.summary.inconclusive_interfaces, 1, `${label} must be inconclusive`);
      assert.equal(r.summary.geometric_defect_interfaces, 0, `${label} must not be a geometric defect`);
      const iface = r.interfaces[0];
      assert.equal(iface.reason, "shallow_contact", `${label} reason`);
      assert.equal(iface.failure_kind, "insufficient_checking", `${label} failure_kind`);
      assert.match(iface.says, /2\*V\/A/i);
      const d = iface.directions[0];
      assert.equal(d.reason, "shallow_contact");
      assert.equal(d.path_proven_open, false);
      assert.ok(d.evidence.lock_depth_mm > 0.1 && d.evidence.lock_depth_mm < 0.3);
      assert.ok(d.evidence.interference_volume_mm3 >= 0.5);
    }

    assert.equal(out.cases.d14_3.status, "pass");
    assert.equal(out.cases.d14_3.interfaces[0].reason, "locked");
    assert.ok(out.cases.d14_3.interfaces[0].directions[0].evidence.lock_depth_mm >= 0.3);

    // Mixed shallow + open slide must fail as geometric defect (free_withdrawal)
    assert.equal(out.mixed.status, "fail");
    assert.equal(out.mixed.interfaces[0].reason, "free_withdrawal");
    assert.equal(out.mixed.interfaces[0].failure_kind, "geometric_defect");
    assert.equal(out.mixed.summary.geometric_defect_interfaces, 1);

    // True grazing slop and tiny sub-volume graze stay geometric defects
    for (const [name, r] of [["slop", out.slop], ["tiny_graze", out.tiny_graze]]) {
      assert.equal(r.status, "fail", `${name} must fail`);
      assert.equal(r.interfaces[0].reason, "contact_slop_below_lock_threshold", `${name} reason`);
      assert.equal(r.interfaces[0].failure_kind, "geometric_defect", `${name} failure_kind`);
      assert.equal(r.summary.geometric_defect_interfaces, 1);
      assert.equal(r.summary.inconclusive_interfaces, 0);
    }

    // Flat butt joint stays proven open free_withdrawal
    assert.equal(out.butt.status, "fail");
    assert.equal(out.butt.interfaces[0].reason, "free_withdrawal");
    assert.equal(out.butt.interfaces[0].failure_kind, "geometric_defect");
    assert.equal(out.butt.interfaces[0].directions[0].path_proven_open, true);
  }
);

test(
  "Finding #12: prism sweep never falsely reports disjoint on curved faces (sphere or horizontal cylinder) while preserving open round-pin bore proof",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Pos, Rot, Sphere, Cylinder
import interlocks as I

def B(x, y, z, p=(0, 0, 0)):
    return Pos(p[0], p[1], p[2] + z / 2.0) * Box(x, y, z)

blk = B(20, 20, 5, (0, 0, 9.5)).solid()
Z = (0.0, 0.0, 1.0)

b1 = I._Budget(600)
sphere_st, _ = I._prism_sweep_check((Pos(0, 0, 5) * Sphere(4)).solid(), blk, Z, 3.0, b1)
b2 = I._Budget(600)
xcyl_st, xcyl_w = I._prism_sweep_check((Pos(0, 0, 5) * Rot(0, 90, 0) * Cylinder(4, 20)).solid(), blk, Z, 3.0, b2)
b3 = I._Budget(600)
ycyl_st, _ = I._prism_sweep_check((Pos(0, 0, 5) * Rot(90, 0, 0) * Cylinder(4, 20)).solid(), blk, Z, 3.0, b3)

# Round pin in through-bore along X: must still prove open along +-X and lock along +-Y, +-Z
bore = B(10, 20, 20, (0, 0, -10)) - (Rot(0, 90, 0) * Cylinder(4.0, 12.0))
pin = Rot(0, 90, 0) * Cylinder(3.8, 12.0)
pin_res = I.verify_interlocks(
    {"name": "round_pin_in_bore", "anchored": "bore", "flex": "pin", "directions": "axes"},
    {"bore": bore, "pin": pin},
)

print(json.dumps({
    "sphere_st": sphere_st,
    "xcyl_st": xcyl_st,
    "xcyl_has_witness": xcyl_w is not None,
    "ycyl_st": ycyl_st,
    "pin_res": pin_res,
}))
`);

    assert.notEqual(out.sphere_st, "disjoint", "sphere under block must never be marked disjoint");
    assert.notEqual(out.ycyl_st, "disjoint", "horizontal Y-cylinder under block must never be marked disjoint");
    assert.equal(out.xcyl_st, "witness");
    assert.equal(out.xcyl_has_witness, true);

    assert.equal(out.pin_res.status, "fail");
    const byLabel = Object.fromEntries(out.pin_res.interfaces[0].directions.map((d) => [d.label, d]));
    assert.equal(byLabel["[+1,+0,+0]"].reason, "free_withdrawal");
    assert.equal(byLabel["[+1,+0,+0]"].path_proven_open, true);
    assert.equal(byLabel["[-1,+0,+0]"].reason, "free_withdrawal");
    assert.equal(byLabel["[-1,+0,+0]"].path_proven_open, true);
    for (const lbl of ["[+0,+1,+0]", "[+0,-1,+0]", "[+0,+0,+1]", "[+0,+0,-1]"]) {
      assert.equal(byLabel[lbl].status, "pass", `pin must lock along ${lbl}`);
    }
  }
);

test(
  "Finding A: thin T-key heads (0.4-1.6 mm) pass at tight free-play limits with accurate first_contact_mm, while continuous thin rub + far stop never falsely passes",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
import math
from build123d import Box, Pos, Plane, Polygon, extrude
from interlocks import verify_interlocks

def B(x, y, z, p=(0, 0, 0)):
    return Pos(p[0], p[1], p[2] + z / 2.0) * Box(x, y, z)

def T(h, w=9.0, neck=4.0):
    f = B(neck, neck, 3.0) + B(w, w, h, (0, 0, -h))
    a = B(14.0, 14.0, 12.0, (0, 0, -4.0)) - B(neck, neck, 8.0) - B(w, w, h, (0, 0, -h))
    return a, f

thin_fp05 = {}
thin_def = {}
for h in (0.4, 0.6, 0.8, 1.0, 1.2, 1.6):
    a, f = T(h)
    thin_fp05[str(h)] = verify_interlocks(
        {"name": f"t_{h}", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.5},
        {"a": a, "f": f},
    )
    thin_def[str(h)] = verify_interlocks(
        {"name": f"t_{h}_def", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]]},
        {"a": a, "f": f},
    )

a04, f04 = T(0.4)
thin_fp01 = verify_interlocks(
    {"name": "t_0.4_fp0.1", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.1},
    {"a": a04, "f": f04},
)

# 8 deg x 5 mm dovetail at tight 0.3 mm free play
u8 = 5.0 * math.tan(math.radians(8))
k8 = extrude(Plane.YZ * Polygon((-4, 0), (4, 0), (4 + u8, -5), (-4 - u8, -5), align=None), 10, both=True)
dove8 = verify_interlocks(
    {"name": "dove_8_5", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.3},
    {"a": B(20, 24, 13, (0, 0, -13)) - k8, "f": k8 + B(20, 8, 1.5)},
)

# Continuous 0.01 mm rub strip all the way from seat into a 1.4 mm far stop (no gap): must NOT falsely pass
shaft = B(9.6, 9.6, 4.0)
base = B(20, 20, 12) - B(10, 10, 12)
stop = B(10, 10, 3, (0, 0, 5.4)) - B(5, 5, 3, (0, 0, 5.4))
cont_rub = B(0.21, 1.0, 5.4, (4.895, 0, 0))
cont_rub_res = verify_interlocks(
    {"name": "continuous_rub_then_stop", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.3},
    {"a": base + stop + cont_rub, "f": shaft},
)

print(json.dumps({
    "thin_fp05": thin_fp05,
    "thin_def": thin_def,
    "thin_fp01": thin_fp01,
    "dove8": dove8,
    "cont_rub": cont_rub_res,
}))
`);

    for (const h of ["0.4", "0.6", "0.8", "1.0", "1.2", "1.6"]) {
      const r05 = out.thin_fp05[h];
      assert.equal(r05.status, "pass", `head ${h} at fp=0.5 must pass`);
      assert.equal(r05.interfaces[0].reason, "locked");
      assert.ok(r05.interfaces[0].directions[0].evidence.first_contact_mm <= 0.16, `head ${h} fp=0.5 fc=${r05.interfaces[0].directions[0].evidence.first_contact_mm}`);

      const rdef = out.thin_def[h];
      assert.equal(rdef.status, "pass", `head ${h} at default fp must pass`);
      assert.ok(rdef.interfaces[0].directions[0].evidence.first_contact_mm <= 0.16, `head ${h} default fc=${rdef.interfaces[0].directions[0].evidence.first_contact_mm}`);
    }

    assert.equal(out.thin_fp01.status, "pass");
    assert.ok(out.thin_fp01.interfaces[0].directions[0].evidence.first_contact_mm <= 0.11);

    assert.equal(out.dove8.status, "pass");
    assert.equal(out.dove8.interfaces[0].reason, "locked");

    assert.equal(out.cont_rub.status, "fail", "continuous 0.01 mm rub + far stop must never falsely pass");
    assert.ok(
      out.cont_rub.interfaces[0].reason === "uncertain_free_play" ||
      out.cont_rub.interfaces[0].reason === "excessive_free_play",
      `unexpected reason ${out.cont_rub.interfaces[0].reason}`
    );
  }
);

test(
  "Finding B: global direction and interface caps emit non-blocking not_checked with all declared rows preserved, while malformed inputs still fail",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Pos
from interlocks import verify_interlocks, MAX_INTERFACES, MAX_TOTAL_DIRECTIONS

def B(x, y, z, p=(0, 0, 0)):
    return Pos(p[0], p[1], p[2] + z / 2.0) * Box(x, y, z)

# Repro O: 22 separately named dots with axes -> 132 directions > MAX_TOTAL_DIRECTIONS (128)
ifaces_22 = [{"name": f"Dot {i}", "anchored": "Body", "flex": f"Dot {i}", "directions": "axes"} for i in range(22)]
solids_min = {"Body": B(10, 10, 10)}
dir_cap = verify_interlocks(ifaces_22, solids_min)

# Interface cap: 33 interfaces with 1 direction each -> 33 > MAX_INTERFACES (32)
ifaces_33 = [{"name": f"Iface {i}", "anchored": "Body", "flex": f"Pad {i}", "directions": [[0, 0, 1]]} for i in range(33)]
iface_cap = verify_interlocks(ifaces_33, solids_min)

# Malformed entry inside an over-cap list must still fail (never masked as not_checked)
bad_list = ifaces_33[:32] + ["not-a-dict"]
malformed_cap = verify_interlocks(bad_list, solids_min)

print(json.dumps({
    "max_ifaces": MAX_INTERFACES,
    "max_dirs": MAX_TOTAL_DIRECTIONS,
    "dir_cap": dir_cap,
    "iface_cap": iface_cap,
    "malformed_cap": malformed_cap,
}))
`);

    assert.equal(out.max_ifaces, 32);
    assert.equal(out.max_dirs, 128);

    assert.equal(out.dir_cap.status, "not_checked");
    assert.equal(out.dir_cap.reason, "complexity_cap_exceeded");
    assert.equal(out.dir_cap.failure_kind, "insufficient_checking");
    assert.equal(out.dir_cap.interfaces.length, 22);
    assert.equal(out.dir_cap.summary.total_interfaces, 22);
    assert.equal(out.dir_cap.summary.declared_interfaces, 22);
    assert.equal(out.dir_cap.summary.total_directions, 132);
    assert.equal(out.dir_cap.summary.geometric_defect_interfaces, 0);
    assert.equal(out.dir_cap.summary.inconclusive_interfaces, 22);
    assert.ok(out.dir_cap.interfaces.every((r) => r.status === "not_checked" && r.reason === "complexity_cap_exceeded"));

    assert.equal(out.iface_cap.status, "not_checked");
    assert.equal(out.iface_cap.reason, "complexity_cap_exceeded");
    assert.equal(out.iface_cap.interfaces.length, 33);
    assert.equal(out.iface_cap.summary.declared_interfaces, 33);
    assert.equal(out.iface_cap.summary.geometric_defect_interfaces, 0);

    assert.equal(out.malformed_cap.status, "fail");
    assert.equal(out.malformed_cap.reason, "invalid_interface");
    assert.equal(out.malformed_cap.summary.geometric_defect_interfaces, 1);
  }
);

test(
  "Finding E: small studs stay consistently shallow_contact regardless of 0.5 mm^3 lock volume floor, and adding a far backup stop never worsens a near-seat ledge",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Pos, Cylinder, Align
from interlocks import verify_interlocks

def B(x, y, z, p=(0, 0, 0)):
    return Pos(p[0], p[1], p[2] + z / 2.0) * Box(x, y, z)

A = (Align.CENTER, Align.CENTER, Align.MIN)
def stud(nk, hd, th):
    f = Cylinder(nk / 2.0, 2.0, align=A) + Pos(0, 0, -th) * Cylinder(hd / 2.0, th, align=A)
    a = B(8, 8, 6, (0, 0, -4)) - (f + Cylinder(nk / 2.0, 3.0, align=A))
    return a, f

s_small_a, s_small_f = stud(1.0, 1.6, 0.4)
s_med_a, s_med_f = stud(1.2, 1.8, 0.4)
s_big_a, s_big_f = stud(2.0, 3.0, 1.0)

stud_small = verify_interlocks({"name": "stud_1_1p6_0p4", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]]}, {"a": s_small_a, "f": s_small_f})
stud_med = verify_interlocks({"name": "stud_1p2_1p8_0p4", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]]}, {"a": s_med_a, "f": s_med_f})
stud_big = verify_interlocks({"name": "stud_2_3_1", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]]}, {"a": s_big_a, "f": s_big_f})

sh = B(10, 10, 4)
wall = B(14, 14, 12) - B(10, 10, 12)
ledge = B(14, 14, 0.3, (0, 0, 4)) - B(9, 9, 0.3, (0, 0, 4))
stop = B(14, 14, 3, (0, 0, 5.4)) - B(5, 5, 3, (0, 0, 5.4))

ledge_only = verify_interlocks({"name": "ledge_only", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.3}, {"a": wall + ledge, "f": sh})
ledge_plus_stop = verify_interlocks({"name": "ledge_plus_stop", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.3}, {"a": wall + ledge + stop, "f": sh})
far_stop_only = verify_interlocks({"name": "far_stop_only", "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": 0.3}, {"a": wall + stop, "f": sh})

print(json.dumps({
    "stud_small": stud_small,
    "stud_med": stud_med,
    "stud_big": stud_big,
    "ledge_only": ledge_only,
    "ledge_plus_stop": ledge_plus_stop,
    "far_stop_only": far_stop_only,
}))
`);

    for (const [label, r] of [["stud_small", out.stud_small], ["stud_med", out.stud_med]]) {
      assert.equal(r.status, "fail", `${label} must be shallow_contact`);
      assert.equal(r.interfaces[0].reason, "shallow_contact", `${label} reason`);
      assert.equal(r.interfaces[0].failure_kind, "insufficient_checking");
      assert.equal(r.summary.geometric_defect_interfaces, 0);
      assert.equal(r.summary.inconclusive_interfaces, 1);
    }
    assert.ok(out.stud_small.interfaces[0].directions[0].evidence.interference_volume_mm3 < 0.5);
    assert.equal(out.stud_big.status, "pass");
    assert.equal(out.stud_big.interfaces[0].reason, "locked");

    for (const [label, r] of [["ledge_only", out.ledge_only], ["ledge_plus_stop", out.ledge_plus_stop]]) {
      assert.equal(r.status, "fail", `${label} must report shallow_contact`);
      assert.equal(r.interfaces[0].reason, "shallow_contact", `${label} reason`);
      assert.equal(r.interfaces[0].failure_kind, "insufficient_checking");
      assert.equal(r.summary.geometric_defect_interfaces, 0);
      assert.equal(r.summary.inconclusive_interfaces, 1);
    }

    assert.equal(out.far_stop_only.status, "fail");
    assert.equal(out.far_stop_only.interfaces[0].reason, "excessive_free_play");
    assert.equal(out.far_stop_only.interfaces[0].failure_kind, "geometric_defect");
    assert.equal(out.far_stop_only.summary.geometric_defect_interfaces, 1);
  }
);

test(
  "Residual #1 (p16): multi-probe gap check rejects tiny lip + far stop on thin heads, keeps full-width shallow shoulder advisory, and preserves sound thin keys",
  { skip: available ? false : "Set CAD_PYTHON to the pinned build123d runtime", timeout: 120000 },
  () => {
    const out = runPy(`
from build123d import Box, Pos
from interlocks import verify_interlocks

def B(x, y, z, p=(0, 0, 0)):
    return Pos(p[0], p[1], p[2] + z / 2.0) * Box(x, y, z)

def head_lip_stop(h, p, t, at, th):
    a = (
        B(14, 14, 14, (0, 0, -3))
        - B(9, 9, 11)
        + (B(9, 9, t, (0, 0, h)) - B(9 - 2 * p, 9 - 2 * p, t, (0, 0, h)))
        + (B(9, 9, th, (0, 0, h + at)) - B(4, 4, th, (0, 0, h + at)))
    )
    f = B(9, 9, h) + B(4, 4, 13)
    return a, f

def key(h, w=9):
    return B(14, 14, 12, (0, 0, -4)) - B(4, 4, 8) - B(w, w, h, (0, 0, -h)), B(4, 4, 3) + B(w, w, h, (0, 0, -h))

def run_one(name, a, f, fp=0.5):
    return verify_interlocks(
        {"name": name, "anchored": "a", "flex": "f", "directions": [[0, 0, 1]], "max_free_play_mm": fp},
        {"a": a, "f": f},
    )

print(json.dumps({
    "lip_005_02": run_one("lip_005_02", *head_lip_stop(0.8, 0.05, 0.2, 1.2, 2.0)),
    "lip_005_04": run_one("lip_005_04", *head_lip_stop(0.8, 0.05, 0.4, 1.2, 2.0)),
    "lip_010_02": run_one("lip_010_02", *head_lip_stop(0.8, 0.10, 0.2, 1.2, 2.0)),
    "shoulder_25_012": run_one("shoulder_25_012", *head_lip_stop(0.8, 2.5, 0.12, 1.2, 2.0)),
    "sound_04": run_one("sound_04", *key(0.4)),
    "sound_08": run_one("sound_08", *key(0.8)),
}))
`);

    for (const name of ["lip_005_02", "lip_005_04", "lip_010_02"]) {
      const r = out[name];
      assert.equal(r.status, "fail", `${name} must not pass`);
      assert.equal(r.interfaces[0].reason, "excessive_free_play", `${name} reason`);
      assert.equal(r.interfaces[0].failure_kind, "geometric_defect");
      assert.equal(r.summary.geometric_defect_interfaces, 1);
    }

    const sh = out.shoulder_25_012;
    assert.equal(sh.status, "fail");
    assert.equal(sh.interfaces[0].reason, "shallow_contact");
    assert.equal(sh.interfaces[0].failure_kind, "insufficient_checking");
    assert.equal(sh.summary.geometric_defect_interfaces, 0);
    assert.equal(sh.summary.inconclusive_interfaces, 1);

    for (const name of ["sound_04", "sound_08"]) {
      const r = out[name];
      assert.equal(r.status, "pass", `${name} must still pass`);
      assert.equal(r.interfaces[0].reason, "locked");
      assert.ok(r.summary.boolean_ops_used <= 20, `${name} ops=${r.summary.boolean_ops_used}`);
      assert.ok(r.limits.some((l) => /8 points/i.test(l)), "must document 8-probe continuity bound");
      assert.ok(r.limits.some((l) => /upper bound/i.test(l) && /first_contact_mm/i.test(l)), "must document first_contact_mm as upper bound");
    }
  }
);
