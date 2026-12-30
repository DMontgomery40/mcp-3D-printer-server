import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { history } from "../dist/cad/response.js";

const python = process.env.CAD_PYTHON ??
  (process.env.CAD_E2E_DATA_DIR && path.join(process.env.CAD_E2E_DATA_DIR, "runtime/bin/python"));

test("1,500 supports agree with the tilt cone and 96 rigid STEP poses pass", {
  skip: python ? false : "set CAD_PYTHON to the pinned runtime",
}, () => {
  const script = fileURLToPath(new URL("./cad_reference_check.py", import.meta.url));
  const check = spawnSync(python, ["-I", "-B", script], { encoding: "utf8", timeout: 120000 });
  assert.equal(check.status, 0, check.error?.message ?? check.stderr);
  assert.deepEqual(JSON.parse(check.stdout), { unstable: 906, stable: 594, near_edge: 500, rigid_transforms: 96 });
});

// Add each step's contribution independently. The first interval starts at
// zero, so only the later intervals use logarithmic time interpolation.
function reactionAt({ times_s: times, response, changes }, t) {
  return changes.reduce((force, change, i) => {
    const age = t - change.at_s;
    if (age < 0) return force;
    const step = change.input - (changes[i - 1]?.input ?? 0);
    const j = times.findIndex(time => time >= age);
    if (j === 0) return force + step * response[0];
    const a = times[j - 1], b = times[j];
    const fraction = j === 1 ? age / b : Math.log(age / a) / Math.log(b / a);
    return force + step * ((1 - fraction) * response[j - 1] + fraction * response[j]);
  }, 0);
}

test("2,000 relaxation histories catch tensile reactions between positive readings", () => {
  let state = 4765, negative = 0, between = 0;
  const random = () => ((state = (1664525 * state + 1013904223) >>> 0) / 2**32);
  for (let k = 0; k < 2000; k++) {
    const response = [100], times = [0], changes = [{ at_s: 0, input: random() }];
    for (let i = 1; i < 8; i++) {
      times.push(times.at(-1) + random() * 2 + .003);
      response.push(response.at(-1) * (.3 + random() * .7));
    }
    const end = times.at(-1);
    for (let i = 1; i <= 5; i++) changes.push({ at_s: (i + random() * .9) / 6 * end, input: random() });
    const spec = {
      kind: "relaxation", grade: "test", reference_input: 1, times_s: times,
      response, changes, evaluate_s: [end], linear_superposition: true,
    };
    const result = history(spec);
    const direct = t => reactionAt(spec, t);
    assert.ok(Math.abs(result.samples[0].response - direct(end)) < 1e-9, "final response, case " + k);

    // This search can supply a counterexample. It cannot establish that
    // the reaction was positive for an entire continuous interval.
    const eventMin = Math.min(...changes.map(c => direct(c.at_s)), direct(end));
    let minimum = eventMin;
    for (let i = 1; i < 1000; i++) minimum = Math.min(minimum, direct(end * i / 1000));
    for (const { at_s } of changes) {
      for (const t of times) if (at_s + t < end) minimum = Math.min(minimum, direct(at_s + t));
    }
    if (minimum < -1e-7) {
      negative++;
      if (eventMin >= 0) between++;
      assert.equal(result.samples[0].requires_bilateral_history, true, "lost contact, case " + k);
      assert.ok(result.first_tensile_check_s >= 0 && result.first_tensile_check_s <= end, "witness, case " + k);
    }
    if (result.first_tensile_check_s !== undefined) {
      assert.ok(direct(result.first_tensile_check_s) < 1e-9, "tensile witness, case " + k);
    }
  }
  assert.deepEqual({ negative, between }, { negative: 1922, between: 38 });
});
