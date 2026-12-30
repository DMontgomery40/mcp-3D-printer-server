import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { analyzeBeamInterlockingGcode, verifyBeamInterlocking3mf } from "../dist/slicer/beam-evidence.js";
import { checkProcess } from "../dist/slicer/verify-process.js";

/** Build a synthetic G-code line sequence from per-layer tool rectangles. */
function makeSyntheticGcode(layers, { feature = "Internal solid infill", extraPerLayer = null, prefix = "" } = {}) {
  const lines = ["M83", "G90"];
  if (prefix) lines.push(prefix);
  const layerHeight = 0.2;
  for (let i = 0; i < layers.length; i++) {
    const z = Number(((i + 1) * layerHeight).toFixed(3));
    lines.push("; CHANGE_LAYER");
    lines.push(`; Z_HEIGHT: ${z}`);
    lines.push(`; LAYER_HEIGHT: ${layerHeight}`);
    lines.push(`G1 Z${z} F600`);
    for (const seg of layers[i]) {
      lines.push(`T${seg.tool}`);
      lines.push(`; TYPE:${seg.feature ?? feature}`);
      // Rasterize rectangle [x0,x1] x [y0,y1] with 0.35 mm horizontal strokes
      for (let y = seg.y0 + 0.15; y < seg.y1; y += 0.35) {
        lines.push(`G0 X${seg.x0.toFixed(3)} Y${y.toFixed(3)} F6000`);
        lines.push(`G1 X${seg.x1.toFixed(3)} Y${y.toFixed(3)} E0.5000 F1200`);
      }
    }
    if (extraPerLayer) {
      lines.push(...extraPerLayer(i, z));
    }
  }
  return lines.join("\n") + "\n";
}

async function pack3mf(gcode, config = null, plateIndex = 1) {
  const zip = new JSZip();
  if (gcode !== null) {
    zip.file(`Metadata/plate_${plateIndex}.gcode`, gcode);
  }
  if (config !== null) {
    zip.file("Metadata/project_settings.config", JSON.stringify(config));
  }
  return zip.generateAsync({ type: "nodebuffer" });
}

/** Generate Bambu/Orca-style 90-degree alternating beam bands over a 2x2 cell grid. */
function makeWovenLayers(totalLayers, bandLayers, w = 0.8) {
  const layers = [];
  for (let l = 0; l < totalLayers; l++) {
    const band = Math.floor(l / bandLayers);
    const even = band % 2 === 0;
    const segs = [];
    for (let cx = 0; cx < 2; cx++) {
      for (let cy = 0; cy < 2; cy++) {
        const bx = cx * 2 * w;
        const by = cy * 2 * w;
        if (even) {
          // Vertical split: left = T0, right = T1
          segs.push({ tool: 0, x0: bx, x1: bx + w, y0: by, y1: by + 2 * w });
          segs.push({ tool: 1, x0: bx + w, x1: bx + 2 * w, y0: by, y1: by + 2 * w });
        } else {
          // Horizontal split (90 deg rotated): bottom = T0, top = T1
          segs.push({ tool: 0, x0: bx, x1: bx + 2 * w, y0: by, y1: by + w });
          segs.push({ tool: 1, x0: bx, x1: bx + 2 * w, y0: by + w, y1: by + 2 * w });
        }
      }
    }
    layers.push(segs);
  }
  return layers;
}

