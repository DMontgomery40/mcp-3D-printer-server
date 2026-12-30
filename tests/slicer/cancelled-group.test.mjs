import assert from "node:assert/strict";
import { test } from "node:test";
import { drainStoppedSlicerGroup } from "../../dist/slicer/slicer-launch.js";

test("slicer cleanup probes its stopped POSIX group until the last helper leaves", {skip:process.platform === "win32"}, async t => {
  const calls = [];
  t.mock.method(process, "kill", (pid, signal) => {
    calls.push([pid, signal]);
    if (calls.length === 3) throw Object.assign(new Error("group gone"), {code: "ESRCH"});
    return true;
  });
  await drainStoppedSlicerGroup(63214);
  assert.deepEqual(calls, [[-63214, 0], [-63214, 0], [-63214, 0]]);
});

test("invalid or missing slicer IDs never target a group", async t => {
  const probe = t.mock.method(process, "kill", () => true);
  for (const pid of [undefined, NaN, -22, 0, 1, 2.5]) await drainStoppedSlicerGroup(pid);
  assert.equal(probe.mock.callCount(), 0);
});

test("a lingering group cannot hold cancellation open indefinitely", {skip:process.platform === "win32", timeout:5000}, async t => {
  const probe = t.mock.method(process, "kill", () => true);
  await drainStoppedSlicerGroup(63215);
  assert.ok(probe.mock.callCount() > 1);
  assert.ok(probe.mock.calls.every(c => c.arguments[0] === -63215 && c.arguments[1] === 0));
});
