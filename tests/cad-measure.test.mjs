// How well purpose.py measures use()'s bodies: its meshes against the real surfaces, its distances against known ones,
// and a contact area known by hand (cad_measure_check.py). Needs a Python with the pinned CAD runtime: CAD_PYTHON, or
// CAD_E2E_DATA_DIR/runtime/bin/python.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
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
const run = async (...args) => JSON.parse((await promisify(execFile)(python, ["-I", "-B", ...args], { timeout: 280000, maxBuffer: 1 << 26 })).stdout || "null");
let measured;
const results = () => (measured ??= run(here("./cad_measure_check.py")));

test("a mesh follows the surface as closely as asked, and says how far off it is", runtime, async () => {
  for (const [name, m] of Object.entries((await results()).meshes)) {
    assert.ok(m.strays <= m.says, `${name}: ${m.strays} mm off, but says ${m.says}`);
    assert.ok(m.says <= 1.5 * m.tol, `${name}: ${m.says} mm off`);
    assert.ok(Math.abs(m.volume / m.real - 1) < 0.01, `${name}: ${m.volume} mm^3 of ${m.real}`);
  }
});

test("a distance the kernel overstates is held to what the meshes allow, and a right one is left as it is", runtime, async () => {
  const { gaps } = await results();
  assert.ok(gaps.cones.kernel > 13.7, "the kernel measures this pair right now: find another, or drop the guard");
  for (const way of ["gap", "back"]) {
    assert.ok(gaps.cones[way] >= 12.68 && gaps.cones[way] < 12.85, `cones: ${gaps.cones[way]}`);
    for (const [name, mm] of [["spheres 3 mm apart", 3], ["on a table", 0], ["ring round a pin", 0.8]])
      assert.ok(Math.abs(gaps[name][way] - mm) < 1e-6, `${name}: ${gaps[name][way]}`);
  }
});

test("a block taped along a broad curve is on over all its back, not only where two coarse meshes cross", runtime, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-measure-"));
  try {
    const request = path.join(dir, "request.json");
    fs.writeFileSync(path.join(dir, "p.json"), "{}");
    fs.writeFileSync(request, JSON.stringify({ output: dir, name: "part", script: here("./fixtures/cad-purpose/tape_wide_curve.py"), parameters: path.join(dir, "p.json"), mode: "solid" }));
    await promisify(execFile)(python, ["-I", "-B", here("../src/cad/worker.py"), "build", request], { timeout: 240000 });
    const { purpose } = await run(here("../src/cad/worker.py"), "inspect", request);
    const area = Number(/^(\d+) mm\^2/.exec(purpose.requirements.find((r) => r.requirement === "mounts dash").says)[1]);
    assert.ok(Math.abs(area - 4805) < 25, `${area} mm^2 of 4805 is on the dash`);      // 60 mm by the 80.1 mm of arc over an 80 mm chord
    assert.ok(purpose.requirements.some(row=>row.requirement==="tape on dash"&&row.status==="not_modelled"));
    assert.ok(purpose.loads.every(row=>!("peak_tension_kpa" in row)), "a curved section has no planar tape stress");
    assert.ok(purpose.loads.find((l) => l.case === "gravity").moment_nm < 0.01, "the load is over the middle of the tape");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