test("detects woven 90-degree alternating Z-band beam interlocking as observed", async () => {
  const gcode = makeSyntheticGcode(makeWovenLayers(6, 2, 0.8));
  const buf = await pack3mf(gcode, {
    interlocking_beam: "1",
    interlocking_beam_layer_count: "2",
    interlocking_beam_width: "0.8",
    interlocking_depth: "2",
    interlocking_boundary_avoidance: "2",
    interlocking_orientation: "22.5",
    filament_diameter: ["1.75", "1.75"],
  });

  const res = await verifyBeamInterlocking3mf(buf);
  assert.equal(res.schema, "beam-evidence/1");
  assert.equal(res.status, "observed");
  assert.equal(res.config_declared.interlocking_beam, true);
  assert.equal(res.scope.part_features_only, true);
  assert.equal(res.scope.expected_band_layers, 2);
  assert.equal(res.scope.untagged_moves, 0);
  assert.deepEqual(res.scope.unknown_features, []);
  assert.equal(res.evidence.tool_pairs.length, 1);

  const pair = res.evidence.tool_pairs[0];
  assert.deepEqual(pair.tools, [0, 1]);
  assert.equal(pair.bidirectional_transitions, 2);
  assert.equal(pair.band_aligned_transitions, 1);
  assert.equal(pair.observed_band_period_layers, 2);
  assert.equal(pair.band_period_ratio, 1);
  assert.ok(pair.oscillating_cells >= 4, `expected oscillating cells >= 4, got ${pair.oscillating_cells}`);
  assert.ok(pair.a_to_b_cells >= 4);
  assert.ok(pair.b_to_a_cells >= 4);
  assert.ok(res.limits.some((l) => /strength/i.test(l)));
});

test("honors explicit beamLayerCount option override on 3-layer bands", async () => {
  const gcode = makeSyntheticGcode(makeWovenLayers(9, 3, 0.8));
  const buf = await pack3mf(gcode, { filament_diameter: ["1.75", "1.75"] });
  const res = await verifyBeamInterlocking3mf(buf, { beamLayerCount: 3, beamWidthMm: 0.8 });

  assert.equal(res.status, "observed");
  assert.equal(res.scope.expected_band_layers, 3);
  assert.equal(res.evidence.tool_pairs[0].bidirectional_transitions, 2);
  assert.equal(res.evidence.tool_pairs[0].band_aligned_transitions, 1);
  assert.equal(res.evidence.tool_pairs[0].observed_band_period_layers, 3);
  assert.equal(res.evidence.tool_pairs[0].band_period_ratio, 1);
});

test("rejects side-by-side seam even when config declares interlocking_beam=1 (no-op setting)", async () => {
  const layers = Array.from({ length: 8 }, () => [
    { tool: 0, x0: 0, x1: 3.0, y0: 0, y1: 4.0 },
    { tool: 1, x0: 3.4, x1: 6.4, y0: 0, y1: 4.0 },
  ]);
  const gcode = makeSyntheticGcode(layers);
  const buf = await pack3mf(gcode, {
    interlocking_beam: "1",
    interlocking_beam_layer_count: "2",
    interlocking_beam_width: "0.8",
  });

  const res = await verifyBeamInterlocking3mf(buf);
  assert.equal(res.status, "absent");
  assert.equal(res.config_declared.interlocking_beam, true);
  assert.equal(res.evidence.total_bidirectional_transitions, 0);
  assert.equal(res.evidence.total_oscillating_cells, 0);
});

test("rejects purely planar horizontal seam and planar A->B->A sandwich as absent", async () => {
  const planarLayers = [
    [{ tool: 0, x0: 0, x1: 4, y0: 0, y1: 4 }],
    [{ tool: 0, x0: 0, x1: 4, y0: 0, y1: 4 }],
    [{ tool: 1, x0: 0, x1: 4, y0: 0, y1: 4 }],
    [{ tool: 1, x0: 0, x1: 4, y0: 0, y1: 4 }],
    [{ tool: 0, x0: 0, x1: 4, y0: 0, y1: 4 }],
    [{ tool: 0, x0: 0, x1: 4, y0: 0, y1: 4 }],
  ];
  const res = analyzeBeamInterlockingGcode(makeSyntheticGcode(planarLayers), [1.75, 1.75]);
  assert.equal(res.status, "absent");
  assert.equal(res.evidence.total_bidirectional_transitions, 0);
});

test("rejects monotonic sloped ramp interface as absent", async () => {
  const rampLayers = Array.from({ length: 8 }, (_, i) => {
    const splitX = 2.0 + i * 0.4;
    return [
      { tool: 0, x0: 0, x1: splitX, y0: 0, y1: 4.0 },
      { tool: 1, x0: splitX + 0.2, x1: 8.0, y0: 0, y1: 4.0 },
    ];
  });
  const res = analyzeBeamInterlockingGcode(makeSyntheticGcode(rampLayers), [1.75, 1.75]);
  assert.equal(res.status, "absent");
  assert.equal(res.evidence.total_bidirectional_transitions, 0);
});

