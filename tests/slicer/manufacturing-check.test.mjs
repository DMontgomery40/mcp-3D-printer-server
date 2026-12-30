import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import {
  analyzeSlicedArtifact,
  analyzeSlicedGcode,
  mergeManufacturingIntoSlicerReport,
} from "../../dist/slicer/manufacturing-check.js";
import { writeCadProject3mf } from "../../dist/counterpart/make-3mf.js";
import { listModelPlates } from "../../dist/counterpart/model-plates.js";
import { inspectPrintFile } from "../../dist/safety/print-file.js";

function boxStl(min, max) {
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  const v = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const t = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
  ];
  const buffer = Buffer.alloc(84 + t.length * 50);
  buffer.writeUInt32LE(t.length, 80);
  t.forEach((tri, idx) => {
    let off = 84 + idx * 50 + 12;
    for (const vi of tri) for (const val of v[vi]) { buffer.writeFloatLE(val, off); off += 4; }
  });
  return buffer;
}

/** Build a synthetic G-code with two side walls at X=100 and X=131 from Y=100..150, bridged at Layer 3. */
function makeOpenMouthDovetailGcode({
  material = "PETG",
  withSupportUnderRoof = false,
  enableSupportConfig = false,
  fastOverlayLayer = true,
  infillPattern = "grid",
  bridgeSpeed = 50,
  filamentBridgeSpeed = 25,
  overrideProcessOverhang = 0,
} = {}) {
  const lines = [
    `; filament_type = ${material}`,
    `; nozzle_diameter = 0.4`,
    `; layer_height = 0.2`,
    `; nozzle_temperature = 235`,
    `; curr_bed_type = Textured PEI Plate`,
    `; textured_plate_temp = 75`,
    `; enable_support = ${enableSupportConfig ? 1 : 0}`,
    `; sparse_infill_pattern = ${infillPattern}`,
    `; bridge_speed = ${bridgeSpeed}`,
    `; filament_bridge_speed = ${filamentBridgeSpeed}`,
    `; override_process_overhang_speed = ${overrideProcessOverhang}`,
    `; thick_bridges = 0`,
    `G90`,
    `M83`,
    // Start G-code purge at Z=5 (must NOT break first-layer ceiling or leak retractDebt!)
    `G1 Z5 F1200`,
    `G1 X10 Y10 E-18 F1800`,
    `G92 E0`,
  ];

  // Layers 1..2 (Z=0.2, 0.4): left pillar X=95..100, right pillar X=131..136, back wall Y=150..155 (open front at Y=100!)
  for (let l = 1; l <= 2; l++) {
    const z = (l * 0.2).toFixed(1);
    lines.push(`; CHANGE_LAYER`, `; Z_HEIGHT: ${z}`, `; OBJECT_ID: 15`, `G1 Z${z}`);
    lines.push(`; FEATURE: Outer wall`, `G1 F9000`);
    lines.push(`G0 X95 Y100`, `G1 X100 Y100 E0.2`, `G1 X100 Y150 E1.6`, `G1 X95 Y150 E0.2`, `G1 X95 Y100 E1.6`);
    lines.push(`G0 X131 Y100`, `G1 X136 Y100 E0.2`, `G1 X136 Y150 E1.6`, `G1 X131 Y150 E0.2`, `G1 X131 Y100 E1.6`);
    lines.push(`G0 X100 Y150`, `G1 X131 Y150 E1.0`, `G1 X131 Y155 E0.2`, `G1 X100 Y155 E1.0`);
    lines.push(`; FEATURE: Sparse infill`, `G1 F8843`);
    for (let k = 0; k < 12; k++) {
      lines.push(`G0 X20 Y${20 + k * 4}`, `G1 X70 Y${20 + k * 4} E1.6`);
    }
    if (withSupportUnderRoof && l === 2) {
      lines.push(`; FEATURE: Support interface`, `G1 F4800`);
      for (let y = 100; y <= 150; y += 0.8) {
        lines.push(`G0 X100 Y${y.toFixed(1)}`, `G1 X131 Y${y.toFixed(1)} E0.9`);
      }
    }
  }

  // Layer 3 (Z=0.6): open-mouth overhang perimeter + 60 horizontal 31mm bridge passes across Y=100..150!
  lines.push(`; CHANGE_LAYER`, `; Z_HEIGHT: 0.6`, `G1 Z0.6`);
  lines.push(`; FEATURE: Inner wall`, `G1 F4800`, `G0 X96 Y100`, `G1 X100 Y100 E0.13`);
  lines.push(`; FEATURE: Overhang wall`, `G1 F3000`, `G1 X131 Y100 E0.99`);
  lines.push(`; FEATURE: Inner wall`, `G1 F4800`, `G1 X135 Y100 E0.13`);
  lines.push(`; FEATURE: Bridge`, `G1 F${bridgeSpeed * 60}`);
  for (let i = 0; i < 60; i++) {
    const y = (100.5 + i * 0.8).toFixed(2);
    const xStart = i % 2 === 0 ? 99.5 : 131.5;
    const xEnd = i % 2 === 0 ? 131.5 : 99.5;
    if (i === 0) lines.push(`G0 X${xStart} Y${y}`);
    else lines.push(`G1 X${xStart} Y${y} E0.025`);
    lines.push(`G1 X${xEnd} Y${y} E0.95`);
  }

  if (fastOverlayLayer) {
    lines.push(`; CHANGE_LAYER`, `; Z_HEIGHT: 0.8`, `G1 Z0.8`, `; FEATURE: Internal solid infill`, `G1 F9520`);
    for (let i = 0; i < 10; i++) {
      const y = 105 + i * 4;
      lines.push(`G0 X100 Y${y}`, `G1 X131 Y${y + 5} E1.02`);
    }
  }
  lines.push(`; EXECUTABLE_BLOCK_END`);
  return lines.join("\n");
}

test("grid and bridge advice follows the tool depositing that feature, including a tool after an empty slot", () => {
  const template = makeOpenMouthDovetailGcode({material:"PETG;PLA", filamentBridgeSpeed:"20;60"});
  const advice = (gcode) => analyzeSlicedGcode(gcode).findings
    .filter(f => ["petg_crossing_infill", "dormant_bridge_speed_override"].includes(f.code))
    .map(f => f.code).sort();
  const expected = ["dormant_bridge_speed_override", "petg_crossing_infill"];
  assert.deepEqual(advice(template), expected);
  // A PETG shell surrounding PLA grid is not PETG grid.
  const core = template.replaceAll("; FEATURE: Sparse infill", "T1\n; FEATURE: Sparse infill")
    .replaceAll("; CHANGE_LAYER", "T0\n; CHANGE_LAYER");
  assert.deepEqual(advice(core), ["dormant_bridge_speed_override"]);
  const mixed = analyzeSlicedGcode(core).resolved_process;
  assert.equal(mixed.material, undefined);
  assert.deepEqual(mixed.depositing_tools.map(t => [t.tool, t.material]), [[0,"PETG"],[1,"PLA"]]);
  const single = template.replace("M83", "M83\nT1")
    .replace("nozzle_temperature = 235", "nozzle_temperature = 235;219")
    .replace("textured_plate_temp = 75", "textured_plate_temp = 75;55");
  assert.deepEqual(advice(single), []);
  const p = analyzeSlicedGcode(single).resolved_process;
  assert.equal(p.material, "PLA");
  assert.equal(p.nozzle_temp_c, 219);
  assert.equal(p.bed_temp_c, 55);
  assert.deepEqual(advice(single.replace("PETG;PLA","PLA;PETG").replace("20;60","60;20")),expected);
  assert.deepEqual(advice(single.replace("PETG;PLA","PLA;;PETG").replace("20;60","60;;20").replace("T1\n","T2\n")),expected);
  assert.deepEqual(advice(single.replace("PETG;PLA","PLA;;PETG").replace("20;60","60;;20")),[]);
  assert.deepEqual(advice(template.replace("M83","M83\nT0").replace("PETG;PLA","PLA;PETG").replace("20;60","60;20")),[]);
});

