import assert from "node:assert/strict";
import test from "node:test";
import { analyzeSlicedGcode } from "../../dist/slicer/manufacturing-check.js";

// Independent physical stacks share a Z schedule. T0 deposits 0.1 mm here,
// T1 deposits 0.4 mm, and its last layer is a shortened 0.2 mm cap.
function stagger({ thickFirst = false, omitThin = false, omitThick = false, raised = false } = {}) {
  const lines = [
    "; multi_nozzle_diameter_mode = 1", "; extruder_nozzle_diameter = 0.8,0.2",
    "; filament_nozzle_map = 1,0", "; filament_diameter_map = 0.2;0.8",
    "; layer_height = 0.2", "; nozzle_diameter = 0.4", "; filament_type = PLA;PLA", "G90", "M83",
  ];
  for (let i = 1; i <= 10; i++) {
    const z = i / 10;
    lines.push("; CHANGE_LAYER", "; Z_HEIGHT: " + z, "; LAYER_HEIGHT: 0.1", "G1 Z" + z + " F600");
    for (const t of thickFirst ? [1,0] : [0,1]) {
      if (t === 1 && (![4,8,10].includes(i) || (omitThick && i === 4))) continue;
      if (t === 0 && omitThin && i === 7) continue;
      const x = t ? ((raised && i === 8) ? 135 : 90) : 30;
      const h = !t ? 0.1 : i === 10 ? 0.2 : 0.4;
      lines.push("T" + t, "; FEATURE: Outer wall", "; LINE_WIDTH: " + (t ? 0.82 : 0.22),
        "; LAYER_HEIGHT: " + h, "G0 X" + x + " Y20", "G1 X" + (x+30) + " E1 F1800",
        "G1 Y45 E1", "G1 X" + x + " E1", "G1 Y20 E1");
    }
  }
  return analyzeSlicedGcode(lines.join("\n"));
}

test("interleaved nozzle heights: each material starts on the bed and lands on its own preceding roads", () => {
  for (const thickFirst of [false, true]) {
    const report = stagger({ thickFirst });
    assert.equal(report.verdict, "pass", JSON.stringify(report.findings));
    assert.equal(report.coverage, "complete");
  }
});

test("a thicker neighbouring tool cannot cover a missing thin layer, a late start, or a detached island", () => {
  for (const change of [{omitThin:true}, {omitThick:true}, {raised:true}]) {
    for (const thickFirst of [false, true]) {
      const report = stagger({ ...change, thickFirst });
      assert.equal(report.verdict,"refused",JSON.stringify({change,thickFirst,findings:report.findings}));
      assert.ok(report.findings.some(f => f.code === "floating_extrusion" && f.layer_range[0] === 8 && f.layer_range[1] === (change.raised ? 10 : 8)),JSON.stringify(report.findings));
    }
  }
});

// At the common Z event the other tool just laid 0.1 mm. T1's walls
// advance by 0.2 mm, while its round bridge filament is reported as 0.4 mm.
// A layer from 0.4 mm below must not make a missing support layer pass.
function thickBridge({ omitBase = false, omitMiddle = false, floor = false } = {}) {
  const lines = [
    "; multi_nozzle_diameter_mode = 1", "; extruder_nozzle_diameter = 0.4,0.2",
    "; filament_nozzle_map = 1,0", "; filament_diameter_map = 0.2;0.4",
    "; layer_height = 0.1", "; nozzle_diameter = 0.4", "; filament_type = PLA;PLA", "G90", "M83",
  ];
  const cap = floor ? 4 : 6;
  for (let i = 1; i <= cap; i++) {
    const z = i / 10;
    lines.push("; CHANGE_LAYER", "; Z_HEIGHT: " + z, "; LAYER_HEIGHT: 0.1", "G1 Z" + z + " F600",
      "T0", "; FEATURE: Outer wall", "; LINE_WIDTH: 0.22", "; LAYER_HEIGHT: 0.1",
      "G0 X10 Y20", "G1 X40 E1 F1800");
    if (i % 2 !== 0) continue;
    lines.push("T1", "; FEATURE: Outer wall", "; LAYER_HEIGHT: 0.2", "; LINE_WIDTH: 0.43",
      "G0 X50 Y20", "G1 X80 E1 F1800");
    if (i < cap && (omitBase || (omitMiddle && i === cap - 2))) continue;
    if (i === cap) lines.push("; FEATURE: Bridge", "; LAYER_HEIGHT: 0.4");
    for (let j = 0; j < 8; j++) {
      lines.push("G0 X110 Y" + (40+j*0.4), "G1 X146 E1 F1500");
    }
  }
  return analyzeSlicedGcode(lines.join("\n"));
}

test("round bridge diameter neither erases valid support nor creates false bed contact", () => {
  for (const floor of [true, false]) {
    const supported = thickBridge({floor});
    assert.equal(supported.verdict, "pass", JSON.stringify(supported.findings));
    const floating = thickBridge(floor ? {floor, omitBase:true} : {omitMiddle:true});
    assert.equal(floating.verdict, "refused", JSON.stringify(floating.findings));
    assert.ok(floating.findings.some(f => f.code === "floating_extrusion" && f.layer_range[0] === (floor ? 4 : 6)));
  }
});
