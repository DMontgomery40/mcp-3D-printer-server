import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { magnet } from "../dist/cad/magnets.js";
import { resolveConnections } from "../dist/cad/connection-checks.js";
import { resolveGrade } from "../dist/cad/materials.js";
import { analyzeSlicedGcode } from "../dist/slicer/manufacturing-check.js";
import { analyzeBeamInterlockingGcode } from "../dist/slicer/beam-evidence.js";
import { floatingRegions } from "../dist/slicer/floating-regions.js";
import { probeProgram } from "../dist/slicer/section-probe.js";

const python = process.env.CAD_PYTHON || process.env.CAD_TEST_PYTHON;
const cadDir = fileURLToPath(new URL("../src/cad/", import.meta.url));
const runtime = { skip: !python && "set CAD_PYTHON to the pinned CAD runtime", timeout: 120000 };

test("Pass 2: convex magnet pull-force decay never linearly overestimates intermediate gap capacity", () => {
  // At 0 mm gap pull is 10 N, at 2 mm pull is 2 N; dipole decay is strictly convex so at 1 mm
  // linear interpolation (6 N) can severely overestimate actual force. Must bracket conservatively [2, 10].
  const r = magnet({
    mate: "magnet",
    diameter_mm: 8,
    thickness_mm: 3,
    clearance_mm: 1,
    load: { normal_n: 4, tangent_n: 1 },
    test: {
      source: "bench pull curve",
      conditions: "room temperature",
      points: [
        { gap_mm: 0, readings_n: [10] },
        { gap_mm: 2, readings_n: [2] },
      ],
    },
  });
  assert.equal(r.basis, "measured-interpolation");
  assert.deepEqual(r.per_site_n, [2, 6]);
  assert.equal(r.demand?.result, "shortfall");
  assert.equal(r.demand?.minimum_mu, undefined);
});

test("Pass 2: stabilizing gravity is never amplified by safety_factor > 1 on magnetic joints", () => {
  // A small 5x1 mm magnet pair (pull ~1.3 N) with 5 N stabilizing gravity into the seat (gravity_n: [0,0,-5])
  // facing an upward imposed pull of 4 N (opening_n: 4) at safety_factor 2:
  // Scaling stabilizing gravity by safety_factor=2 would give 1.3 + 10 - 8 = +3.3 N (false pass!),
  // whereas keeping stabilizing gravity unfactored (1.0x) gives 1.3 + 5 - 8 = -1.7 N (tensile fail!).
  const out = {
    ready: true,
    purpose: {
      ready: true,
      requirements: [],
      blocked: [],
      not_checked: [],
      connections: [
        {
          name: "lid_catch",
          between: ["base", "lid"],
          by: "magnet",
          factor: 2,
          opening_n: 4,
          layout: {
            gap_mm: 0.4,
            fixed: [{ x_mm: 0, y_mm: 0, z_mm: 0, pole: "N", diameter_mm: 5, thickness_mm: 1, grade: "N35" }],
            moving: [{ x_mm: 0, y_mm: 0, z_mm: 0.4, pole: "S", diameter_mm: 5, thickness_mm: 1, grade: "N35" }],
          },
          support_mm: [[-20, -20], [20, -20], [20, 20], [-20, 20]],
          plane_mm: 0,
          seats: [
            { body: "f0", host: "base", facing: "N", access: "enclose", method: "enclose", diameter_mm: 5, thickness_mm: 1, axial_play_mm: 0.1, away_mm: 0.2 },
            { body: "m0", host: "lid", facing: "S", access: "seam", method: "bond", diameter_mm: 5, thickness_mm: 1, axial_play_mm: 0, away_mm: 0 },
          ],
          demand: { gravity_n: [0, 0, -5], moment_nmm: [0, 0], shock_n: 0, arm_mm: [0, 0, 5], moving: ["lid"] },
        },
      ],
    },
  };
  resolveConnections(out);
  assert.equal(out.ready, false, JSON.stringify(out.purpose.connections[0].response));
  assert.equal(out.purpose.connections[0].response.modes.tensile, "fail");
  assert.equal(out.purpose.connections[0].response.opening_demand_n, 8);
});

test("Pass 2: materials.json densities and abrasive 0.2 mm nozzle exclusions are accurate", () => {
  const pc = resolveGrade("Generic PC");
  const pacf = resolveGrade("Generic PA-CF");
  const pecf = resolveGrade("Generic PE-CF");
  assert.equal(pc?.profile_density_g_cm3, 1.2);
  assert.equal(pacf?.profile_density_g_cm3, 1.12);
  assert.equal(pecf?.profile_density_g_cm3, 1.05);
  for (const name of ["Bambu PLA Glow", "Bambu PLA Galaxy", "Bambu PLA Metal"]) {
    const g = resolveGrade(name);
    assert.ok(g, name);
    assert.ok(!g.nozzles_mm?.includes(0.2), `${name} should not allow 0.2 mm nozzle`);
  }
});