test("catches Forester-class open-mouth PETG bridge, fast Layer N+1 solid overlay, dormant bridge speed, and PETG grid", () => {
  const gcode = makeOpenMouthDovetailGcode();
  const report = analyzeSlicedGcode(gcode, {
    plateIndex: 0,
    filamentProvenance: [{
      filamentIndex: 0,
      name: "Inland PETG Translucent Clear",
      material: "PETG",
      basePreset: "Generic PETG @BBL H3C",
      baseNozzleTemp: 255,
      customNozzleTemp: 235,
      baseMaxVolumetricSpeed: 12,
      customMaxVolumetricSpeed: 12,
    }],
  });

  assert.equal(report.verdict, "review_required");
  assert.equal(report.coverage, "complete");
  const bridge = report.findings.find(f => f.code === "unsupported_external_bridge");
  assert.ok(bridge, "must detect the broad open-mouth unsupported external bridge");
  assert.ok((bridge.max_unsupported_span_mm ?? 0) >= 28, `expected >=28mm span, got ${bridge.max_unsupported_span_mm}`);
  // The opening is 30 mm wide.
  assert.match(bridge.detail, /bridges up to (?:29|30)(?:\.\d+)? mm across open air/i);

  const overlay = report.findings.find(f => f.code === "fast_solid_over_fragile_bridge");
  assert.ok(overlay, "must flag fast solid infill printed immediately atop the fragile bridge");

  assert.ok(report.findings.some(f => f.code === "dormant_bridge_speed_override"));
  assert.ok(report.findings.some(f => f.code === "unverified_custom_filament_envelope"));
  assert.ok(report.findings.some(f => f.code === "petg_crossing_infill"));

  const merged = mergeManufacturingIntoSlicerReport({ failed: false }, report);
  assert.equal(merged.failed, false, "review_required warns without hard-failing the slicer report");
  assert.match(merged.message ?? "", /bridges up to/i);
});

test("Astra #1: legitimate 80 mm continuous spiral vase and same-layer concentric bridges do NOT trigger false refusal", () => {
  // 80 mm diameter continuous spiral vase rising 0.2 mm per revolution (72 segments/rev, 10 revs)
  const lines = [
    `; filament_type = PLA`,
    `; nozzle_diameter = 0.4`,
    `; layer_height = 0.2`,
    `G90`, `M83`,
    `; CHANGE_LAYER`, `; Z_HEIGHT: 0.2`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3600`,
  ];
  const r = 40;
  const segsPerRev = 72;
  const totalSegs = segsPerRev * 10;
  lines.push(`G0 X${(100 + r).toFixed(3)} Y100.000`);
  for (let i = 1; i <= totalSegs; i++) {
    const a = (i / segsPerRev) * Math.PI * 2;
    const z = (0.2 + (i / segsPerRev) * 0.2).toFixed(4);
    const x = (100 + r * Math.cos(a)).toFixed(3);
    const y = (100 + r * Math.sin(a)).toFixed(3);
    lines.push(`G1 X${x} Y${y} Z${z} E0.115`);
  }
  const vaseReport = analyzeSlicedGcode(lines.join("\n"));
  assert.notEqual(vaseReport.verdict, "refused", `spiral vase must never be refused: ${JSON.stringify(vaseReport.findings)}`);
  assert.equal(vaseReport.verdict, "pass");

  // Same-layer concentric overhang loops anchored through an outer supported wall must NOT trigger floating_extrusion
  const conc = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X40 Y10 E1.0`, `G1 X40 Y40 E1.0`, `G1 X10 Y40 E1.0`, `G1 X10 Y10 E1.0`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X40 Y10 E1.0`, `G1 X40 Y40 E1.0`, `G1 X10 Y40 E1.0`, `G1 X10 Y10 E1.0`,
    // Adjacent concentric inner loop 0.5 mm inside supported outer wall, plus a second loop 0.5 mm inside that:
    `G0 X10.5 Y10.5`, `G1 X39.5 Y10.5 E0.95`, `G1 X39.5 Y39.5 E0.95`, `G1 X10.5 Y39.5 E0.95`, `G1 X10.5 Y10.5 E0.95`,
    `G0 X11.0 Y11.0`, `G1 X39.0 Y11.0 E0.92`, `G1 X39.0 Y39.0 E0.92`, `G1 X11.0 Y39.0 E0.92`, `G1 X11.0 Y11.0 E0.92`,
  ].join("\n");
  const concReport = analyzeSlicedGcode(conc);
  assert.notEqual(concReport.verdict, "refused", "concentric loops connected on the same layer must not trigger floating refusal");
});

test("Astra #2: incomplete scans (line cap, unsupported G5 motion) NEVER masquerade as verdict: pass", () => {
  const base = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X30 Y10 E0.6`,
    // Unsupported Bezier motion dialect G5:
    `G5 I1 J1 P2 Q2 X40 Y10 E0.4`,
  ].join("\n");
  const g5Report = analyzeSlicedGcode(base);
  assert.equal(g5Report.coverage, "partial");
  assert.notEqual(g5Report.verdict, "pass", "partial coverage must never masquerade as pass");
  assert.ok(g5Report.findings.some(f => f.code === "verification_incomplete"));

  // Trailing blank/comment lines past MAX_GCODE_LINES (2,500,000) -> partial + advisory, never pass!
  const overCap = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `G0 X10 Y10`, `G1 X30 Y10 E0.6`,
  ].join("\n") + "\n".repeat(2_500_010);
  const capReport = analyzeSlicedGcode(overCap);
  assert.equal(capReport.coverage, "partial");
  assert.equal(capReport.verdict, "advisory");
  assert.ok(capReport.findings.some(f => f.code === "verification_incomplete"));
});

test("Astra #3: dense 3-layer 130x130 mm diagonal solid skin stays fast and bounded in memory (DDA supercover)", () => {
  const lines = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
  ];
  for (let l = 1; l <= 3; l++) {
    lines.push(`; CHANGE_LAYER`, `G1 Z${(l * 0.2).toFixed(1)}`, `; FEATURE: Bottom surface`, `G1 F6000`);
    // 45-degree diagonal hatching across 130x130 mm square (0.4 mm spacing -> ~460 long diagonals/layer!)
    const step = 0.565;
    for (let d = 0; d <= 260; d += step) {
      const x0 = Math.max(0, d - 130);
      const y0 = d - x0;
      const y1 = Math.max(0, d - 130);
      const x1 = d - y1;
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (len < 1.0) continue;
      lines.push(`G0 X${(20 + x0).toFixed(2)} Y${(20 + y0).toFixed(2)}`);
      lines.push(`G1 X${(20 + x1).toFixed(2)} Y${(20 + y1).toFixed(2)} E${(len * 0.033).toFixed(4)}`);
    }
  }
  const gcode = lines.join("\n");
  const rssBefore = process.memoryUsage().rss;
  const t0 = performance.now();
  const report = analyzeSlicedGcode(gcode);
  const elapsedMs = performance.now() - t0;
  const rssDeltaMb = (process.memoryUsage().rss - rssBefore) / (1024 * 1024);

  assert.equal(report.coverage, "complete");
  assert.equal(report.verdict, "pass");
  assert.ok(elapsedMs < 3000, `dense diagonal skin took too long: ${elapsedMs.toFixed(1)} ms`);
  assert.ok(rssDeltaMb < 65, `dense diagonal skin RSS growth too high: ${rssDeltaMb.toFixed(1)} MB`);
});