test("rejects alternating prime tower, support, skirt, ironing, travel, and retracts", async () => {
  const woven = makeWovenLayers(6, 2, 0.8);
  // Part roads stay strictly T0; excluded non-part features perform a full 90-deg weave
  const layers = Array.from({ length: 6 }, (_, i) => [
    { tool: 0, x0: 20, x1: 24, y0: 20, y1: 24, feature: "Outer wall" },
    ...woven[i].map((s, idx) => ({
      ...s,
      feature: idx % 3 === 0 ? "Prime tower" : idx % 3 === 1 ? "Support" : "Ironing",
    })),
  ]);
  const gcode = makeSyntheticGcode(layers, {
    extraPerLayer: () => [
      "T1",
      "; TYPE:Support interface",
      "G1 X1.0 Y1.0 E-0.8 F1800",
      "G0 X2.0 Y2.0 F6000",
    ],
  });
  const res = analyzeBeamInterlockingGcode(gcode, [1.75, 1.75]);
  assert.equal(res.status, "absent");
  assert.deepEqual(res.scope.tools_observed, [0]);
  assert.equal(res.evidence.total_bidirectional_transitions, 0);
});

test("returns inconclusive on invalid zip, unsliced 3mf, untagged moves, unknown features, and caps", async () => {
  const badZip = await verifyBeamInterlocking3mf(Buffer.from("not a zip archive"));
  assert.equal(badZip.status, "inconclusive");

  const unsliced = await verifyBeamInterlocking3mf(
    await pack3mf(null, { interlocking_beam: "1" }),
  );
  assert.equal(unsliced.status, "inconclusive");
  assert.equal(unsliced.config_declared.interlocking_beam, true);

  const untaggedOnlyGcode = [
    "M83",
    "G90",
    "; CHANGE_LAYER",
    "; Z_HEIGHT: 0.2",
    "; LAYER_HEIGHT: 0.2",
    "T0",
    "G0 X0 Y0",
    "G1 X5 Y0 E0.5",
  ].join("\n");
  const untaggedOnly = analyzeBeamInterlockingGcode(untaggedOnlyGcode, [1.75]);
  assert.equal(untaggedOnly.status, "inconclusive");

  const mixedUntaggedGcode = [
    "M83",
    "G90",
    "; CHANGE_LAYER",
    "; Z_HEIGHT: 0.2",
    "; LAYER_HEIGHT: 0.2",
    "T0",
    "G0 X0 Y0",
    "G1 X5 Y0 E0.5",
    "; TYPE:Outer wall",
    "G1 X5 Y5 E0.5",
  ].join("\n");
  const mixedUntagged = analyzeBeamInterlockingGcode(mixedUntaggedGcode, [1.75]);
  assert.equal(mixedUntagged.status, "inconclusive");
  assert.ok(mixedUntagged.scope.untagged_moves > 0);

  const unknownGcode = makeSyntheticGcode([
    [
      { tool: 0, x0: 0, x1: 2, y0: 0, y1: 2, feature: "Outer wall" },
      { tool: 0, x0: 3, x1: 5, y0: 0, y1: 2, feature: "Unrecognized custom extrusion" },
    ],
  ]);
  const unknown = analyzeBeamInterlockingGcode(unknownGcode, [1.75]);
  assert.equal(unknown.status, "inconclusive");
  assert.ok(unknown.scope.unknown_features.length > 0);

  const sideBySide = Array.from({ length: 6 }, () => [
    { tool: 0, x0: 0, x1: 2, y0: 0, y1: 2 },
    { tool: 1, x0: 3, x1: 5, y0: 0, y1: 2 },
  ]);
  const capped = analyzeBeamInterlockingGcode(makeSyntheticGcode(sideBySide), [1.75, 1.75], {
    maxLayers: 2,
  });
  assert.equal(capped.status, "inconclusive");
  assert.equal(capped.scope.caps_hit, true);
});