test("Pass 2: manufacturing-check handles G2/G3 micro-arcs without 360-deg wrap and skips M620..M621 purge blocks", () => {
  const gcode = [
    "; filament_type = PLA",
    "; nozzle_diameter = 0.4",
    "; layer_height = 0.2",
    "G90",
    "M83",
    "; CHANGE_LAYER",
    "; Z_HEIGHT: 0.2",
    "G1 Z0.2",
    "; FEATURE: Outer wall",
    "G0 X100 Y100",
    "G1 X120 Y100 E0.8",
    "G1 X120 Y120 E0.8",
    "G1 X100 Y120 E0.8",
    "G1 X100 Y100 E0.8",
    // Filament change macro M620..M621 extruding in mid-air over chute at X=10 Y=10 must NOT flag floating bridge
    "M620 S1A",
    "G0 X10 Y10",
    "G1 X60 Y10 E5.0 F1200",
    "M621 S1A",
    "; CHANGE_LAYER",
    "; Z_HEIGHT: 0.4",
    "G1 Z0.4",
    "; FEATURE: Outer wall",
    "G0 X100 Y100",
    // Micro-arcs (0.0005 mm CCW with G3, and 0.0005 mm CW with G2 on R=50 mm): must NOT sweep 360 deg into air!
    "G3 X100.0005 Y100.0000 I0 J50 E0.0001 F1800",
    "G2 X100.0000 Y100.0000 I-0.0005 J50 E0.0001 F1800",
    "G1 X120 Y100 E0.8",
    "G1 X120 Y120 E0.8",
    "G1 X100 Y120 E0.8",
    "G1 X100 Y100 E0.8",
    "; EXECUTABLE_BLOCK_END",
  ].join("\n");
  const res = analyzeSlicedGcode(gcode);
  const bad = res.findings.filter((f) => /bridge|unsupported|overhang|cantilever/i.test(f.code));
  assert.deepEqual(bad, [], JSON.stringify(bad));
});

test("Pass 2: beam-evidence preserves alternating weave under variable-layer-height interleaving", () => {
  const lines = [
    "M83",
    "G90",
    // Interleaved variable layer heights: T0 at 0.20, T1 at 0.30, T0 at 0.40, T1 at 0.50
    "; CHANGE_LAYER", "; Z_HEIGHT: 0.20", "; LAYER_HEIGHT: 0.20", "G1 Z0.20 F600",
    "T0", "; TYPE:Internal solid infill",
    "G0 X10 Y10 F6000", "G1 X30 Y10 E0.8 F1200",
    "; CHANGE_LAYER", "; Z_HEIGHT: 0.30", "; LAYER_HEIGHT: 0.10", "G1 Z0.30 F600",
    "T1", "; TYPE:Internal solid infill",
    "G0 X10 Y10 F6000", "G1 X30 Y10 E0.8 F1200",
    "; CHANGE_LAYER", "; Z_HEIGHT: 0.40", "; LAYER_HEIGHT: 0.10", "G1 Z0.40 F600",
    "T0", "; TYPE:Internal solid infill",
    "G0 X10 Y10 F6000", "G1 X30 Y10 E0.8 F1200",
    "; CHANGE_LAYER", "; Z_HEIGHT: 0.50", "; LAYER_HEIGHT: 0.10", "G1 Z0.50 F600",
    "T1", "; TYPE:Internal solid infill",
    "G0 X10 Y10 F6000", "G1 X30 Y10 E0.8 F1200",
  ].join("\n");
  const res = analyzeBeamInterlockingGcode(lines, [1.75, 1.75]);
  assert.ok(res.evidence.total_oscillating_cells > 50, JSON.stringify(res));
});

test("Pass 2: floatingRegions catches a separate body hovering 0.20 mm above the bed (plate_mm=0.15)", () => {
  const box = ([x0, y0, z0], [x1, y1, z1]) => {
    const p = (i) => [i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0];
    const q = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
    return q.flatMap(([a, b, c, d]) => [[a, b, c], [a, c, d]]).flatMap((t) => t.flatMap((i) => p(i)));
  };
  const tris = Float64Array.from([
    ...box([0, 0, 0], [20, 20, 10]),
    ...box([40, 0, 0.20], [50, 10, 0.35]), // separate body hovering 1 layer (0.20 mm) off the plate, thin depth 0.15 mm!
  ]);
  const found = floatingRegions(tris);
  assert.equal(found.count, 1, JSON.stringify(found));
  assert.ok(Math.abs(found.regions[0].z - 0.20) < 1e-4, JSON.stringify(found.regions));
});