test("Astra #5: multi-plate slice_info.config selects ONLY the requested plate, and allPlates checks every sliced plate", async t => {
  const twoPlateXml = `<?xml version="1.0" encoding="UTF-8"?><config>
    <plate>
      <metadata key="index" value="1"/>
      <metadata key="label_object_enabled" value="true"/>
      <metadata key="support_used" value="true"/>
      <object identify_id="1" name="PartA" skipped="false"/>
      <object identify_id="2" name="PartB" skipped="false"/>
    </plate>
    <plate>
      <metadata key="index" value="2"/>
      <metadata key="label_object_enabled" value="false"/>
      <metadata key="support_used" value="false"/>
      <object identify_id="3" name="SinglePart" skipped="false"/>
    </plate>
  </config>`;

  const simpleGcode = "G90\nM83\n; CHANGE_LAYER\nG1 Z0.2\nG0 X10 Y10\nG1 X30 Y10 E0.6\n";
  const p1 = analyzeSlicedGcode(simpleGcode, { plateIndex: 0, sliceInfoXml: twoPlateXml });
  assert.deepEqual(p1.objects, { count: 2, label_object_enabled: true, skip_object_ready: true });
  assert.equal(p1.resolved_process.support_used, true);

  const p2 = analyzeSlicedGcode(simpleGcode, { plateIndex: 1, sliceInfoXml: twoPlateXml });
  assert.deepEqual(p2.objects, { count: 1, label_object_enabled: false, skip_object_ready: false });
  assert.equal(p2.resolved_process.support_used, false);

  // Verify allPlates:true catches a floating island hidden on Plate 2 while Plate 1 is clean!
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mfg-multiplate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const threeMf = path.join(dir, "two_plates.3mf");
  const floatingPlate2 = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X30 Y10 E0.6`, `G1 X30 Y30 E0.6`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X120 Y120`, `G1 X140 Y120 E0.6`, `G1 X140 Y140 E0.6`,
  ].join("\n");
  const zip = new JSZip();
  zip.file("Metadata/plate_1.gcode", simpleGcode);
  zip.file("Metadata/plate_2.gcode", floatingPlate2);
  zip.file("Metadata/slice_info.config", twoPlateXml);
  fs.writeFileSync(threeMf, await zip.generateAsync({ type: "nodebuffer" }));

  const allRep = await analyzeSlicedArtifact(threeMf, { plateIndex: 0, allPlates: true });
  assert.deepEqual(allRep.plates_checked, [1, 2]);
  assert.equal(allRep.verdict, "refused");
  assert.ok(allRep.findings.some(f => f.code === "floating_extrusion" && /Plate 2:/i.test(f.detail)));
});

test("Astra #6: explicit Internal bridge infill over 20 mm sparse infill and spatially separate small bridges do NOT false-positive", () => {
  // Explicit ;TYPE:Internal bridge infill spanning 20 mm gaps inside a model
  const internalLines = [
    `; filament_type = PETG`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `; sparse_infill_pattern = gyroid`,
    `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `;TYPE:Sparse infill`, `G1 F6000`,
    `G0 X20 Y20`, `G1 X20 Y80 E2.0`,
    `G0 X40 Y20`, `G1 X40 Y80 E2.0`,
    `G0 X60 Y20`, `G1 X60 Y80 E2.0`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `;TYPE:Internal bridge infill`, `G1 F3000`,
  ];
  for (let y = 25; y <= 75; y += 5) {
    internalLines.push(`G0 X20 Y${y}`, `G1 X60 Y${y} E1.3`);
  }
  const internalRep = analyzeSlicedGcode(internalLines.join("\n"));
  assert.equal(internalRep.verdict, "pass", `internal bridge must not trigger external roof warning: ${JSON.stringify(internalRep.findings)}`);

  // Two spatially separated small 16 mm bridges (each only 32 mm total, 60 mm apart) must NOT combine to exceed 60 mm!
  const sepLines = [
    `; filament_type = PETG`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `; sparse_infill_pattern = gyroid`,
    `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X10 Y30 E0.6`, `G0 X26 Y10`, `G1 X26 Y30 E0.6`,
    `G0 X110 Y10`, `G1 X110 Y30 E0.6`, `G0 X126 Y10`, `G1 X126 Y30 E0.6`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `; FEATURE: Bridge`, `G1 F3000`,
    `G0 X10 Y15`, `G1 X26 Y15 E0.5`, `G0 X10 Y16`, `G1 X26 Y16 E0.5`,
    `G0 X110 Y15`, `G1 X126 Y15 E0.5`, `G0 X110 Y16`, `G1 X126 Y16 E0.5`,
  ];
  const sepRep = analyzeSlicedGcode(sepLines.join("\n"));
  assert.equal(sepRep.verdict, "pass", `distant small bridges must not aggregate: ${JSON.stringify(sepRep.findings)}`);
});

test("Astra #7: numbered N-lines, spaced ; LAYER:, G2/G3 R-arcs, G0 E, low Z=0.24 layer-2, vertical gaps, per-tool retractDebt, and 2-layer recess", () => {
  // 1. N-numbered commands + spaced `; LAYER: ` + G0 with E + disconnected Layer 2 at Z=0.24
  const nLines = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.12`, `G90`, `M83`,
    `; LAYER: 1`, `N10 G1 Z0.12 F1200`, `N20 G0 X10 Y10`, `N30 G1 X30 Y10 E0.4`,
    `; LAYER: 2`, `N40 G1 Z0.24 F1200`, `N50 G0 X120 Y120`, `N60 G0 X140 Y120 E0.4`,
  ].join("\n");
  assert.equal(analyzeSlicedGcode(nLines).verdict, "refused", "must parse N-numbered G0 E and Z=0.24 Layer 2 floating extrusion");

  // 2. Radius-form G2 ... R... E... floating arc
  const rArc = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `G0 X10 Y10`, `G1 X30 Y10 E0.6`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `G0 X100 Y100`, `G2 X120 Y100 R10 E0.9`,
  ].join("\n");
  assert.equal(analyzeSlicedGcode(rArc).verdict, "refused", "must parse radius-form G2/G3 R arcs");

  // 3. Disconnected layer after a large vertical gap (below.length === 0)
  const vGap = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `G0 X10 Y10`, `G1 X30 Y10 E0.6`,
    `; CHANGE_LAYER`, `G1 Z5.0`, `G0 X10 Y10`, `G1 X30 Y10 E0.6`,
  ].join("\n");
  assert.equal(analyzeSlicedGcode(vGap).verdict, "refused", "must refuse floating layer after large vertical gap");

  // 4. Per-tool retractDebt: T0 retracting 5 mm must NOT consume T1's 40 mm unsupported bridge!
  const multiTool = [
    `; filament_type = PETG;PETG`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `; sparse_infill_pattern = gyroid`,
    `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `T0`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X10 Y50 E1.2`, `G0 X50 Y10`, `G1 X50 Y50 E1.2`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `T0`, `G1 E-5.0 F1800`, `G92 E0`, `M83`,
    `T1`, `; FEATURE: Bridge`, `G1 F3000`,
    `G0 X10 Y15`, `G1 X50 Y15 E1.3`,
    `G0 X10 Y16`, `G1 X50 Y16 E1.3`,
  ].join("\n");
  const mtRep = analyzeSlicedGcode(multiTool);
  assert.equal(mtRep.verdict, "review_required", "T0 retract must not hide T1 40 mm bridge");
  assert.ok(mtRep.findings.some(f => f.code === "unsupported_external_bridge"));

  // 5. Shallow 2-layer recess: model extrusion at Z=0.2 (0.4 mm below Z=0.6) must NOT support Z=0.6 bridge!
  const recess = [
    `; filament_type = PETG`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `; sparse_infill_pattern = gyroid`,
    `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Solid infill`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X50 Y10 E1.3`, `G0 X10 Y12`, `G1 X50 Y12 E1.3`, `G0 X10 Y14`, `G1 X50 Y14 E1.3`,
    // Layer 2 (Z=0.4): only walls at X=10 and X=50 (cavity in between!)
    `; CHANGE_LAYER`, `G1 Z0.4`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X10 Y20 E0.4`, `G0 X50 Y10`, `G1 X50 Y20 E0.4`,
    // Layer 3 (Z=0.6): 40 mm bridge over the 1-layer cavity (Z=0.2 model floor is 0.4 mm below!)
    `; CHANGE_LAYER`, `G1 Z0.6`, `; FEATURE: Bridge`, `G1 F3000`,
    `G0 X10 Y12`, `G1 X50 Y12 E1.3`, `G0 X10 Y14`, `G1 X50 Y14 E1.3`,
  ].join("\n");
  const recessRep = analyzeSlicedGcode(recess);
  assert.equal(recessRep.verdict, "review_required", "model floor 2 layers below must not hide an unsupported roof");
});