const controls = process.env.BEAM_CONTROL_DIR;
const REAL_POS = controls && path.join(controls, "official_petg_tpu_pos_sliced.3mf");
const REAL_NEG = controls && path.join(controls, "official_petg_tpu_neg_sliced.3mf");
const REAL_COFLEX = process.env.BEAM_COFLEX_CONTROL;

test("real BambuStudio scratch controls (skipped if absent)", async (t) => {
  if (!REAL_POS || !REAL_NEG || !fs.existsSync(REAL_POS) || !fs.existsSync(REAL_NEG)) {
    t.skip("scratch BambuStudio control .3mf files not present");
    return;
  }
  const pos = await verifyBeamInterlocking3mf(fs.readFileSync(REAL_POS));
  assert.equal(pos.status, "observed");
  assert.equal(pos.config_declared.interlocking_beam, true);
  assert.ok(pos.evidence.tool_pairs[0].bidirectional_transitions >= 10);
  assert.ok(pos.evidence.tool_pairs[0].oscillating_cells >= 100);
  assert.equal(pos.evidence.tool_pairs[0].observed_band_period_layers, 2);
  assert.ok((pos.evidence.tool_pairs[0].band_period_ratio ?? 0) >= 0.9);

  const neg = await verifyBeamInterlocking3mf(fs.readFileSync(REAL_NEG));
  assert.equal(neg.status, "absent");
  assert.equal(neg.config_declared.interlocking_beam, false);
  assert.equal(neg.evidence.total_bidirectional_transitions, 0);

  if (REAL_COFLEX && fs.existsSync(REAL_COFLEX)) {
    const coflex = await verifyBeamInterlocking3mf(fs.readFileSync(REAL_COFLEX));
    assert.notEqual(coflex.status, "observed");
    assert.equal(coflex.config_declared.interlocking_beam, false);
  }
});

test("a convincing pattern at a different spacing or beyond the scan budget stays inconclusive", () => {
  const moves = makeSyntheticGcode(makeWovenLayers(12, 3));
  const wrong = analyzeBeamInterlockingGcode(moves,[1.75,1.75],{beamLayerCount:2});
  assert.equal(wrong.status, "inconclusive");
  assert.ok(wrong.evidence.total_oscillating_cells > 0);
  const partial = analyzeBeamInterlockingGcode(moves,[1.75,1.75],{beamLayerCount:3,maxCells:5});
  assert.equal(partial.scope.caps_hit,true);
  assert.equal(partial.status,"inconclusive");
});

test("the actual process receipt verifies each plate and distinguishes the setting from deposited beams", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"beam-receipt-"));
  t.after(() => fs.rmSync(tmp,{recursive:true,force:true}));
  const zip = new JSZip();
  const config = {interlocking_beam:"1",interlocking_beam_layer_count:"2",filament_diameter:["1.75","1.75"]};
  zip.file("Metadata/project_settings.config", JSON.stringify(config));
  const woven = makeWovenLayers(8,2);
  zip.file("Metadata/plate_1.gcode", makeSyntheticGcode(woven));
  zip.file("Metadata/plate_2.gcode", makeSyntheticGcode(woven.map(()=>woven[0])));
  const file = path.join(tmp,"test.3mf");
  fs.writeFileSync(file,await zip.generateAsync({type:"nodebuffer"}));
  const request = {goals:["beam-interlocking"]};
  const both = await checkProcess(file,undefined,request);
  assert.deepEqual(both.verification.plates.map(p=>p.beam_interlocking.status),["observed","absent"]);
  assert.match(both.note,/Plate 2.*No repeated weave/);
  const one = await checkProcess(file,1,request);
  assert.equal(one.verification.beam_interlocking.status,"absent");
  assert.equal(one.verification.beam_interlocking.plate_index,2);
  assert.equal(one.verification.plate_index,1);
  assert.equal((await checkProcess(file,0,{goals:["shell-strength"]})).verification.beam_interlocking,undefined);
});