test("Pass 2: section-probe flags predominantly transverse sparse infill along a beam span", () => {
  const diameter = 1.75, area = Math.PI * diameter ** 2 / 4;
  const eFor = (vol) => (vol / area).toFixed(6);
  const lines = [
    "; filament_diameter = 1.75,",
    "G90",
    "M83",
  ];
  for (let i = 0; i < 4; i++) {
    const z = (0.5 + i * 0.5).toFixed(2);
    lines.push("; CHANGE_LAYER", `; Z_HEIGHT: ${z}`, "; LAYER_HEIGHT: 0.5", "; OBJECT_ID: 7", "T0", "; FEATURE: Sparse infill");
    // Purely transverse passes along Y (perpendicular to beam axis X!) spaced tightly so every bin has extrusion
    for (let x = 0.5; x <= 69.5; x += 0.5) {
      lines.push(`G0 X${x} Y1`, `G1 X${x} Y13 E${eFor(1.0)}`);
    }
  }
  const res = probeProgram(lines.join("\n"), [diameter], {
    window_mm: [10, 1, 60, 13],
    axis: "x",
    fixture: "clamp_min",
    force_n: 0.1,
    materials: [{ tool: 0, grade: "PLA", modulus_mpa: [2000, 2000], source: "Synthetic" }],
  });
  assert.equal(res.status, "sensitivity_only", JSON.stringify(res));
  assert.ok(
    res.flags?.some((w) => /transverse/i.test(w)),
    JSON.stringify(res)
  );
});

test("Pass 2 (Python CAD): cantilevered tape cleavage/peel, single-rest tipping, world penetration & un-eroded bridge span", runtime, () => {
  const r = spawnSync(python, ["-I", "-B", "-c", `
import sys, tempfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(cadDir)})
import build123d as b
import trimesh
import geometry, purpose, manufacturability

with tempfile.TemporaryDirectory() as d:
    d = Path(d)

    # 1) Cantilevered 300 g mass 500 mm out on a 60x38 mm VHB pad MUST FAIL sustained tape sizing!
    pad = b.Pos(0, 2, 0) * b.Box(60, 4, 38)
    arm = b.Pos(0, 252, 0) * b.Box(10, 500, 10)
    part = pad + arm; part.label = "bracket"
    load = b.Pos(0, 500, 15) * b.Box(40, 40, 20); load.label = "held:weight"
    wall = b.Pos(0, -10, 0) * b.Box(400, 20, 400); wall.label = "world:wall"
    step = d / "cantilever.step"
    b.export_step(b.Compound(children=[part, load, wall]), str(step))
    spec = purpose.compile_purpose({
        "for": "wall bracket", "modelled_on": "wall hook",
        "holds": [{"body": "weight", "mass_g": 300}],
        "mounts": [{"body": "wall", "by": "tape"}],
        "material": "PLA",
    })
    reqs = purpose.evaluate(step, spec)[0]
    tape = next(r for r in reqs if r["requirement"] == "tape on wall, sustained")
    assert tape["status"] == "fail", tape

    # 2) Single-support brick hanging 30 mm off a 10 mm ledge MUST FAIL as unsupported (CoM outside single rest)
    ledge = b.Pos(0, 0, 10) * b.Box(10, 30, 20); ledge.label = "stand"
    brick = b.Pos(25, 0, 25) * b.Box(60, 20, 10); brick.label = "held:brick"
    desk = b.Pos(0, 0, -10) * b.Box(300, 300, 20); desk.label = "world:desk"
    step2 = d / "tipping.step"
    b.export_step(b.Compound(children=[ledge, brick, desk]), str(step2))
    spec2 = purpose.compile_purpose({
        "for": "desk stand", "modelled_on": "desk stand",
        "holds": [{"body": "brick", "mass_g": 100}],
        "mounts": [{"body": "desk", "by": "rests"}],
        "material": "PLA",
    })
    reqs2 = purpose.evaluate(step2, spec2)[0]
    assert any(r["status"] != "pass" and "brick" in r["requirement"] for r in reqs2), reqs2

    # 3) Part penetrating world:wall by 5 mm MUST FAIL even though it touches wall
    pen = b.Pos(0, 5, 0) * b.Box(60, 20, 60); pen.label = "bracket"
    wall3 = b.Pos(0, -10, 0) * b.Box(400, 20, 400); wall3.label = "world:wall"
    step3 = d / "pen.step"
    b.export_step(b.Compound(children=[pen, wall3]), str(step3))
    spec3 = purpose.compile_purpose({
        "for": "wall plate", "modelled_on": "wall plate",
        "mounts": [{"body": "wall", "by": "tape"}],
        "material": "PLA",
    })
    reqs3 = purpose.evaluate(step3, spec3)[0]
    assert any(r["status"] == "fail" and ("world" in r.get("requirement", "").lower() or "inside" in r.get("says", "").lower() or "same space" in r.get("says", "").lower()) for r in reqs3), reqs3

    # 4) Manufacturability: 20 mm bridge over air reports >= 19.5 mm span (not eroded by -0.70 mm!)
    bridge_shape = (
        b.Pos(-15, 0, 5) * b.Box(10, 20, 10)
        + b.Pos(15, 0, 5) * b.Box(10, 20, 10)
        + b.Pos(0, 0, 11) * b.Box(40, 20, 2)
    )
    bstl = d / "bridge.stl"
    b.export_stl(bridge_shape, str(bstl))
    bm = trimesh.load(str(bstl), force="mesh")
    mm = geometry.manifold(bm)
    mres = manufacturability.check_manufacturability(mm, bm)
    bridges = [f for f in mres.get("regions", []) if f.get("kind") in ("bridge", "open_mouth_roof")]
    assert bridges and max(f["max_span_mm"] for f in bridges) >= 19.5, mres
print("ALL PYTHON PASS 2 REGRESSIONS OK")
`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
});