test("Astra #8: per-tool custom filament provenance ignores unused slots and rolling window catches curved short-segment MVS", () => {
  // T0 prints fast (curved 0.5 mm short segments at ~12 mm3/s), T1 is UNUSED!
  const lines = [
    `; filament_type = PLA;PETG`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `; sparse_infill_pattern = gyroid`,
    `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `T0`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X50 Y10 E1.3`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `T0`, `; FEATURE: Outer wall`, `G1 F9000`,
    `G0 X10 Y10`,
  ];
  // 40 short 0.5 mm segments = 20 mm curve at 150 mm/s (E = 0.017 per 0.5 mm -> ~12.2 mm3/s!)
  for (let i = 1; i <= 40; i++) {
    lines.push(`G1 X${(10 + i * 0.5).toFixed(2)} Y10 E0.017`);
  }
  const gcode = lines.join("\n");

  // Unused custom filament at filamentIndex=1 must NOT trigger!
  const unusedRep = analyzeSlicedGcode(gcode, {
    filamentProvenance: [
      null,
      {
        filamentIndex: 1,
        name: "Unused Cool PETG",
        material: "PETG",
        basePreset: "Generic PETG @BBL H3C",
        baseNozzleTemp: 255,
        customNozzleTemp: 230,
        baseMaxVolumetricSpeed: 12,
        customMaxVolumetricSpeed: 12,
      },
    ],
  });
  assert.equal(unusedRep.verdict, "pass", "unused custom filament slot must not fire when T0 ran fast");
  assert.ok((unusedRep.resolved_process.sustained_max_mvs_mm3s ?? 0) >= 11.0, "rolling window must measure sustained MVS across 0.5 mm short curved segments");

  // Active custom filament at filamentIndex=0 MUST fire on the same short-segment curve!
  const usedRep = analyzeSlicedGcode(gcode, {
    filamentProvenance: [
      {
        filamentIndex: 0,
        name: "Active Cool PETG",
        material: "PETG",
        basePreset: "Generic PETG @BBL H3C",
        baseNozzleTemp: 255,
        customNozzleTemp: 230,
        baseMaxVolumetricSpeed: 12,
        customMaxVolumetricSpeed: 12,
      },
    ],
  });
  assert.equal(usedRep.verdict, "review_required");
  assert.ok(usedRep.findings.some(f => f.code === "unverified_custom_filament_envelope"));
});

test("internal bridge over sparse infill (73.6 mm Forester Layer 36 trap) does NOT false-positive", () => {
  const lines = [
    `; filament_type = PETG`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`,
    `; enable_support = 0`, `; sparse_infill_pattern = gyroid`, `G90`, `M83`,
    `; CHANGE_LAYER`, `; Z_HEIGHT: 0.2`, `G1 Z0.2`, `; FEATURE: Sparse infill`, `G1 F6000`,
  ];
  for (let x = 50; x <= 130; x += 5) lines.push(`G0 X${x} Y50`, `G1 X${x} Y130 E2.5`);
  lines.push(`; CHANGE_LAYER`, `; Z_HEIGHT: 0.4`, `G1 Z0.4`, `; FEATURE: Sparse infill`, `G1 F6000`);
  for (let x = 50; x <= 130; x += 5) lines.push(`G0 X${x} Y50`, `G1 X${x} Y130 E2.5`);
  lines.push(`; CHANGE_LAYER`, `; Z_HEIGHT: 0.6`, `G1 Z0.6`, `; FEATURE: Bridge`, `G1 F3000`);
  for (let y = 52; y <= 120; y += 0.5) lines.push(`G0 X52 Y${y.toFixed(1)}`, `G1 X125.6 Y${y.toFixed(1)} E3.7`);
  const report = analyzeSlicedGcode(lines.join("\n"));
  assert.equal(report.verdict, "pass", `unexpected findings: ${JSON.stringify(report.findings)}`);
  assert.equal(report.findings.length, 0);
});

test("progressive 49-deg ball overhang, 1.2 mm pin hole, G3 spiral lifts, and sub-0.05 mm flow quantization do NOT false-positive", () => {
  const lines = [
    `; filament_type = PETG`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`,
    `; sparse_infill_pattern = gyroid`, `G90`, `M83`,
  ];
  for (let l = 1; l <= 6; l++) {
    const z = (l * 0.2).toFixed(1);
    const r = 8.5 + (l - 1) * 0.23;
    lines.push(`; CHANGE_LAYER`, `; Z_HEIGHT: ${z}`, `G1 Z${z}`, `; FEATURE: Outer wall`, `G1 F3000`);
    const segs = 32;
    for (let s = 0; s <= segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const px = (100 + r * Math.cos(a)).toFixed(3);
      const py = (100 + r * Math.sin(a)).toFixed(3);
      if (s === 0) lines.push(`G0 X${px} Y${py}`);
      else lines.push(`G1 X${px} Y${py} E0.055`);
    }
    lines.push(`G1 E-0.4 F1800`, `G3 Z${(l * 0.2 + 0.4).toFixed(1)} I-1.1 J0.2 P1 F84000`, `G1 Z${z}`, `G1 E0.4 F1800`);
  }
  lines.push(`G1 F8843.478`, `G0 X100.000 Y100.000`, `G1 X100.007 Y99.992 E0.00038`);
  lines.push(`G1 X120.000 Y99.992 E0.644`);
  const report = analyzeSlicedGcode(lines.join("\n"));
  assert.equal(report.verdict, "pass", `unexpected findings: ${JSON.stringify(report.findings)}`);
  assert.ok((report.resolved_process.sustained_max_mvs_mm3s ?? 0) <= 11.6, `expected <=11.6 mm3/s, got ${report.resolved_process.sustained_max_mvs_mm3s}`);
});

test("disconnected mid-air floating extrusion triggers hard refused verdict", () => {
  const lines = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `; Z_HEIGHT: 0.2`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X30 Y10 E0.6`, `G1 X30 Y30 E0.6`, `G1 X10 Y30 E0.6`, `G1 X10 Y10 E0.6`,
    `; CHANGE_LAYER`, `; Z_HEIGHT: 0.4`, `G1 Z0.4`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X30 Y10 E0.6`, `G1 X30 Y30 E0.6`, `G1 X10 Y30 E0.6`, `G1 X10 Y10 E0.6`,
    `G0 X120 Y120`, `G1 X140 Y120 E0.6`, `G1 X140 Y140 E0.6`, `G1 X120 Y140 E0.6`, `G1 X120 Y120 E0.6`,
  ];
  const report = analyzeSlicedGcode(lines.join("\n"));
  assert.equal(report.verdict, "refused");
  assert.ok(report.findings.some(f => f.code === "floating_extrusion"));
  const merged = mergeManufacturingIntoSlicerReport({ failed: false }, report);
  assert.equal(merged.failed, true);
});

test("support interface under roof clears the finding, while enable_support=1 WITHOUT coverage underneath still flags it", () => {
  const supported = analyzeSlicedGcode(makeOpenMouthDovetailGcode({ withSupportUnderRoof: true, enableSupportConfig: true, infillPattern: "gyroid" }));
  assert.ok(!supported.findings.some(f => f.code === "unsupported_external_bridge"), "actual support interface paths clear the bridge finding");
  assert.equal(supported.resolved_process.support_used, true);

  const missingCoverage = analyzeSlicedGcode(makeOpenMouthDovetailGcode({ withSupportUnderRoof: false, enableSupportConfig: true, infillPattern: "gyroid" }));
  const finding = missingCoverage.findings.find(f => f.code === "unsupported_external_bridge");
  assert.ok(finding, "enable_support=1 without actual support paths under the cavity must still flag");
  assert.match(finding.detail, /no support paths reached underneath/i);
});

