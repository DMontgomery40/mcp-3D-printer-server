// Regression for a child that exits while its helper still owns the slicer's output pipes (#765).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { trackedMkdtemp } from "../support/temp.mjs";
import { runSlicerProcess } from "../../dist/slicer/run-slicer.js";
import { SlicerError } from "../../dist/slicer/slicer-error.js";

const alive = pid => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function until(predicate) {
  const end = Date.now() + 5000;
  while (!predicate() && Date.now() < end) await delay(20);
  assert.ok(predicate());
}

for (const mode of ["exit then abort", "abort before exit", "timeout", "owned group"]) {
  test("slicer releases its output pipes on " + mode, { skip: process.platform === "win32", timeout: 12_000 }, async t => {
    const root = await trackedMkdtemp(path.join(os.tmpdir(), "slicer-pipes-"));
    const receipt = path.join(root, "pids");
    const escaped = mode !== "owned group";
    const childExits = mode === "exit then abort" || mode === "timeout";
    const controller = new AbortController();
    const code = `
      const helper = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
        detached: ${escaped}, stdio: ["ignore", 1, 2],
      });
      helper.unref();
      console.error("fixture tail");
      require("node:fs").writeFileSync(${JSON.stringify(receipt)}, [process.pid, helper.pid].join(","));
      if (!${childExits}) setTimeout(() => {}, 10000);
    `;
    const run = runSlicerProcess({
      command: process.execPath, args: ["-e", code], slicerType: "fixture",
      timeoutMs: mode === "timeout" ? 2000 : 9000,
      ...(mode === "exit then abort" ? { isCancelled: () => controller.signal.aborted } : { signal: controller.signal }),
    }).then(() => assert.fail("cancelled slicer returned output"), error => error);
    await until(() => existsSync(receipt) && /^\d+,\d+$/.test(readFileSync(receipt, "utf8")));
    const [child, helper] = readFileSync(receipt, "utf8").split(",").map(Number);
    t.after(async () => {
      for (const pid of [child, helper]) {
        if (Number.isSafeInteger(pid) && pid > 1 && alive(pid)) try { process.kill(pid, "SIGKILL"); } catch {}
      }
      await run.catch(() => {});
    });
    if (childExits) await until(() => !alive(child));
    assert.ok(alive(helper));
    if (mode !== "timeout") controller.abort();
    const result = await Promise.race([run, delay(mode === "timeout" ? 5300 : 3300, null, { ref: false })]);
    assert.ok(result instanceof SlicerError, "slicer must settle while an escaped helper still owns the pipes");
    assert.equal(result.phase, "execution");
    assert.equal(result.details.cancelled, mode !== "timeout");
    assert.equal(result.details.timedOut, mode === "timeout");
    assert.match(result.details.stderrTail, /fixture tail/);
    if (escaped) assert.equal(alive(helper), true, "no attempt to kill an unrelated process group");
    else await until(() => !alive(helper));
    await until(() => !alive(child));
  });
}

test("a previously cancelled request never starts the slicer", async () => {
  await assert.rejects(runSlicerProcess({ command: "no-such-executable", args: [], timeoutMs: 2000,
    slicerType: "fixture", signal: AbortSignal.abort() }), e => e instanceof SlicerError && e.details.cancelled === true);
});

test("an already cancelled automatic slice retains its structured execution error", async () => {
  const { STLManipulator } = await import("../../dist/stl/stl-manipulator.js");
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "aborted-slice-"));
  const manipulator = new STLManipulator(root);
  await assert.rejects(
    manipulator.sliceSTL("unused.3mf", "bambustudio", "unused-slicer", undefined, undefined, undefined,
      undefined, undefined, undefined, AbortSignal.abort()),
    e => e instanceof SlicerError && e.phase === "execution" && e.details.cancelled === true && !e.details.timedOut);
});