test("calibrated Bambu PETG HF (220C/16) and Bambu Translucent (245C/6) never trigger false custom-filament warnings", () => {
  const gcode = [
    `; filament_type = PETG`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`,
    `; sparse_infill_pattern = gyroid`, `G90`, `M83`,
    `; CHANGE_LAYER`, `; Z_HEIGHT: 0.2`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F9000`,
    `G0 X10 Y10`, `G1 X80 Y10 E2.5`,
    `; CHANGE_LAYER`, `; Z_HEIGHT: 0.4`, `G1 Z0.4`, `; FEATURE: Outer wall`, `G1 F11000`,
    `G0 X10 Y10`, `G1 X80 Y10 E2.5`,
  ].join("\n");

  const hfReport = analyzeSlicedGcode(gcode, {
    filamentProvenance: [{
      filamentIndex: 0,
      name: "My Generic PETG HF",
      material: "PETG",
      basePreset: "Generic PETG HF @BBL H3C 0.4 nozzle",
      baseNozzleTemp: 220,
      customNozzleTemp: 220,
      baseMaxVolumetricSpeed: 16,
      customMaxVolumetricSpeed: 16,
    }],
  });
  assert.equal(hfReport.verdict, "pass");
  assert.ok(!hfReport.findings.some(f => f.code === "unverified_custom_filament_envelope"));
});

test("Astra #8: compileCustomFilamentProfile preserves filamentIndex, H3C Standard vs High Flow variants, and Prusa INI base temps", async t => {
  const { compileCustomFilamentProfile } = await import("../../dist/slicer/filament-presets.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mfg-fil-var-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const profilesRoot = "/Users/davidmontgomery/Applications/BambuStudio-H3C.app/Contents/Resources/profiles";
  if (fs.existsSync(path.join(profilesRoot, "BBL", "filament", "Bambu PETG HF @BBL H3C.json"))) {
    const std = await compileCustomFilamentProfile(
      { name: "Test PETG HF Std", material: "PETG", basePreset: "Bambu PETG HF", settings: { nozzleTemp: 230 } },
      { profilesRoot, slicerType: "bambustudio", model: "h3c", nozzleDiameter: "0.4", nozzle: { diameter: 0.4, flow: "standard" }, filamentIndex: 2, tempDir: dir },
    );
    assert.equal(std.provenance.filamentIndex, 2);
    if (std.baseLeafName.includes("H3C")) {
      assert.equal(std.provenance.baseNozzleTemp, 245);
      assert.equal(std.provenance.baseMaxVolumetricSpeed, 25);
      const hf = await compileCustomFilamentProfile(
        { name: "Test PETG HF High", material: "PETG", basePreset: "Bambu PETG HF", settings: { nozzleTemp: 230 } },
        { profilesRoot, slicerType: "bambustudio", model: "h3c", nozzleDiameter: "0.4", nozzle: { diameter: 0.4, flow: "high_flow" }, filamentIndex: 3, tempDir: dir },
      );
      assert.equal(hf.provenance.filamentIndex, 3);
      assert.equal(hf.provenance.baseNozzleTemp, 255);
      assert.equal(hf.provenance.baseMaxVolumetricSpeed, 40);
    } else {
      assert.ok((std.provenance.baseNozzleTemp ?? 0) >= 230);
    }
  }

  // Self-contained BBL + PrusaSlicer base-preset test (zero dependency on any local Studio installation!)
  const fakeRoot = path.join(dir, "fake-profiles");
  const fakeBbl = path.join(fakeRoot, "BBL", "filament");
  fs.mkdirSync(fakeBbl, { recursive: true });
  fs.writeFileSync(path.join(fakeBbl, "Generic PETG @BBL X1C.json"), JSON.stringify({
    type: "filament", from: "system", instantiation: "true", name: "Generic PETG @BBL X1C",
    filament_type: ["PETG"], nozzle_temperature: ["255"], filament_max_volumetric_speed: ["12"],
    compatible_printers: ["Bambu Lab X1 Carbon 0.4 nozzle"],
  }));
  const prusaUserDir = path.join(dir, "prusa-user");
  fs.mkdirSync(prusaUserDir, { recursive: true });
  fs.writeFileSync(path.join(prusaUserDir, "Generic PETG.ini"), "temperature = 250\nfilament_max_volumetric_speed = 12\n");
  const prusa = await compileCustomFilamentProfile(
    { name: "Cool Prusa PETG", material: "PETG", basePreset: "Generic PETG", settings: { nozzleTemp: 230 } },
    { profilesRoot: fakeRoot, slicerType: "prusaslicer", filamentIndex: 1, tempDir: dir, userFilamentDirs: [prusaUserDir] },
  );
  assert.equal(prusa.provenance.filamentIndex, 1);
  assert.equal(prusa.provenance.customNozzleTemp, 230);
  if (prusa.filePath.endsWith(".ini")) {
    assert.equal(prusa.provenance.baseNozzleTemp, 250);
    assert.equal(prusa.provenance.baseMaxVolumetricSpeed, 12);
  } else {
    assert.equal(prusa.provenance.baseNozzleTemp, 255);
  }
});

test("Astra Round-2/3: in-body scarf ramps never wipe findings or evict supporting layers, high-res 360-720 seg quantized spiral vases pass, hollow-center islands are refused, truncated index never refuses, variable/fine layers & 2.85/1.75 mm mixed diameters work", () => {
  // #1 (in-body!): Late short scarf-like rising moves BEFORE ; EXECUTABLE_BLOCK_END MUST NOT erase Layer 3's bridge!
  const baseDovetail = makeOpenMouthDovetailGcode();
  const scarfSnippet = Array.from({ length: 12 }, (_, i) =>
    `G1 X${(50 + i * 0.8).toFixed(2)} Y50 Z${(0.8 + (i + 1) * 0.015).toFixed(3)} E0.025`
  ).join("\n") + "\nG1 X60 Y50 Z0.980 E0.05";
  const withScarf = baseDovetail.replace("; EXECUTABLE_BLOCK_END", `${scarfSnippet}\n; EXECUTABLE_BLOCK_END`);
  const scarfRep = analyzeSlicedGcode(withScarf);
  assert.equal(scarfRep.verdict, "review_required", "in-body late rising moves must never suppress earlier bridge findings");
  assert.ok(scarfRep.findings.some(f => f.code === "unsupported_external_bridge"));

  // Round-3 #1: High-resolution 80 mm spiral vases (360, 400, 720 segs/rev, Z rounded to 3 decimals) MUST pass!
  for (const segsPerRev of [360, 400, 720]) {
    const vLines = [
      `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
      `; CHANGE_LAYER`, `G1 Z0.200`, `; FEATURE: Outer wall`, `G1 F3600`,
      `G0 X140.000 Y100.000`,
    ];
    const total = segsPerRev * 5;
    for (let i = 1; i <= total; i++) {
      const a = (i / segsPerRev) * Math.PI * 2;
      const z = (0.2 + (i / segsPerRev) * 0.2).toFixed(3);
      const x = (100 + 40 * Math.cos(a)).toFixed(3);
      const y = (100 + 40 * Math.sin(a)).toFixed(3);
      vLines.push(`G1 X${x} Y${y} Z${z} E${(0.2513 * 40 / segsPerRev * 0.35).toFixed(4)}`);
    }
    const vr = analyzeSlicedGcode(vLines.join("\n"));
    assert.equal(vr.verdict, "pass", `high-res ${segsPerRev} seg/rev quantized spiral vase must pass, got ${vr.verdict}: ${vr.summary}`);
  }

  // Round-3 #2: Two identical supported 40 mm perimeters where perimeter 1 has a 10-step rising scarf seam
  // MUST NOT evict the Z=0.20 supporting layer before perimeter 2 is evaluated!
  const scarfEvict = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.200`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X50 Y10 E1.3`, `G1 X50 Y50 E1.3`, `G1 X10 Y50 E1.3`, `G1 X10 Y10 E1.3`,
    `G0 X100 Y10`, `G1 X140 Y10 E1.3`, `G1 X140 Y50 E1.3`, `G1 X100 Y50 E1.3`, `G1 X100 Y10 E1.3`,
    `; CHANGE_LAYER`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`,
  ];
  // 10-step scarf ramp from Z=0.22 to Z=0.40 along perimeter 1's first 10 mm
  for (let i = 1; i <= 10; i++) {
    scarfEvict.push(`G1 X${(10 + i).toFixed(2)} Y10 Z${(0.2 + i * 0.02).toFixed(3)} E0.033`);
  }
  scarfEvict.push(
    `G1 X50 Y10 Z0.400 E1.0`, `G1 X50 Y50 E1.3`, `G1 X10 Y50 E1.3`, `G1 X10 Y10 E1.3`,
    // Second supported 40 mm square perimeter at Z=0.400 directly over its Z=0.200 twin!
    `G0 X100 Y10`, `G1 X140 Y10 E1.3`, `G1 X140 Y50 E1.3`, `G1 X100 Y50 E1.3`, `G1 X100 Y10 E1.3`,
  );
  const seRep = analyzeSlicedGcode(scarfEvict.join("\n"));
  assert.equal(seRep.verdict, "pass", `scarf ramp on perimeter 1 must not evict Z=0.20 support for perimeter 2: ${seRep.summary}`);

  // Round-4: Early high-step (>64 slabs) ramp eviction on layers 2-4 MUST resume support analysis
  // once above the evicted Z window so a disconnected floating island on Layer 15 is still refused!
  const earlyEvict = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.200`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X40 Y10 E1.0`, `G1 X40 Y40 E1.0`, `G1 X10 Y40 E1.0`, `G1 X10 Y10 E1.0`,
  ];
  // 80 distinct micro-Z ramp steps between Z=0.21 and Z=1.00 (exceeds 64-slab ceiling!)
  earlyEvict.push(`; CHANGE_LAYER`, `; FEATURE: Outer wall`, `G1 F3000`, `G0 X10 Y10`);
  for (let i = 1; i <= 80; i++) {
    const z = (0.20 + i * 0.01).toFixed(3);
    earlyEvict.push(`G1 X${(10 + (i % 20)).toFixed(2)} Y10 Z${z} E0.02`);
  }
  // Normal planar layers from Z=1.20..2.80
  for (let l = 6; l <= 14; l++) {
    const z = (l * 0.2).toFixed(3);
    earlyEvict.push(`; CHANGE_LAYER`, `G1 Z${z}`, `; FEATURE: Outer wall`, `G1 F3000`);
    earlyEvict.push(`G0 X10 Y10`, `G1 X40 Y10 E1.0`, `G1 X40 Y40 E1.0`, `G1 X10 Y40 E1.0`, `G1 X10 Y10 E1.0`);
  }
  // Layer 15 (Z=3.00, far above evicted Z<=1.00): disconnected 20 mm floating box at X=120..140!
  earlyEvict.push(
    `; CHANGE_LAYER`, `G1 Z3.000`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X40 Y10 E1.0`, `G1 X40 Y40 E1.0`, `G1 X10 Y40 E1.0`, `G1 X10 Y10 E1.0`,
    `G0 X120 Y120`, `G1 X140 Y120 E0.6`, `G1 X140 Y140 E0.6`, `G1 X120 Y140 E0.6`, `G1 X120 Y120 E0.6`,
  );
  const earlyEvictRep = analyzeSlicedGcode(earlyEvict.join("\n"));
  assert.equal(earlyEvictRep.verdict, "refused", `early eviction must not permanently disable support analysis at Z=3.0: ${earlyEvictRep.summary}`);
  assert.ok(earlyEvictRep.findings.some(f => f.code === "floating_extrusion"));

  // #2: 4x4 mm floating loop inside a hollow 60x60 mm supported perimeter MUST be refused (not hidden by bbox overlap!)
  const hollow = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X70 Y10 E2.0`, `G1 X70 Y70 E2.0`, `G1 X10 Y70 E2.0`, `G1 X10 Y10 E2.0`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X70 Y10 E2.0`, `G1 X70 Y70 E2.0`, `G1 X10 Y70 E2.0`, `G1 X10 Y10 E2.0`,
    // Disconnected 4x4 mm island sitting in the empty center (X=38..42, Y=38..42), 28 mm away from any wall!
    `G0 X38 Y38`, `G1 X42 Y38 E0.15`, `G1 X42 Y42 E0.15`, `G1 X38 Y42 E0.15`, `G1 X38 Y38 E0.15`,
  ].join("\n");
  assert.equal(analyzeSlicedGcode(hollow).verdict, "refused", "floating island inside a hollow perimeter's bbox must be refused");

  // #3: Truncated dense Layer 1 (>350k indexed entries) followed by a supported Layer 2 wall MUST NOT falsely hard-refuse!
  const denseLines = [`; filament_type = PLA`, `; nozzle_diameter = 0.2`, `; layer_height = 0.1`, `G90`, `M83`, `; CHANGE_LAYER`, `G1 Z0.1`, `; FEATURE: Solid infill`, `G1 F3000`];
  // 1800 diagonal passes of ~245 mm each (>400k DDA cells -> triggers indexComplete=false on Layer 1)
  for (let i = 0; i < 1800; i++) {
    const y = (10 + i * 0.13).toFixed(2);
    denseLines.push(`G0 X10 Y${y}`, `G1 X255 Y${(10 + i * 0.13 + 0.5).toFixed(2)} E3.0`);
  }
  denseLines.push(`; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3000`, `G0 X10 Y240`, `G1 X25 Y240 E0.3`);
  const denseRep = analyzeSlicedGcode(denseLines.join("\n"));
  assert.equal(denseRep.coverage, "partial");
  assert.notEqual(denseRep.verdict, "refused", "truncated underlying spatial index must never cause a false hard refusal");
  assert.equal(denseRep.verdict, "advisory");

  // #4a: Variable layer height (0.36 mm layer on 0.6 mm nozzle with nominal 0.2 mm) over identical perimeter MUST pass!
  const varLayer = [
    `; filament_type = PLA`, `; nozzle_diameter = 0.6`, `; layer_height = 0.2`, `G90`, `M83`,
    `; CHANGE_LAYER`, `; LAYER_HEIGHT: 0.2`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X50 Y10 E2.0`, `G1 X50 Y50 E2.0`, `G1 X10 Y50 E2.0`, `G1 X10 Y10 E2.0`,
    `; CHANGE_LAYER`, `; LAYER_HEIGHT: 0.36`, `G1 Z0.56`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X50 Y10 E3.6`, `G1 X50 Y50 E3.6`, `G1 X10 Y50 E3.6`, `G1 X10 Y10 E3.6`,
  ].join("\n");
  assert.equal(analyzeSlicedGcode(varLayer).verdict, "pass", "supported 0.36 mm variable layer on 0.6 mm nozzle must not be refused");

  // #4b: Fine 0.10 / 0.12 / 0.16 mm 1-layer empty recess MUST still detect 40 mm unsupported roof!
  for (const lh of [0.10, 0.12, 0.16]) {
    const fineRecess = [
      `; filament_type = PETG`, `; nozzle_diameter = 0.4`, `; layer_height = ${lh}`, `; sparse_infill_pattern = gyroid`, `G90`, `M83`,
      `; CHANGE_LAYER`, `G1 Z${lh.toFixed(2)}`, `; FEATURE: Solid infill`, `G1 F3000`,
      `G0 X10 Y12`, `G1 X50 Y12 E1.0`, `G0 X10 Y14`, `G1 X50 Y14 E1.0`,
      `; CHANGE_LAYER`, `G1 Z${(lh * 2).toFixed(2)}`, `; FEATURE: Outer wall`, `G1 F3000`,
      `G0 X10 Y10`, `G1 X10 Y20 E0.3`, `G0 X50 Y10`, `G1 X50 Y20 E0.3`,
      `; CHANGE_LAYER`, `G1 Z${(lh * 3).toFixed(2)}`, `; FEATURE: Bridge`, `G1 F3000`,
      `G0 X10 Y12`, `G1 X50 Y12 E1.0`, `G0 X10 Y14`, `G1 X50 Y14 E1.0`,
    ].join("\n");
    assert.equal(analyzeSlicedGcode(fineRecess).verdict, "review_required", `1-layer recess at ${lh} mm layer height must be caught`);
  }

  // Mixed H3C filament diameters: T0=2.85 mm TPU285, T1=1.75 mm PETG printing at 5.77 mm3/s must NOT inflate to 15.3 mm3/s!
  const mixedDiam = [
    `; filament_type = TPU;PETG`, `; filament_diameter = 2.85,1.75`, `; nozzle_diameter = 0.4`, `; layer_height = 0.2`, `; sparse_infill_pattern = gyroid`,
    `G90`, `M83`,
    `; CHANGE_LAYER`, `G1 Z0.2`, `T1`, `; FEATURE: Outer wall`, `G1 F3000`,
    `G0 X10 Y10`, `G1 X60 Y10 E1.6`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `T1`, `; FEATURE: Outer wall`, `G1 F4500`,
    `G0 X10 Y10`, `G1 X60 Y10 E1.6`,
  ].join("\n");
  const mixedRep = analyzeSlicedGcode(mixedDiam, {
    filamentProvenance: [
      null,
      {
        filamentIndex: 1,
        name: "Cool 1.75 PETG",
        material: "PETG",
        basePreset: "Generic PETG @BBL H3C",
        baseNozzleTemp: 255,
        customNozzleTemp: 235,
        baseMaxVolumetricSpeed: 12,
        customMaxVolumetricSpeed: 12,
      },
    ],
  });
  assert.ok((mixedRep.resolved_process.sustained_max_mvs_mm3s ?? 0) < 7.0, `T1 1.75 mm MVS must not use T0 2.85 mm area; got ${mixedRep.resolved_process.sustained_max_mvs_mm3s}`);
  assert.equal(mixedRep.verdict, "pass", "5.8 mm3/s on 1.75 mm PETG must not falsely trigger high-MVS custom envelope");
});

test("monochrome 4-object 3MF preserves PETG material and 4 distinct selectable objects on 1 filament (restoring Skip Object)", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mfg-mono-4obj-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const partsDir = path.join(dir, "parts");
  fs.mkdirSync(partsDir);
  const boxes = [
    [[0, 0, 0], [20, 20, 6]],
    [[35, 0, 0], [55, 20, 6]],
    [[0, 35, 0], [20, 55, 6]],
    [[35, 35, 0], [55, 55, 6]],
  ];
  boxes.forEach((b, i) => fs.writeFileSync(path.join(partsDir, `${i}.stl`), boxStl(b[0], b[1])));
  const out = path.join(dir, "holder.3mf");
  await writeCadProject3mf({
    version: 1,
    materials: ["PETG"],
    objects: [
      { name: "Cradle", plate: 1, parts: [{ name: "Cradle", stl: 0, filament: 1 }] },
      { name: "Base", plate: 1, parts: [{ name: "Base", stl: 1, filament: 1 }] },
      { name: "Hub", plate: 1, parts: [{ name: "Hub", stl: 2, filament: 1 }] },
      { name: "Collar", plate: 1, parts: [{ name: "Collar", stl: 3, filament: 1 }] },
    ],
  }, partsDir, {}, out);

  const listed = await listModelPlates(out);
  assert.equal(listed.plate_count, 1);
  assert.equal(listed.plates[0].build_items.length, 4, "all 4 physical parts stay separate build items");
  assert.equal(listed.plates[0].parts.length, 4);
  assert.equal(new Set(listed.plates[0].parts.map(p => p.build_object_id)).size, 4, "4 distinct root build objects");
  assert.equal(listed.plates[0].filaments.length, 1, "single-colour multi-object plate requires only 1 spool");
  assert.equal(listed.plates[0].filaments[0].material, "PETG", "declared PETG material must survive monochrome 3MF export");

  // Real Bambu Studio CLI slicing proof when installed locally!
  const h3cCli = "/Users/davidmontgomery/Applications/BambuStudio-H3C.app/Contents/MacOS/BambuStudio";
  const profilesDir = "/Users/davidmontgomery/Applications/BambuStudio-H3C.app/Contents/Resources/profiles/BBL/filament";
  if (fs.existsSync(h3cCli) && fs.existsSync(profilesDir)) {
    const { STLManipulator } = await import("../../dist/stl/stl-manipulator.js");
    const manip = new STLManipulator(dir);
    const isGenericMcp = manip.sliceSTLWithResult.length >= 8;
    const preset = isGenericMcp ? "Bambu Lab P1S 0.4 nozzle" : "Bambu Lab H3C 0.4 nozzle";
    const filamentFile = path.join(profilesDir, isGenericMcp ? "Generic PETG @BBL X1C.json" : "Generic PETG @BBL H3C.json");
    if (fs.existsSync(filamentFile)) {
      const studioTmp = path.join(os.tmpdir(), "bamboo_model");
      const hadStudioTmp = fs.existsSync(studioTmp);
      t.after(() => {
        if (!hadStudioTmp) fs.rmSync(studioTmp, { recursive: true, force: true });
      });
      const opts = { loadFilaments: filamentFile, bedType: "Textured PEI Plate", slicePlate: 1 };
      const sliced = isGenericMcp
        ? await manip.sliceSTLWithResult(out, "bambustudio", h3cCli, undefined, undefined, preset, filamentFile, opts)
        : await manip.sliceSTLWithResult(out, "bambustudio", h3cCli, undefined, undefined, preset, opts);
      const report = await analyzeSlicedArtifact(sliced.path, { plateIndex: 0 });
      assert.deepEqual(report.objects, { count: 4, label_object_enabled: true, skip_object_ready: true });
    }
  }
});

test("inspectPrintFile attaches manufacturing_report on pre-sliced .3mf (no cache/reprint bypass)", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mfg-presliced-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const threeMf = path.join(dir, "dovetail_sliced.3mf");
  const gcode = [
    `; printer_model = Bambu Lab P1S`,
    `; nozzle_diameter = 0.4`,
    `; curr_bed_type = Textured PEI Plate`,
    `; filament_type = PETG`,
    `M140 S75`,
    `M104 S235`,
    makeOpenMouthDovetailGcode(),
  ].join("\n");
  const zip = new JSZip();
  zip.file("Metadata/plate_1.gcode", gcode);
  zip.file("Metadata/project_settings.config", JSON.stringify({
    printer_model: "Bambu Lab P1S",
    nozzle_diameter: ["0.4"],
    filament_type: ["PETG"],
    curr_bed_type: "Textured PEI Plate",
    textured_plate_temp: ["75"],
    hot_plate_temp: ["70"],
    enable_support: "0",
    sparse_infill_pattern: "grid",
    bridge_speed: ["50"],
    filament_bridge_speed: ["25"],
    override_process_overhang_speed: ["0"],
  }));
  zip.file("Metadata/slice_info.config", `<config><plate><metadata key="index" value="1"/><metadata key="support_used" value="false"/><metadata key="label_object_enabled" value="false"/><object identify_id="15" name="model.stl"/></plate></config>`);
  fs.writeFileSync(threeMf, await zip.generateAsync({ type: "nodebuffer" }));

  const inspected = await inspectPrintFile(threeMf, { model: "p1s" });
  assert.ok(inspected.manufacturing_report, "inspectPrintFile must return manufacturing_report");
  assert.equal(inspected.manufacturing_report.verdict, "review_required");
  assert.equal(inspected.manufacturing_report.resolved_process.bed_temp_c, 75);
  assert.ok(inspected.manufacturing_report.findings.some(f => f.code === "unsupported_external_bridge"));
  assert.ok(inspected.manufacturing_report.findings.some(f => f.code === "fast_solid_over_fragile_bridge"));
});

test("real Forester Phone Holder v2 sliced 3MF golden check (when local artifact exists)", async t => {
  const real3mf = "/Users/davidmontgomery/Library/Application Support/Scan to Make/printer-handoff/e5fb408a-25ad-4d8f-b145-e42f1d1f109b/clean_sliced.3mf";
  if (!fs.existsSync(real3mf)) {
    t.skip("local Forester Phone Holder v2 artifact not present");
    return;
  }
  const report = await analyzeSlicedArtifact(real3mf, {
    plateIndex: 0,
    filamentProvenance: [{
      filamentIndex: 0,
      name: "Inland PETG Translucent Clear",
      material: "PETG",
      basePreset: "Generic PETG @BBL H3C",
      baseNozzleTemp: 255,
      customNozzleTemp: 235,
      baseMaxVolumetricSpeed: 12,
      customMaxVolumetricSpeed: 12,
    }],
  });
  assert.equal(report.coverage, "complete");
  assert.equal(report.verdict, "review_required");
  const bridge = report.findings.find(f => f.code === "unsupported_external_bridge");
  assert.ok(bridge);
  assert.deepEqual(bridge.layer_range, [26, 26], "must isolate ONLY Layer 26 with zero false positives on Layers 9/25/36/92-95/161");
  assert.ok(bridge.max_unsupported_span_mm >= 29 && bridge.max_unsupported_span_mm <= 32);
  assert.ok(report.findings.some(f => f.code === "fast_solid_over_fragile_bridge" && f.layer_range[1] === 27));
  assert.ok(report.findings.some(f => f.code === "unverified_custom_filament_envelope"));
  assert.equal(report.objects.skip_object_ready, false);
  assert.ok(report.resolved_process.sustained_max_mvs_mm3s <= 11.6, "must not suffer 12.67 mm3/s micro-segment quantization noise");
});

test("free_air_hairpin advisory: catches long mid-air return turns, credits prior side-by-side material, ignores straight bridges and short lips", () => {
  const header = [
    `; filament_type = PETG`,
    `; nozzle_diameter = 0.4`,
    `; layer_height = 0.2`,
    `; sparse_infill_pattern = gyroid`,
    `G90`,
    `M83`,
  ];

  // 1. RED: longitudinal 12 mm out + 12 mm back hairpin across a 2 mm open gap (turnaround in mid-air).
  const openGapHairpin = [
    ...header,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3600`,
    `G0 X95 Y98`, `G1 X107 Y98 E0.4`, `G1 X107 Y100 E0.1`, `G1 X95 Y100 E0.4`, `G1 X95 Y98 E0.1`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `; FEATURE: Outer wall`, `G1 F3600`,
    `G0 X95 Y98`, `G1 X107 Y98 E0.4`, `G1 X107 Y100 E0.1`, `G1 X95 Y100 E0.4`, `G1 X95 Y98 E0.1`,
    `; CHANGE_LAYER`, `G1 Z0.6`, `; FEATURE: Bridge`, `G1 F1500`,
    // Anchored at Y=99.5, runs 12 mm out into open air, turns 180 deg in mid-air, returns 12 mm to Y=99.5.
    `G0 X100.7 Y99.5`,
    `G1 X100.7 Y112.0 E0.4`,
    `G1 X101.3 Y112.0 E0.02`,
    `G1 X101.3 Y99.5 E0.4`,
  ].join("\n");
  const redReport = analyzeSlicedGcode(openGapHairpin);
  assert.equal(redReport.verdict, "advisory", "long free-air hairpin must be advisory only, never review_required or refused");
  const hairpin = redReport.findings.find(f => f.code === "free_air_hairpin");
  assert.ok(hairpin, "must emit free_air_hairpin finding");
  assert.equal(hairpin.severity, "advisory");
  assert.deepEqual(hairpin.layer_range, [3, 3]);
  assert.ok((hairpin.max_unsupported_span_mm ?? 0) >= 20);
  const merged = mergeManufacturingIntoSlicerReport({ failed: false }, redReport);
  assert.equal(merged.failed, false);
  assert.equal(merged.message, undefined, "advisory must not block or inject review/refusal into slicer report");

  // 2. Print-order sensitivity: same stepped overhang U-return printed BEFORE vs AFTER adjacent supported inner wall.
  const makeSideOrderGcode = (innerFirst) => {
    // Inner wall at X=100.0..101.2, Y=100.0..110.4 sits within Z=0.2 support margin (base at X=100.4..100.8, Y=100..110).
    const innerWall = [
      `; FEATURE: Inner wall`, `G1 F3600`,
      `G0 X100.0 Y100.0`, `G1 X100.0 Y110.4 E0.34`,
      `G1 X101.2 Y110.4 E0.04`, `G1 X101.2 Y100.0 E0.34`,
    ];
    // Return bridge at X=99.58..101.62, Y=99.5..110.82 is 0.82 mm outside Z=0.2 (> supportMargin)
    // but 0.42 mm beside Inner wall (physically touching when Inner wall is printed first).
    const overhangU = [
      `; FEATURE: Bridge`, `G1 F1200`,
      `G0 X99.58 Y99.5`,
      `G1 X99.58 Y110.82 E0.37`,
      `G1 X101.62 Y110.82 E0.07`,
      `G1 X101.62 Y99.5 E0.37`,
    ];
    return [
      ...header,
      `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3600`,
      // Front anchor bar at Y=98..100 + narrow core pillar at X=100.4..100.8, Y=100..110
      `G0 X98 Y98`, `G1 X103 Y98 E0.17`, `G1 X103 Y100 E0.07`, `G1 X98 Y100 E0.17`, `G1 X98 Y98 E0.07`,
      `G0 X100.4 Y100.0`, `G1 X100.4 Y110.0 E0.33`, `G1 X100.8 Y110.0 E0.02`, `G1 X100.8 Y100.0 E0.33`,
      `; CHANGE_LAYER`, `G1 Z0.4`,
      ...(innerFirst ? [...innerWall, ...overhangU] : [...overhangU, ...innerWall]),
    ].join("\n");
  };
  const innerFirstReport = analyzeSlicedGcode(makeSideOrderGcode(true));
  assert.equal(innerFirstReport.verdict, "pass", "prior same-layer supported inner wall must credit side-by-side overhang");
  assert.ok(!innerFirstReport.findings.some(f => f.code === "free_air_hairpin"));

  const outerFirstReport = analyzeSlicedGcode(makeSideOrderGcode(false));
  assert.equal(outerFirstReport.verdict, "advisory", "overhang printed before its adjacent inner wall has no prior side support yet");
  assert.ok(outerFirstReport.findings.some(f => f.code === "free_air_hairpin"));

  // 3. GREEN control: straight two-anchor bridges zig-zagging between two supported piers (11 mm span).
  const straightBridge = [
    ...header,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3600`,
    `G0 X95 Y100`, `G1 X100 Y100 E0.17`, `G1 X100 Y115 E0.5`, `G1 X95 Y115 E0.17`, `G1 X95 Y100 E0.5`,
    `G0 X111 Y100`, `G1 X116 Y100 E0.17`, `G1 X116 Y115 E0.5`, `G1 X111 Y115 E0.17`, `G1 X111 Y100 E0.5`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `; FEATURE: Bridge`, `G1 F1500`,
    `G0 X99.5 Y102.0`, `G1 X111.5 Y102.0 E0.4`, `G1 X111.5 Y102.45 E0.02`,
    `G1 X99.5 Y102.45 E0.4`, `G1 X99.5 Y102.9 E0.02`, `G1 X111.5 Y102.9 E0.4`,
  ].join("\n");
  const straightReport = analyzeSlicedGcode(straightBridge);
  assert.equal(straightReport.verdict, "pass", "straight two-anchor bridges must not trigger free_air_hairpin");
  assert.ok(!straightReport.findings.some(f => f.code === "free_air_hairpin"));

  // 4. GREEN control: short free-air lip return (~5.4 mm total, like a 2.5 mm ear lip).
  const shortLip = [
    ...header,
    `; CHANGE_LAYER`, `G1 Z0.2`, `; FEATURE: Outer wall`, `G1 F3600`,
    `G0 X95 Y98`, `G1 X107 Y98 E0.4`, `G1 X107 Y100 E0.1`, `G1 X95 Y100 E0.4`, `G1 X95 Y98 E0.1`,
    `; CHANGE_LAYER`, `G1 Z0.4`, `; FEATURE: Bridge`, `G1 F1500`,
    `G0 X100.7 Y99.5`, `G1 X100.7 Y102.5 E0.1`, `G1 X101.1 Y102.5 E0.015`, `G1 X101.1 Y99.5 E0.1`,
  ].join("\n");
  const lipReport = analyzeSlicedGcode(shortLip);
  assert.equal(lipReport.verdict, "pass", "short lip return must not trigger free_air_hairpin");
  assert.ok(!lipReport.findings.some(f => f.code === "free_air_hairpin"));
});
