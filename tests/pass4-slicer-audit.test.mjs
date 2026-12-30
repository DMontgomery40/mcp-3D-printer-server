import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { analyzeSlicedArtifact, analyzeSlicedGcode } from '../dist/slicer/manufacturing-check.js';
import { compileCustomFilamentProfile } from '../dist/slicer/filament-presets.js';
import {
  assertSlicedProjectOutput,
  BambuCliProfilePreparer,
  keepsPlateLayout,
} from '../dist/slicer/bambu-cli.js';
import { compareControls } from '../dist/slicer/compare-controls.js';
import { chooseClearPrimeTowerPosition, definedPlates, extractPlateFootprints, fitPlatesToBed, fittedPlateFootprints, occupiedPlates } from '../dist/slicer/prime-tower-placement.js';
import { listModelPlates } from '../dist/counterpart/model-plates.js';
import { partMeshes } from '../dist/counterpart/part-meshes.js';
import { readModelObjects, studioSettings } from '../dist/counterpart/plate-filaments.js';
import { readProjectTowerPosition } from '../dist/slicer/project-filaments.js';
import { profileJsonFiles } from '../dist/slicer/profile-files.js';
import { flattenForCli } from '../dist/slicer/profile-flatten.js';
import { sliceCacheKey } from '../dist/slicer/slice-cache.js';
import { identityFixture } from './support/cache-executable.mjs';
import { trackedMkdtemp } from './support/temp.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function buildMultiStrandBridgeGcode(strandCount, spanMm = 30) {
  const lines = [
    '; nozzle_diameter = 0.4',
    '; layer_height = 0.2',
    '; filament_type = PLA',
    '; enable_support = 0',
    '; LAYER:0',
    '; Z:0.2',
    '; TYPE:Outer wall',
    'G92 E0',
  ];
  let e = 0;
  // Two supporting piers at X=10 and X=10+spanMm spanning the full Y extent.
  const maxY = 10 + strandCount * 0.42;
  for (const x of [10, 10 + spanMm]) {
    lines.push(`G0 X${x.toFixed(2)} Y10.00 Z0.20 F6000`);
    e += (maxY - 10) * 0.04;
    lines.push(`G1 X${x.toFixed(2)} Y${maxY.toFixed(2)} E${e.toFixed(4)} F1800`);
  }
  lines.push('; LAYER:1', '; Z:0.4', '; TYPE:Bridge');
  for (let i = 0; i < strandCount; i++) {
    const y = 10 + i * 0.42;
    const x0 = i % 2 === 0 ? 10 : 10 + spanMm;
    const x1 = i % 2 === 0 ? 10 + spanMm : 10;
    lines.push(`G0 X${x0.toFixed(2)} Y${y.toFixed(2)} Z0.40 F6000`);
    e += spanMm * 0.04;
    lines.push(`G1 X${x1.toFixed(2)} Y${y.toFixed(2)} E${e.toFixed(4)} F1500`);
  }
  return lines.join('\n');
}

test('Pass 4: large 580-600 strand 30 mm bridges never escape review, and budget overflow marks partial coverage', () => {
  for (const count of [580, 600]) {
    const report = analyzeSlicedGcode(buildMultiStrandBridgeGcode(count, 30));
    assert.equal(report.verdict, 'review_required', `expected review_required for ${count} strands`);
    const bridge = report.findings.find(f => f.code === 'unsupported_external_bridge' || f.code === 'unsupported_bridge_or_roof');
    assert.ok(bridge, `expected bridge finding for ${count} strands, got ${JSON.stringify(report.findings)}`);
    assert.ok(bridge.max_unsupported_span_mm >= 28, `expected >= 28 mm span, got ${bridge.max_unsupported_span_mm}`);
  }

  // > 2400 strands exhausts per-region sampling budget and must report partial coverage + verification_incomplete.
  const huge = analyzeSlicedGcode(buildMultiStrandBridgeGcode(2500, 30));
  assert.equal(huge.coverage, 'partial');
  assert.ok(huge.findings.some(f => f.code === 'verification_incomplete'));
  assert.equal(huge.verdict, 'review_required');
});

test('Pass 4: effect_plate_temp is extracted from CONFIG_BLOCK even past the 128 KiB header/tail fallback', () => {
  const filler = '; '.padEnd(140_000, 'x') + '\n';
  const gcode = [
    '; HEADER_BLOCK_START',
    '; nozzle_diameter = 0.4',
    '; HEADER_BLOCK_END',
    '; LAYER:0',
    '; Z:0.2',
    '; TYPE:Outer wall',
    'G0 X10 Y10 Z0.2',
    'G1 X30 Y10 E1.0 F1800',
    filler,
    '; CONFIG_BLOCK_START',
    '; curr_bed_type = 3D Effect Plate',
    '; effect_plate_temp = 55',
    '; textured_plate_temp = 65',
    '; filament_type = PLA',
    '; nozzle_diameter = 0.4',
    '; CONFIG_BLOCK_END',
    filler,
  ].join('\n');
  const report = analyzeSlicedGcode(gcode);
  assert.equal(report.resolved_process.bed_temp_c, 55);
});

test('Pass 4: H3C High Flow custom filament provenance uses compiled variant value and validates scaled MVS bounds', async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-hf-prov-'));
  const profilesRoot = path.join(root, 'profiles');
  const filDir = path.join(profilesRoot, 'BBL', 'filament');
  await fs.mkdir(filDir, { recursive: true });
  await fs.writeFile(
    path.join(filDir, 'Bambu PLA Basic @BBL H3C.json'),
    JSON.stringify({
      type: 'filament',
      from: 'system',
      instantiation: 'true',
      name: 'Bambu PLA Basic @BBL H3C',
      filament_id: 'GFA00',
      filament_type: ['PLA'],
      filament_vendor: ['Bambu Lab'],
      compatible_printers: ['Bambu Lab H3C 0.4 nozzle'],
      filament_extruder_variant: ['Direct Drive Standard', 'Direct Drive High Flow'],
      nozzle_temperature: ['220', '220'],
      nozzle_temperature_initial_layer: ['220', '220'],
      filament_max_volumetric_speed: ['25', '40'],
      filament_diameter: ['1.75', '1.75'],
    }),
  );

  // Requesting 25 (Standard default) + 200C retains 40 on High Flow -> provenance must report 40, not 25.
  const compiled = await compileCustomFilamentProfile(
    {
      name: 'Cool PLA HF',
      material: 'PLA',
      basePreset: 'Bambu PLA Basic @BBL H3C',
      settings: { nozzleTemp: 200, maxVolumetricSpeed: 25 },
    },
    {
      slicerType: 'bambustudio',
      profilesRoot,
      model: 'h3c',
      nozzle: { diameter: 0.4, flow: 'high_flow' },
      tempDir: path.join(root, 'out'),
      filamentIndex: 0,
    },
  );
  assert.equal(compiled.provenance.baseMaxVolumetricSpeed, 40);
  assert.equal(compiled.provenance.customMaxVolumetricSpeed, 40);
  assert.equal(compiled.provenance.customNozzleTemp, 200);

  // With provenance at 40 mm3/s and ~12.5 mm3/s sustained print flow on layer 1, analyzer must require review.
  const gcode = [
    '; nozzle_diameter = 0.4',
    '; layer_height = 0.2',
    '; filament_type = PLA',
    'M83',
    '; LAYER:0',
    '; Z:0.2',
    '; TYPE:Outer wall',
    'G0 X10 Y10 Z0.2 F6000',
    'G1 X110 Y10 E3.3 F1800',
    '; LAYER:1',
    '; Z:0.4',
    '; TYPE:Outer wall',
    'G0 X10 Y10 Z0.4 F6000',
    'G1 X110 Y10 E3.46 F9000', // 100 mm @ 150 mm/s, 3.46 mm of 1.75 mm filament (~8.32 mm3) in 0.667 s => 12.48 mm3/s
  ].join('\n');
  const report = analyzeSlicedGcode(gcode, { filamentProvenance: [compiled.provenance] });
  assert.equal(report.verdict, 'review_required');
  assert.ok(report.findings.some(f => f.code === 'unverified_custom_filament_envelope'));

  // Proportional scaling must reject edits that push High Flow past the 100 mm3/s ceiling (e.g., 100 -> 160).
  await assert.rejects(
    compileCustomFilamentProfile(
      {
        name: 'Too Fast PLA',
        material: 'PLA',
        basePreset: 'Bambu PLA Basic @BBL H3C',
        settings: { maxVolumetricSpeed: 100 },
      },
      {
        slicerType: 'bambustudio',
        profilesRoot,
        model: 'h3c',
        nozzle: { diameter: 0.4, flow: 'high_flow' },
        tempDir: path.join(root, 'out'),
      },
    ),
    /maxVolumetricSpeed.*100/,
  );
});

test('Pass 4: incomplete multi-plate slices and missing requested plates fail before caching', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-plates-'));
  const make3mf = async (name, entries) => {
    const zip = new JSZip();
    for (const [k, v] of Object.entries(entries)) zip.file(k, v);
    const p = path.join(dir, name);
    await fs.writeFile(p, await zip.generateAsync({ type: 'nodebuffer' }));
    return p;
  };

  const twoPlateCfg = `<config>
    <plate id="1"><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/></model_instance></plate>
    <plate id="2"><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/></model_instance></plate>
  </config>`;

  // <plate id="1"> with attributes must still count as 2 defined & 2 occupied plates.
  const onlyPlate1 = await make3mf('only-p1.3mf', {
    'Metadata/model_settings.config': twoPlateCfg,
    'Metadata/plate_1.gcode': '; plate 1\nG1 X10 Y10 E1\n',
  });
  assert.equal(await definedPlates(onlyPlate1), 2);
  assert.deepEqual(await occupiedPlates(onlyPlate1), [1, 2]);
  await assert.rejects(assertSlicedProjectOutput(onlyPlate1, undefined, [1, 2]), /plate 2/);
  await assert.rejects(assertSlicedProjectOutput(onlyPlate1, undefined), /plate 2/);

  // Missing plate metadata must STILL reject requested plate 2 when only plate 1 exists.
  const noMetaOnlyP1 = await make3mf('no-meta-p1.3mf', {
    'Metadata/plate_1.gcode': '; plate 1\nG1 X10 Y10 E1\n',
  });
  await assert.rejects(assertSlicedProjectOutput(noMetaOnlyP1, 2), /plate 2/);

  // Zero G-code must always fail.
  const empty = await make3mf('empty.3mf', { '3D/3dmodel.model': '<model/>' });
  await assert.rejects(assertSlicedProjectOutput(empty), /Metadata\/plate_<n>\.gcode/);
});

test('Pass 4: explicit arrange:false keeps plate layout just like omitted arrange', () => {
  const input = { slicerType: 'bambustudio', is3mf: true, meshTransformed: false, plates: 2 };
  assert.equal(keepsPlateLayout({}, input), true);
  assert.equal(keepsPlateLayout({ arrange: false }, input), true);
  assert.equal(keepsPlateLayout({ arrange: true }, input), false);
  assert.equal(keepsPlateLayout({ arrange: false, orient: true }, input), false);
});

test('Pass 4: standalone process keeps curr_bed_type override across Textured, Hot, and 3D Effect plates', async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-bed-'));
  const profiles = path.join(root, 'profiles');
  for (const kind of ['machine', 'process', 'filament']) {
    await fs.mkdir(path.join(profiles, 'BBL', kind), { recursive: true });
  }
  await fs.writeFile(path.join(profiles, 'BBL', 'cli_config.json'), JSON.stringify({
    printer: { 'Bambu Lab X1 Carbon': { downward_check: { 'Bambu Lab X1 Carbon 0.4 nozzle': ['Bambu Lab X1 Carbon 0.4 nozzle'] } } },
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'machine', 'Bambu Lab X1 Carbon 0.4 nozzle.json'), JSON.stringify({
    type: 'machine', from: 'system', instantiation: 'true',
    name: 'Bambu Lab X1 Carbon 0.4 nozzle', printer_model: 'Bambu Lab X1 Carbon',
    nozzle_diameter: ['0.4'], default_nozzle_volume_type: ['Standard'],
    printable_area: ['0x0', '256x0', '256x256', '0x256'],
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'process', '0.20mm Standard @BBL X1C.json'), JSON.stringify({
    type: 'process', from: 'system', instantiation: 'true',
    name: '0.20mm Standard @BBL X1C', compatible_printers: ['Bambu Lab X1 Carbon 0.4 nozzle'],
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'filament', 'Generic PLA @BBL X1C.json'), JSON.stringify({
    type: 'filament', from: 'system', instantiation: 'true',
    name: 'Generic PLA @BBL X1C', filament_type: ['PLA'],
    compatible_printers: ['Bambu Lab X1 Carbon 0.4 nozzle'],
  }));

  const standaloneProcess = path.join(root, 'cool-standalone.json');
  await fs.writeFile(standaloneProcess, JSON.stringify({
    type: 'process', from: 'User', inherits: '', name: 'Cool Standalone',
    curr_bed_type: 'Cool Plate', layer_height: '0.2',
  }));
  const stl = path.join(root, 'part.stl');
  await fs.writeFile(stl, 'solid s\nendsolid s\n');

  const filPath = path.join(profiles, 'BBL', 'filament', 'Generic PLA @BBL X1C.json');
  const preparer = new BambuCliProfilePreparer(path.join(root, 'work'));
  const results = {};
  for (const bedType of ['textured_plate', 'hot_plate', '3d_effect_plate']) {
    const bundle = await preparer.prepare(
      stl, `out-${bedType}`, 'bambustudio', profiles,
      'Bambu Lab X1 Carbon 0.4 nozzle', standaloneProcess,
      { bedType, loadFilaments: filPath },
    );
    const processPath = bundle.settingsArg.split(';')[1];
    const parsed = JSON.parse(await fs.readFile(processPath, 'utf8'));
    results[bedType] = { curr_bed_type: parsed.curr_bed_type, processPath };
  }
  assert.equal(results.textured_plate.curr_bed_type, 'Textured PEI Plate');
  assert.equal(results.hot_plate.curr_bed_type, 'High Temp Plate');
  assert.equal(results['3d_effect_plate'].curr_bed_type, '3D Effect Plate');
  assert.equal(new Set(Object.values(results).map(r => r.processPath)).size, 3);
});

test('Pass 4: compareControls still enforces support_threshold_angle = 0 for Orca and Prusa', () => {
  const orcaDiff = compareControls(
    { enable_support: '1', support_type: 'normal(auto)', support_threshold_angle: '30' },
    false, 0, { enable_support: '1', support_threshold_angle: '0' },
  );
  assert.ok(orcaDiff.some(d => d.includes('support_threshold_angle')));

  const prusaDiff = compareControls(
    { support_material: '1', support_material_threshold: '45' },
    true, 0, { enable_support: '1', support_threshold_angle: '0' },
  );
  assert.ok(prusaDiff.some(d => d.includes('support_material_threshold')));
});

test('Pass 4: saved X1C (15,220) prime tower is recomputed per plate for H2D while valid saved coordinates survive', async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-h2d-tower-'));
  const profiles = path.join(root, 'profiles');
  for (const kind of ['machine', 'process', 'filament']) {
    await fs.mkdir(path.join(profiles, 'BBL', kind), { recursive: true });
  }
  await fs.writeFile(path.join(profiles, 'BBL', 'cli_config.json'), JSON.stringify({
    printer: { 'Bambu Lab H2D': { downward_check: { 'Bambu Lab H2D 0.4 nozzle': ['Bambu Lab H2D 0.4 nozzle'] } } },
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'machine', 'Bambu Lab H2D 0.4 nozzle.json'), JSON.stringify({
    type: 'machine', from: 'system', instantiation: 'true',
    name: 'Bambu Lab H2D 0.4 nozzle', printer_model: 'Bambu Lab H2D',
    nozzle_diameter: ['0.4', '0.4'], default_nozzle_volume_type: ['Standard', 'Standard'],
    printable_area: ['0x0', '350x0', '350x320', '0x320'],
    extruder_printable_area: ['0x0,325x0,325x320,0x320', '25x0,350x0,350x320,25x320'],
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'process', '0.20mm Standard @BBL H2D.json'), JSON.stringify({
    type: 'process', from: 'system', instantiation: 'true',
    name: '0.20mm Standard @BBL H2D', compatible_printers: ['Bambu Lab H2D 0.4 nozzle'],
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'filament', 'Generic PLA @BBL H2D.json'), JSON.stringify({
    type: 'filament', from: 'system', instantiation: 'true',
    name: 'Generic PLA @BBL H2D', filament_type: ['PLA'],
    compatible_printers: ['Bambu Lab H2D 0.4 nozzle'],
  }));

  const part = { minX: 120, maxX: 220, minY: 110, maxY: 210 };
  // Invalid single X1C saved tower (15, 220) on a 2-plate H2D job: must recompute both plates inside X >= 25.
  const recomputed = await flattenForCli({
    machineLeaf: 'Bambu Lab H2D 0.4 nozzle',
    processLeaf: '0.20mm Standard @BBL H2D',
    filamentLeaves: ['Generic PLA @BBL H2D', 'Generic PLA @BBL H2D'],
    profilesRoot: profiles,
    tempDir: path.join(root, 'out-recomputed'),
    projectTowerPosition: { wipe_tower_x: ['15'], wipe_tower_y: ['220'] },
    plateFootprints: async () => [[part], [part]],
  });
  const p = JSON.parse(await fs.readFile(recomputed.processPath, 'utf8'));
  assert.equal(p.wipe_tower_x.length, 2);
  assert.equal(p.wipe_tower_y.length, 2);
  for (const x of p.wipe_tower_x) assert.ok(Number(x) >= 40, `expected H2D tower x >= 40, got ${x}`);

  // Clear authored coordinate on plate 1 + missing plate 2: plate 1 stays 240/240, plate 2 is recomputed >= 40.
  const partial = await flattenForCli({
    machineLeaf: 'Bambu Lab H2D 0.4 nozzle',
    processLeaf: '0.20mm Standard @BBL H2D',
    filamentLeaves: ['Generic PLA @BBL H2D', 'Generic PLA @BBL H2D'],
    profilesRoot: profiles,
    tempDir: path.join(root, 'out-partial'),
    projectTowerPosition: { wipe_tower_x: ['240'], wipe_tower_y: ['240'] },
    plateFootprints: async () => [[part], [part]],
  });
  const p2 = JSON.parse(await fs.readFile(partial.processPath, 'utf8'));
  assert.equal(p2.wipe_tower_x[0], '240');
  assert.equal(p2.wipe_tower_y[0], '240');
  assert.ok(Number(p2.wipe_tower_x[1]) >= 40);

  // Saved tower colliding with a relocated H2D model ([137,187] x [122,172]) must be recomputed clear of the solid + brim.
  const relocatedPart = { minX: 137, maxX: 187, minY: 122, maxY: 172 };
  const colliding = await flattenForCli({
    machineLeaf: 'Bambu Lab H2D 0.4 nozzle',
    processLeaf: '0.20mm Standard @BBL H2D',
    filamentLeaves: ['Generic PLA @BBL H2D', 'Generic PLA @BBL H2D'],
    profilesRoot: profiles,
    tempDir: path.join(root, 'out-colliding'),
    projectTowerPosition: { wipe_tower_x: ['155'], wipe_tower_y: ['130'] },
    plateFootprints: async () => [[relocatedPart]],
  });
  const p3 = JSON.parse(await fs.readFile(colliding.processPath, 'utf8'));
  const tx = Number(p3.wipe_tower_x[0]), ty = Number(p3.wipe_tower_y[0]);
  assert.ok(tx !== 155 || ty !== 130, `expected colliding saved tower (155,130) to move, got (${tx},${ty})`);
  assert.ok(tx + 38 < relocatedPart.minX || tx - 3 > relocatedPart.maxX || ty + 38 < relocatedPart.minY || ty - 3 > relocatedPart.maxY);

  // Direct chooseClearPrimeTowerPosition on H2D must never return undefined when default x=15 is outside nozzle reach.
  const h2dMachine = {
    printable_area: ['0x0', '350x0', '350x320', '0x320'],
    extruder_printable_area: ['0x0,325x0,325x320,0x320', '25x0,350x0,350x320,25x320'],
  };
  const pos = chooseClearPrimeTowerPosition(h2dMachine, { prime_tower_width: '35' }, [part], 2);
  assert.ok(pos && pos.x >= 40, `expected explicit H2D tower x >= 40, got ${JSON.stringify(pos)}`);
});

test('Pass 4: sliceCacheKey never collides on --slice 1 vs --slice 2 when matching files exist in CWD', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-cache-scalar-'));
  const exec = await identityFixture(dir);
  const model = path.join(dir, 'part.3mf');
  await fs.writeFile(model, 'model-bytes');
  await fs.writeFile(path.join(dir, '1'), 'same-content');
  await fs.writeFile(path.join(dir, '2'), 'same-content');

  const prevCwd = process.cwd();
  process.chdir(dir);
  try {
    const k1 = await sliceCacheKey({ command: exec, args: ['--slice', '1', model], outputs: [] });
    const k2 = await sliceCacheKey({ command: exec, args: ['--slice', '2', model], outputs: [] });
    assert.ok(k1 && k2);
    assert.notEqual(k1, k2);
  } finally {
    process.chdir(prevCwd);
  }
});

test('Pass 4: generic server compiles X2D filament profiles against X2D leaf rather than falling back to A1', async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-x2d-fil-'));
  const profilesRoot = path.join(root, 'profiles');
  const filDir = path.join(profilesRoot, 'BBL', 'filament');
  await fs.mkdir(filDir, { recursive: true });
  await fs.writeFile(path.join(filDir, 'Bambu PLA Basic @BBL A1.json'), JSON.stringify({
    type: 'filament', from: 'system', instantiation: 'true',
    name: 'Bambu PLA Basic @BBL A1', filament_id: 'GFA00', filament_type: ['PLA'],
    compatible_printers: ['Bambu Lab A1 0.4 nozzle'], nozzle_temperature: ['220'],
  }));
  await fs.writeFile(path.join(filDir, 'Bambu PLA Basic @BBL X2D.json'), JSON.stringify({
    type: 'filament', from: 'system', instantiation: 'true',
    name: 'Bambu PLA Basic @BBL X2D', filament_id: 'GFA00', filament_type: ['PLA'],
    compatible_printers: ['Bambu Lab X2D 0.4 nozzle'], nozzle_temperature: ['220'],
    filament_retraction_length: ['0.4', '3.0'],
  }));

  const compiled = await compileCustomFilamentProfile(
    { name: 'My X2D PLA', material: 'PLA', filamentId: 'GFA00', settings: { nozzleTemp: 215 } },
    { slicerType: 'bambustudio', profilesRoot, model: 'x2d', nozzleDiameter: '0.4', tempDir: path.join(root, 'out') },
  );
  assert.equal(compiled.baseLeafName, 'Bambu PLA Basic @BBL X2D');
});

test('Pass 4: sliceCacheKey hashes PrusaSlicer model bytes after --no-binary-gcode when pathname stays constant', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-prusa-cache-'));
  const exec = await identityFixture(dir);
  const model = path.join(dir, 'part.stl');
  const out = path.join(dir, 'out.gcode');
  await fs.writeFile(model, 'solid a\nendsolid a\n');
  const k1 = await sliceCacheKey({ command: exec, args: ['--slice', '--output', out, '--no-binary-gcode', model], outputs: [out] });
  await fs.writeFile(model, 'solid b\nendsolid b\n');
  const k2 = await sliceCacheKey({ command: exec, args: ['--slice', '--output', out, '--no-binary-gcode', model], outputs: [out] });
  assert.ok(k1 && k2);
  assert.notEqual(k1, k2);
  const k3 = await sliceCacheKey({ command: exec, args: ['--slice', '--custom-flag', model], inputs: [model], outputs: [out] });
  await fs.writeFile(model, 'solid c\nendsolid c\n');
  const k4 = await sliceCacheKey({ command: exec, args: ['--slice', '--custom-flag', model], inputs: [model], outputs: [out] });
  assert.ok(k3 && k4);
  assert.notEqual(k3, k4);
});

test('Pass 4: occupiedPlates handles reversed XML attributes and partial skip_objects in assertSlicedProjectOutput', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-skip-plates-'));
  const srcZip = new JSZip();
  srcZip.file('Metadata/model_settings.config', '<config><plate><metadata value="1" key="plater_id"/><model_instance><metadata value="1" key="object_id"/><metadata value="11" key="identify_id"/></model_instance><model_instance><metadata value="1" key="object_id"/><metadata value="12" key="identify_id"/></model_instance></plate><plate><metadata value="2" key="plater_id"/><model_instance><metadata value="2" key="object_id"/><metadata value="21" key="identify_id"/></model_instance></plate></config>');
  const src = path.join(dir, 'src.3mf');
  await fs.writeFile(src, await srcZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(src), [1, 2]);
  assert.deepEqual(await occupiedPlates(src, '11'), [1, 2]);
  assert.deepEqual(await occupiedPlates(src, '11,12'), [2]);
  assert.deepEqual(await occupiedPlates(src, '21'), [1]);

  const partialZip = new JSZip();
  partialZip.file('Metadata/plate_1.gcode', '; plate 1\nG1 X10 Y10 E1\n');
  const partialOut = path.join(dir, 'partial.3mf');
  await fs.writeFile(partialOut, await partialZip.generateAsync({ type: 'nodebuffer' }));
  const required = await occupiedPlates(src, '11');
  await assert.rejects(assertSlicedProjectOutput(partialOut, undefined, required, '11'), /plate 2/i);
  // Skipping all objects on plate 2 allows plate-1-only output.
  const onlyPlate1 = await occupiedPlates(src, '21');
  assert.deepEqual(await assertSlicedProjectOutput(partialOut, undefined, onlyPlate1, '21'), ['Metadata/plate_1.gcode']);
});

test('Pass 4: public counterpart_filament_presets supports explicit and configured x2d and h2dpro while hardware writes remain restricted', async (t) => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-x2d-handler-'));
  const profiles = path.join(dir, 'BambuStudio.app', 'Contents', 'Resources', 'profiles');
  const filDir = path.join(profiles, 'BBL', 'filament');
  const bin = path.join(dir, 'BambuStudio.app', 'Contents', 'MacOS', 'BambuStudio');
  await fs.mkdir(filDir, { recursive: true });
  await fs.mkdir(path.dirname(bin), { recursive: true });
  await fs.writeFile(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(path.join(filDir, 'Bambu PLA Basic @BBL X2D.json'), JSON.stringify({
    type: 'filament', from: 'system', instantiation: 'true',
    name: 'Bambu PLA Basic @BBL X2D', filament_id: 'GFA00', filament_type: ['PLA'],
    compatible_printers: ['Bambu Lab X2D 0.4 nozzle'], nozzle_temperature: ['220'],
  }));
  await fs.writeFile(path.join(filDir, 'Bambu PLA Basic @BBL H2D Pro.json'), JSON.stringify({
    type: 'filament', from: 'system', instantiation: 'true',
    name: 'Bambu PLA Basic @BBL H2D Pro', filament_id: 'GFA00', filament_type: ['PLA'],
    compatible_printers: ['Bambu Lab H2D Pro 0.4 nozzle'], nozzle_temperature: ['220'],
  }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, 'dist/index.js')],
    env: {
      ...process.env,
      PRINTER_TYPE: 'bambu',
      BAMBU_MODEL: 'x2d',
      SLICER_TYPE: 'bambustudio',
      SLICER_PATH: bin,
      BAMBU_PROFILES_ROOT: profiles,
      TEMP_DIR: path.join(dir, 'temp'),
      PRINTER_HOST: '127.0.0.1',
      BAMBU_SERIAL: '20P00A000000000',
      BAMBU_TOKEN: '12345678',
    },
  });
  const client = new Client({ name: 'pass4-x2d-presets', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));

  const listed = await client.listTools();
  const presetTool = listed.tools.find(tool => tool.name === 'counterpart_filament_presets');
  assert.ok(presetTool?.inputSchema?.properties?.bambu_model?.enum?.includes('x2d'));
  assert.ok(presetTool?.inputSchema?.properties?.bambu_model?.enum?.includes('h2dpro'));

  // Configured BAMBU_MODEL=x2d works without passing bambu_model.
  const configuredReply = await client.callTool({ name: 'counterpart_filament_presets', arguments: { material: 'PLA' } });
  assert.ok(!configuredReply.isError, JSON.stringify(configuredReply));
  assert.ok(configuredReply.structuredContent?.presets?.some(p => p.displayName === 'Bambu PLA Basic'));

  // Explicit h2dpro works too.
  const h2dProReply = await client.callTool({ name: 'counterpart_filament_presets', arguments: { bambu_model: 'h2dpro', material: 'PLA' } });
  assert.ok(!h2dProReply.isError, JSON.stringify(h2dProReply));
  assert.ok(h2dProReply.structuredContent?.presets?.some(p => p.displayName === 'Bambu PLA Basic'));

  // Hardware write tool still refuses X2D serial / unsupported model.
  const writeReply = await client.callTool({ name: 'set_ams_slot', arguments: { slot: 0, material: 'PLA', color: '#FFFFFF' } });
  assert.ok(writeReply.isError);
});

test('Pass 4: profileJsonFiles skips an unreadable subdirectory without discarding readable siblings', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('requires non-root POSIX permissions');
    return;
  }
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-eacces-'));
  const okFile = path.join(dir, 'good.json');
  const blocked = path.join(dir, 'locked');
  await fs.writeFile(okFile, '{"name":"good"}');
  await fs.mkdir(blocked);
  await fs.writeFile(path.join(blocked, 'hidden.json'), '{"name":"hidden"}');
  await fs.chmod(blocked, 0o000);
  try {
    const found = profileJsonFiles(dir);
    assert.deepEqual(found, [okFile]);
  } finally {
    await fs.chmod(blocked, 0o755);
  }
});

test('Pass 4: occupiedPlates matches skip_objects by identify_id only and respects per-copy build item printable="0"', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-skip-printable-'));
  const overlapZip = new JSZip();
  overlapZip.file('3D/3dmodel.model', '<model unit="millimeter"><resources><object id="1" type="model"/><object id="2" type="model"/></resources><build><item objectid="1" printable="1"/><item objectid="2" printable="1"/></build></model>');
  overlapZip.file('Metadata/model_settings.config', '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="2"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
  const overlapPath = path.join(dir, 'overlap.3mf');
  await fs.writeFile(overlapPath, await overlapZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(overlapPath, '2'), [2]);

  const copyZip = new JSZip();
  copyZip.file('3D/3dmodel.model', '<model unit="millimeter"><resources><object id="1" type="model"/></resources><build><item objectid="1" printable="1"/><item objectid="1" printable="0"/></build></model>');
  copyZip.file('Metadata/model_settings.config', '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="11"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="1"/><metadata key="identify_id" value="12"/></model_instance></plate></config>');
  const copyPath = path.join(dir, 'copy-unprintable.3mf');
  await fs.writeFile(copyPath, await copyZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(copyPath), [1]);
});

test('Pass 4: colliding saved tower emits explicit default override on P1S and fitPlatesToBed updates explicit plate_origin_x/y', async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-tower-origin-'));
  const profiles = path.join(root, 'profiles');
  for (const kind of ['machine', 'process', 'filament']) {
    await fs.mkdir(path.join(profiles, 'BBL', kind), { recursive: true });
  }
  await fs.writeFile(path.join(profiles, 'BBL', 'cli_config.json'), JSON.stringify({
    printer: { 'Bambu Lab P1S': { downward_check: { 'Bambu Lab P1S 0.4 nozzle': ['Bambu Lab P1S 0.4 nozzle'] } } },
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'machine', 'Bambu Lab P1S 0.4 nozzle.json'), JSON.stringify({
    type: 'machine', from: 'system', instantiation: 'true',
    name: 'Bambu Lab P1S 0.4 nozzle', printer_model: 'Bambu Lab P1S',
    nozzle_diameter: ['0.4'], default_nozzle_volume_type: ['Standard'],
    printable_area: ['0x0', '256x0', '256x256', '0x256'],
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'process', '0.20mm Standard @BBL X1C.json'), JSON.stringify({
    type: 'process', from: 'system', instantiation: 'true',
    name: '0.20mm Standard @BBL X1C', compatible_printers: ['Bambu Lab P1S 0.4 nozzle'],
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'filament', 'Generic PLA @BBL X1C.json'), JSON.stringify({
    type: 'filament', from: 'system', instantiation: 'true',
    name: 'Generic PLA @BBL X1C', filament_type: ['PLA'],
    compatible_printers: ['Bambu Lab P1S 0.4 nozzle'],
  }));

  const centered = { minX: 90, maxX: 166, minY: 100, maxY: 156 };
  const flat = await flattenForCli({
    machineLeaf: 'Bambu Lab P1S 0.4 nozzle',
    processLeaf: '0.20mm Standard @BBL X1C',
    filamentLeaves: ['Generic PLA @BBL X1C', 'Generic PLA @BBL X1C'],
    profilesRoot: profiles,
    tempDir: path.join(root, 'p1s-out'),
    projectTowerPosition: { wipe_tower_x: ['110'], wipe_tower_y: ['110'] },
    plateFootprints: async () => [[centered]],
  });
  const proc = JSON.parse(await fs.readFile(flat.processPath, 'utf8'));
  assert.deepEqual(proc.wipe_tower_x, ['15']);
  assert.deepEqual(proc.wipe_tower_y, ['220']);

  const zip = new JSZip();
  const box = (id) => `<object id="${id}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="20" y="20" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="10"/><vertex x="20" y="0" z="10"/><vertex x="20" y="20" z="10"/><vertex x="0" y="20" z="10"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="4" v2="5" v3="6"/></triangles></mesh></object>`;
  zip.file('3D/3dmodel.model', `<model unit="millimeter"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 118 118 0"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 425.2 118 0"/></build></model>`);
  zip.file('Metadata/model_settings.config', '<config><plate><metadata key="plater_id" value="1"/><metadata key="plate_origin_x" value="0"/><metadata key="plate_origin_y" value="0"/><model_instance><metadata key="object_id" value="1"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><metadata key="plate_origin_x" value="307.2"/><metadata key="plate_origin_y" value="0"/><model_instance><metadata key="object_id" value="2"/></model_instance></plate></config>');
  zip.file('Metadata/project_settings.config', JSON.stringify({ printable_area: ['0x0', '256x0', '256x256', '0x256'] }));
  const src = path.join(root, 'explicit-origin.3mf');
  await fs.writeFile(src, await zip.generateAsync({ type: 'nodebuffer' }));
  const a1mBed = ['0x0', '180x0', '180x180', '0x180'];
  const moved = await fitPlatesToBed(src, a1mBed, root);
  const movedCfg = await (await JSZip.loadAsync(await fs.readFile(moved))).file('Metadata/model_settings.config').async('string');
  assert.match(movedCfg, /key="plate_origin_x" value="216"/);
  const fps = await fittedPlateFootprints(src, undefined, a1mBed, root, true);
  assert.equal(fps.length, 2);
  assert.deepEqual(fps[1][0], { minX: 80, maxX: 100, minY: 80, maxY: 100 });
});

test('Pass 4: listModelPlates parses reversed XML attributes on multi-plate projects', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-list-plates-'));
  const zip = new JSZip();
  zip.file('3D/3dmodel.model', '<model unit="millimeter"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object><object id="2" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/><item objectid="2"/></build></model>');
  zip.file('Metadata/model_settings.config', '<config><object id="1"><metadata value="Base" key="name"/></object><object id="2"><metadata value="Lid" key="name"/></object><plate><metadata value="1" key="plater_id"/><metadata value="Plate One" key="plater_name"/><model_instance><metadata value="1" key="object_id"/><metadata value="0" key="instance_id"/><metadata value="11" key="identify_id"/></model_instance></plate><plate><metadata value="2" key="plater_id"/><metadata value="Plate Two" key="plater_name"/><model_instance><metadata value="2" key="object_id"/><metadata value="0" key="instance_id"/><metadata value="21" key="identify_id"/></model_instance></plate></config>');
  const file = path.join(dir, 'reversed.3mf');
  await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
  const listed = await listModelPlates(file);
  assert.equal(listed.plate_count, 2);
  assert.equal(listed.plates[0].name, 'Plate One');
  assert.deepEqual(listed.plates[0].instances, [{ identify_id: 11, name: 'Base' }]);
  assert.equal(listed.plates[1].name, 'Plate Two');
  assert.deepEqual(listed.plates[1].instances, [{ identify_id: 21, name: 'Lid' }]);
});

test('Pass 4: XML comments, paired metadata tags, partial plate_origin axes, process-only towers, and > in XML names all work cleanly', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-xml-edges-'));
  const box = (id) => `<object id="${id}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="20" y="20" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="10"/><vertex x="20" y="0" z="10"/><vertex x="20" y="20" z="10"/><vertex x="0" y="20" z="10"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="4" v2="5" v3="6"/></triangles></mesh></object>`;

  // 1. Commented-out printable="0" item must NOT hide plate 2 from occupiedPlates.
  const commentZip = new JSZip();
  commentZip.file('3D/3dmodel.model', `<model unit="millimeter"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" printable="1"/><!-- <item objectid="2" printable="0"/> --><item objectid="2" printable="1"/></build></model>`);
  commentZip.file('Metadata/model_settings.config', '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
  const commentPath = path.join(dir, 'comment.3mf');
  await fs.writeFile(commentPath, await commentZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(commentPath), [1, 2]);

  // 2. Paired <metadata ...></metadata> tags stay well-formed after fitPlatesToBed, and declaring only plate_origin_y preserves implicit X origin!
  const pairedZip = new JSZip();
  pairedZip.file('3D/3dmodel.model', `<model unit="millimeter"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 118 118 0"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 425.2 118 0"/></build></model>`);
  pairedZip.file('Metadata/model_settings.config', '<config><plate><metadata key="plater_id" value="1"></metadata><metadata key="plate_origin_y" value="0"></metadata><model_instance><metadata key="object_id" value="1"/></model_instance></plate><plate><metadata key="plater_id" value="2"></metadata><metadata key="plate_origin_y" value="0"></metadata><model_instance><metadata key="object_id" value="2"/></model_instance></plate></config>');
  pairedZip.file('Metadata/project_settings.config', JSON.stringify({ printable_area: ['0x0', '256x0', '256x256', '0x256'], wipe_tower_x: ['110', '110'], wipe_tower_y: ['110', '110'] }));
  const pairedPath = path.join(dir, 'paired.3mf');
  await fs.writeFile(pairedPath, await pairedZip.generateAsync({ type: 'nodebuffer' }));
  const moved = await fitPlatesToBed(pairedPath, ['0x0', '180x0', '180x180', '0x180'], dir);
  const movedZip = await JSZip.loadAsync(await fs.readFile(moved));
  const movedModel = await movedZip.file('3D/3dmodel.model').async('string');
  const xs = [...movedModel.matchAll(/transform="([^"]*)"/g)].map(m => Number(m[1].split(' ')[9]));
  assert.deepEqual(xs, [80, 296]);
  const movedCfg = await movedZip.file('Metadata/model_settings.config').async('string');
  assert.ok(!movedCfg.includes('/><\/metadata>'), `malformed paired metadata tag: ${movedCfg}`);
  assert.match(movedCfg, /<metadata key="plate_origin_y" value="0"><\/metadata>/);

  // 3. Process-only project_settings.config (no filament arrays) still exposes embedded wipe_tower_x/y via readProjectTowerPosition.
  assert.deepEqual(await readProjectTowerPosition(pairedPath), { wipe_tower_x: ['110', '110'], wipe_tower_y: ['110', '110'] });

  // 4. Names containing '>' and single-quoted object IDs survive listModelPlates + filament discovery.
  const gtZip = new JSZip();
  gtZip.file('3D/3dmodel.model', `<model unit="millimeter"><resources>${box(1)}</resources><build><item objectid="1"/></build></model>`);
  gtZip.file('Metadata/model_settings.config', `<config><object id='1'><metadata key="name" value="Lid > 30 mm"/><metadata key="extruder" value="2"/></object><plate><metadata key="plater_id" value="1"/><metadata key="plater_name" value="Parts > 30 mm"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="7"/></model_instance></plate></config>`);
  gtZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PETG'] }));
  const gtPath = path.join(dir, 'gt-names.3mf');
  await fs.writeFile(gtPath, await gtZip.generateAsync({ type: 'nodebuffer' }));
  const gtListed = await listModelPlates(gtPath);
  assert.equal(gtListed.plates[0].name, 'Parts > 30 mm');
  assert.deepEqual(gtListed.plates[0].instances, [{ identify_id: 7, name: 'Lid > 30 mm' }]);
  assert.deepEqual(gtListed.plates[0].filaments.map(f => f.index), [2]);
});

test('Pass 4: lexical XML scanner handles self-closing sibling parts, trailing commented build, single-quoted model ids, commented </plate>, and skipped objects with > in name', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-xml-lex-'));
  const box = (id, q = '"') => `<object id=${q}${id}${q} type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="20" y="20" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="10"/><vertex x="20" y="0" z="10"/><vertex x="20" y="20" z="10"/><vertex x="0" y="20" z="10"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="4" v2="5" v3="6"/></triangles></mesh></object>`;

  // 1. Self-closing <part/> followed by paired <part>...</part> must keep both parts (filaments [1, 2]).
  const partZip = new JSZip();
  partZip.file('3D/3dmodel.model', `<model unit="millimeter"><resources><object id="1" type="model"><components><component objectid="2"/><component objectid="3"/></components></object>${box(2)}${box(3)}</resources><build><item objectid="1"/></build></model>`);
  partZip.file('Metadata/model_settings.config', '<config><object id="1"><metadata key="name" value="TwoPart"/><metadata key="extruder" value="1"/><part id="2" subtype="normal_part"/><part id="3" subtype="normal_part"><metadata key="extruder" value="2"/></part></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="11"/></model_instance></plate></config>');
  partZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PETG'] }));
  const partPath = path.join(dir, 'self-close-part.3mf');
  await fs.writeFile(partPath, await partZip.generateAsync({ type: 'nodebuffer' }));
  const partListed = await listModelPlates(partPath);
  assert.deepEqual(partListed.plates[0].filaments.map(f => f.index), [1, 2]);

  // 2. Commented <build> after real <build> + single-quoted object/item ids + commented <item>:
  //    both occupiedPlates AND listModelPlates must see plate 1 & plate 2 with their filaments!
  const buildCommentZip = new JSZip();
  buildCommentZip.file('3D/3dmodel.model', `<model unit="millimeter"><resources>${box(1, "'")}${box(2, "'")}</resources><build><item objectid='1' printable='1'/><!-- <item objectid='2' printable='0'/> --><item objectid='2' printable='1'/></build><!-- <build><item objectid="2" printable="0"/></build> --></model>`);
  buildCommentZip.file('Metadata/model_settings.config', '<config><object id="1"><metadata key="name" value="One"/><metadata key="extruder" value="1"/></object><object id="2"><metadata key="name" value="Two"/><metadata key="extruder" value="2"/></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="11"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="21"/></model_instance></plate></config>');
  buildCommentZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PETG'] }));
  const buildCommentPath = path.join(dir, 'build-comment.3mf');
  await fs.writeFile(buildCommentPath, await buildCommentZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(buildCommentPath), [1, 2]);
  const bcListed = await listModelPlates(buildCommentPath);
  assert.deepEqual(bcListed.plates[0].filaments.map(f => f.index), [1]);
  assert.deepEqual(bcListed.plates[1].filaments.map(f => f.index), [2]);

  // 3. <!-- </plate> --> inside plate 2 before plate_origin_x must NOT stop relocation from updating 307.2 -> 216.
  const commentCloseZip = new JSZip();
  commentCloseZip.file('3D/3dmodel.model', `<model unit="millimeter"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 118 118 0"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 425.2 118 0"/></build></model>`);
  commentCloseZip.file('Metadata/model_settings.config', '<config><plate><metadata key="plater_id" value="1"/><metadata key="plate_origin_x" value="0"/><model_instance><metadata key="object_id" value="1"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><!-- </plate> --><metadata key="plate_origin_x" value="307.2"/><metadata key="plate_origin_y" value="0"/><model_instance><metadata key="object_id" value="2"/></model_instance></plate></config>');
  commentCloseZip.file('Metadata/project_settings.config', JSON.stringify({ printable_area: ['0x0', '256x0', '256x256', '0x256'] }));
  const ccPath = path.join(dir, 'comment-close-plate.3mf');
  await fs.writeFile(ccPath, await commentCloseZip.generateAsync({ type: 'nodebuffer' }));
  const a1mBed = ['0x0', '180x0', '180x180', '0x180'];
  const ccMoved = await fitPlatesToBed(ccPath, a1mBed, dir);
  const ccCfg = await (await JSZip.loadAsync(await fs.readFile(ccMoved))).file('Metadata/model_settings.config').async('string');
  assert.match(ccCfg, /key="plate_origin_x" value="216"/);
  const ccFps = await fittedPlateFootprints(ccPath, undefined, a1mBed, dir, true);
  assert.deepEqual(ccFps[1][0], { minX: 80, maxX: 100, minY: 80, maxY: 100 });

  // 4. <object name="Lid > 30 mm" skipped="true"/> and skipped='true' must NOT be counted as active objects.
  const sliceZip = new JSZip();
  sliceZip.file('Metadata/plate_1.gcode', '; nozzle_diameter = 0.4\n; layer_height = 0.2\n; filament_type = PLA\n; LAYER:0\n; Z:0.2\n; TYPE:Outer wall\nG1 X10 Y10 E0\nG1 X20 Y10 E1\n');
  sliceZip.file('Metadata/slice_info.config', `<config><plate><metadata key="index" value="1"/><metadata key="label_object_enabled" value="true"/><object name="Base" skipped="false"/><object name="Lid > 30 mm" skipped="true"/><object name="Cap" skipped='true'/></plate></config>`);
  const slicePath = path.join(dir, 'slice-skip.3mf');
  await fs.writeFile(slicePath, await sliceZip.generateAsync({ type: 'nodebuffer' }));
  const report = await analyzeSlicedArtifact(slicePath, { plateIndex: 0 });
  assert.equal(report.objects.count, 1);
  assert.equal(report.objects.skip_object_ready, false);
});

test('Pass 4: lexical buffer scan, exact-over-namespaced attrs, paint_color whitespace, commented geometry, DTD subsets, and O(n) part parsing', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-xml-round6-'));
  const box = (id) => `<object id="${id}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="20" y="20" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="10"/><vertex x="20" y="0" z="10"/><vertex x="20" y="20" z="10"/><vertex x="0" y="20" z="10"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="4" v2="5" v3="6"/></triangles></mesh></object>`;

  // 1. P1: Commented </resources><build><item objectid="2" printable="0"/></build> must NOT suppress plate 2.
  const commentedResourcesZip = new JSZip();
  commentedResourcesZip.file(
    '3D/3dmodel.model',
    `<model unit="millimeter"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" printable="1"/><item objectid="2" printable="1"/></build><!-- </resources><build><item objectid="2" printable="0"/></build> --></model>`,
  );
  commentedResourcesZip.file(
    'Metadata/model_settings.config',
    '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/></model_instance></plate></config>',
  );
  const crPath = path.join(dir, 'commented-resources.3mf');
  await fs.writeFile(crPath, await commentedResourcesZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(crPath), [1, 2]);

  // 2. P1: Namespaced attributes (e:transform, ext:skipped) must NOT override exact attributes or trigger skip_object_ready.
  const nsZip = new JSZip();
  nsZip.file(
    '3D/3dmodel.model',
    `<model unit="millimeter"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" e:transform="extra" transform="1 0 0 0 1 0 0 0 1 118 118 0"/><item objectid="2" e:transform="extra" transform="1 0 0 0 1 0 0 0 1 425.2 118 0"/></build></model>`,
  );
  nsZip.file(
    'Metadata/model_settings.config',
    '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/></model_instance></plate></config>',
  );
  nsZip.file('Metadata/project_settings.config', JSON.stringify({ printable_area: ['0x0', '256x0', '256x256', '0x256'] }));
  const nsPath = path.join(dir, 'ns-transform.3mf');
  await fs.writeFile(nsPath, await nsZip.generateAsync({ type: 'nodebuffer' }));
  const a1mBed = ['0x0', '180x0', '180x180', '0x180'];
  const nsMoved = await fitPlatesToBed(nsPath, a1mBed, dir);
  const nsModel = await (await JSZip.loadAsync(await fs.readFile(nsMoved))).file('3D/3dmodel.model').async('string');
  assert.match(nsModel, /e:transform="extra" transform="1 0 0 0 1 0 0 0 1 80 80 0"/);
  assert.match(nsModel, /e:transform="extra" transform="1 0 0 0 1 0 0 0 1 296 80 0"/);
  const nsFps = await fittedPlateFootprints(nsPath, undefined, a1mBed, dir, true);
  assert.deepEqual(nsFps[0][0], { minX: 80, maxX: 100, minY: 80, maxY: 100 });
  assert.deepEqual(nsFps[1][0], { minX: 80, maxX: 100, minY: 80, maxY: 100 });

  const nsSliceZip = new JSZip();
  nsSliceZip.file('Metadata/plate_1.gcode', '; nozzle_diameter = 0.4\n; layer_height = 0.2\n; filament_type = PLA\n; LAYER:0\n; Z:0.2\n; TYPE:Outer wall\nG1 X10 Y10 E0\nG1 X20 Y10 E1\n');
  nsSliceZip.file('Metadata/slice_info.config', `<config><plate><metadata key="index" value="1"/><metadata key="label_object_enabled" value="true"/><object name="Base" skipped="false"/><object name="Lid" ext:skipped="false" skipped="true"/></plate></config>`);
  const nsSlicePath = path.join(dir, 'ns-slice-skip.3mf');
  await fs.writeFile(nsSlicePath, await nsSliceZip.generateAsync({ type: 'nodebuffer' }));
  const nsReport = await analyzeSlicedArtifact(nsSlicePath, { plateIndex: 0 });
  assert.equal(nsReport.objects.count, 1);
  assert.equal(nsReport.objects.skip_object_ready, false);

  // 3. P2: Valid XML whitespace before '=' in paint_color (double space and tab) keeps painted filaments [1, 2].
  for (const [label, paintAttr] of [['spaces', "paint_color  ='8'"], ['tab', "paint_color\t='8'"]]) {
    const paintZip = new JSZip();
    paintZip.file(
      '3D/3dmodel.model',
      `<model unit="millimeter" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"><resources><object id="1" type="model"><components><component p:path="/3D/Objects/object_1.model" objectid="1"/></components></object></resources><build><item objectid="1"/></build></model>`,
    );
    paintZip.file(
      '3D/Objects/object_1.model',
      `<model unit="millimeter"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3" ${paintAttr}/></triangles></mesh></object></resources></model>`,
    );
    paintZip.file('Metadata/model_settings.config', '<config><object id="1"><metadata key="name" value="Painted"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"/></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
    paintZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
    const paintPath = path.join(dir, `paint-${label}.3mf`);
    await fs.writeFile(paintPath, await paintZip.generateAsync({ type: 'nodebuffer' }));
    const paintListed = await listModelPlates(paintPath);
    assert.deepEqual(paintListed.plates[0].filaments.map(f => f.index), [1, 2], `paint_color whitespace (${label})`);
    assert.equal(paintListed.plates[0].filaments_complete, true);
  }

  // 4. P2: Commented-only <item> in 3D/3dmodel.model must NOT count as printable model geometry.
  const commentGeomZip = new JSZip();
  commentGeomZip.file('3D/3dmodel.model', `<model unit="millimeter"><resources>${box(1)}</resources><build><!-- <item objectid="1"/> --></build></model>`);
  commentGeomZip.file('Metadata/model_settings.config', '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/></model_instance></plate></config>');
  const cgPath = path.join(dir, 'commented-geom.3mf');
  await fs.writeFile(cgPath, await commentGeomZip.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(listModelPlates(cgPath), /no model or printable plate/i);

  // 5. P3: DTD internal subset entity containing <plate> markup must NOT create a phantom occupied plate.
  const dtdZip = new JSZip();
  dtdZip.file('3D/3dmodel.model', `<model unit="millimeter"><resources>${box(1)}</resources><build><item objectid="1"/></build></model>`);
  dtdZip.file(
    'Metadata/model_settings.config',
    `<?xml version="1.0"?><!DOCTYPE config [ <!ENTITY phantom "<plate><metadata key='plater_id' value='9'/><model_instance><metadata key='object_id' value='1'/></model_instance></plate>"> ]><config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate></config>`,
  );
  const dtdPath = path.join(dir, 'dtd-entity.3mf');
  await fs.writeFile(dtdPath, await dtdZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(dtdPath), [1]);
  assert.equal((await listModelPlates(dtdPath)).plate_count, 1);

  // 6. P2 (Standards): O(n) readModelObjects scaling — 4,000 parts must complete fast without quadratic blowup.
  const manyParts = Array.from({ length: 4000 }, (_, i) => `<part id="${i + 2}" subtype="normal_part"><metadata key="name" value="P${i}"/></part>`).join('');
  const manyXml = `<config><object id="1"><metadata key="name" value="Big"/>${manyParts}<metadata key="extruder" value="2"/></object></config>`;
  const t0 = performance.now();
  const parsed = readModelObjects(manyXml);
  const elapsedMs = performance.now() - t0;
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].parts.length, 4000);
  assert.equal(parsed[0].name, 'Big');
  assert.equal(parsed[0].settings.get('extruder'), '2');
  assert.ok(elapsedMs < 250, `readModelObjects took ${elapsedMs.toFixed(1)}ms on 4,000 parts (expected linear O(n))`);
});

test('Pass 4: saxes XML parser handles Unicode-prefixed attrs, foreign ext:build subtrees, >128 MiB streaming across 1 MiB tag splits, long metadata before BambuStudio:3mfVersion, and xmlns:path declarations', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-saxes-r7-'));
  const box = (id) => `<object id="${id}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="20" y="20" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="10"/><vertex x="20" y="0" z="10"/><vertex x="20" y="20" z="10"/><vertex x="0" y="20" z="10"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="4" v2="5" v3="6"/></triangles></mesh></object>`;
  const twoPlateCfg = '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/></model_instance></plate></config>';

  // 1. P1: Unicode-prefixed attribute ext:éprintable="0" must NOT shadow exact printable="1" (or ext:étransform shadow transform).
  const unicodeZip = new JSZip();
  unicodeZip.file(
    '3D/3dmodel.model',
    `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:ext="urn:ext"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" printable="1" transform="1 0 0 0 1 0 0 0 1 118 118 0"/><item objectid="2" ext:éprintable="0" printable="1" ext:étransform="bad" transform="1 0 0 0 1 0 0 0 1 425.2 118 0"/></build></model>`,
  );
  unicodeZip.file('Metadata/model_settings.config', twoPlateCfg);
  unicodeZip.file('Metadata/project_settings.config', JSON.stringify({ printable_area: ['0x0', '256x0', '256x256', '0x256'] }));
  const unicodePath = path.join(dir, 'unicode-attr.3mf');
  await fs.writeFile(unicodePath, await unicodeZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(unicodePath), [1, 2]);
  const a1mBed = ['0x0', '180x0', '180x180', '0x180'];
  const uMoved = await fitPlatesToBed(unicodePath, a1mBed, dir);
  const uModel = await (await JSZip.loadAsync(await fs.readFile(uMoved))).file('3D/3dmodel.model').async('string');
  assert.match(uModel, /ext:étransform="bad" transform="1 0 0 0 1 0 0 0 1 296 80 0"/);

  // 2. P1: Foreign extension <ext:extra><ext:build><ext:item objectid="2" printable="0"/></ext:build></ext:extra> must NOT override the real core <build>.
  const extBuildZip = new JSZip();
  extBuildZip.file(
    '3D/3dmodel.model',
    `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:ext="urn:ext"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" printable="1"/><item objectid="2" printable="1"/></build><ext:extra><ext:build><ext:item objectid="2" printable="0"/></ext:build></ext:extra></model>`,
  );
  extBuildZip.file('Metadata/model_settings.config', twoPlateCfg);
  const extBuildPath = path.join(dir, 'ext-build.3mf');
  await fs.writeFile(extBuildPath, await extBuildZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(extBuildPath), [1, 2]);

  // 3. P2: >128 MiB model with a <triangle> split mid-tag (<tria) at the 1 MiB boundary keeps build_items and filaments intact.
  const prefix = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles>`;
  const suffix = `</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
  const tri = `<triangle v1="0" v2="1" v3="2"/>`;
  // Pad cleanly with whitespace so `<tria` lands right across the 1 MiB (1048576 byte) boundary, and total exceeds 128 MiB.
  const padToSplit = 1024 * 1024 - prefix.length - 5; // leaves 5 bytes for `<tria` right before byte 1048576
  assert.ok(padToSplit > 0);
  const firstPart = Buffer.from(prefix + ' '.repeat(padToSplit) + tri, 'utf8');
  assert.equal(firstPart.subarray(1024 * 1024 - 5, 1024 * 1024).toString('utf8'), '<tria');
  const filler = Buffer.alloc(128 * 1024 * 1024, 0x20); // 128 MiB whitespace inside <triangles>
  const hugeModelBuf = Buffer.concat([firstPart, filler, Buffer.from(suffix, 'utf8')]);
  assert.ok(hugeModelBuf.length > 128 * 1024 * 1024);
  const fakeArchive = {
    names: () => ['3D/3dmodel.model'],
    has: (name) => name === '3D/3dmodel.model',
    sizeOf: (name) => (name === '3D/3dmodel.model' ? hugeModelBuf.length : undefined),
    read: async (name) => (name === '3D/3dmodel.model' ? hugeModelBuf : undefined),
  };
  const hugeListed = await listModelPlates('synthetic-huge.3mf', { archive: fakeArchive });
  assert.equal(hugeListed.plate_count, 1);
  assert.deepEqual(hugeListed.plates[0].build_items, [0]);
  assert.deepEqual(hugeListed.plates[0].filaments.map(f => f.index), [1]);

  // 4. P2: A 65,536-char Description metadata before BambuStudio:3mfVersion still recognizes the file as a Studio project.
  const longDescZip = new JSZip();
  longDescZip.file(
    '3D/3dmodel.model',
    `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Description">${'A'.repeat(65536)}</metadata><metadata name="BambuStudio:3mfVersion">1.2.3</metadata><resources>${box(1)}</resources><build><item objectid="1"/></build></model>`,
  );
  longDescZip.file(
    'Metadata/model_settings.config',
    '<config><object id="1"><metadata key="name" value="Body"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="extruder" value="2"/></part></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate></config>',
  );
  longDescZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
  const longDescPath = path.join(dir, 'long-desc.3mf');
  await fs.writeFile(longDescPath, await longDescZip.generateAsync({ type: 'nodebuffer' }));
  const longDescListed = await listModelPlates(longDescPath);
  assert.deepEqual(longDescListed.plates[0].filaments.map(f => f.index), [1]);

  // 5. P2: xmlns:path="urn:decorative" before p:path="/3D/Objects/object_1.model" must resolve the 3MF Production namespace path.
  const xmlnsPathZip = new JSZip();
  xmlnsPathZip.file(
    '3D/3dmodel.model',
    `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"><resources><object id="1" type="model"><components><component xmlns:path="urn:decorative" p:path="/3D/Objects/object_1.model" objectid="2"/></components></object></resources><build><item objectid="1"/></build></model>`,
  );
  xmlnsPathZip.file(
    '3D/Objects/object_1.model',
    `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="2" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3" paint_color="8"/></triangles></mesh></object></resources></model>`,
  );
  xmlnsPathZip.file('Metadata/model_settings.config', '<config><object id="1"><metadata key="name" value="Painted"/><metadata key="extruder" value="1"/><part id="2" subtype="normal_part"/></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
  xmlnsPathZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
  const xmlnsPathFile = path.join(dir, 'xmlns-path.3mf');
  await fs.writeFile(xmlnsPathFile, await xmlnsPathZip.generateAsync({ type: 'nodebuffer' }));
  const xmlnsListed = await listModelPlates(xmlnsPathFile);
  assert.deepEqual(xmlnsListed.plates[0].filaments.map(f => f.index), [1, 2]);
  assert.equal(xmlnsListed.plates[0].filaments_complete, true);
});

test('Pass 4: root namespace reset guard, oversized painted root mesh fallback, entity-encoded Studio metadata, declared xmlns:p="p", and bounded nesting depth', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-saxes-r8-'));
  const box = (id) => `<object id="${id}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="20" y="20" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="10"/><vertex x="20" y="0" z="10"/><vertex x="20" y="20" z="10"/><vertex x="0" y="20" z="10"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="4" v2="5" v3="6"/></triangles></mesh></object>`;
  const twoPlateCfg = '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/></model_instance></plate></config>';

  // 1. P1: <build xmlns=""> namespace reset inside a namespaced 3MF must NOT override the real core <build>.
  const nsResetZip = new JSZip();
  nsResetZip.file(
    '3D/3dmodel.model',
    `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${box(1)}${box(2)}</resources><build><item objectid="1" printable="1"/><item objectid="2" printable="1"/></build><build xmlns=""><item objectid="2" printable="0"/></build></model>`,
  );
  nsResetZip.file('Metadata/model_settings.config', twoPlateCfg);
  const nsResetPath = path.join(dir, 'ns-reset.3mf');
  await fs.writeFile(nsResetPath, await nsResetZip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(await occupiedPlates(nsResetPath), [1, 2]);

  // 2. P2: Oversized (>128 MiB) painted root mesh applies unread-mesh fallback under default budget ([1,2], complete:false)
  //    and reads exact painted filaments under raised budget ([1,2], complete:true).
  const prefix = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/><vertex x="0" y="0" z="1"/></vertices><triangles>`;
  const suffix = `<triangle v1="0" v2="1" v3="3" paint_color="8"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
  const tri = `<triangle v1="0" v2="1" v3="2"/>`;
  const padToSplit = 1024 * 1024 - prefix.length - 5;
  const firstPart = Buffer.from(prefix + ' '.repeat(padToSplit) + tri, 'utf8');
  const filler = Buffer.alloc(128 * 1024 * 1024, 0x20);
  const hugePaintedBuf = Buffer.concat([firstPart, filler, Buffer.from(suffix, 'utf8')]);
  const projJsonBuf = Buffer.from(JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
  const hugeArchive = {
    names: () => ['3D/3dmodel.model', 'Metadata/project_settings.config'],
    has: (name) => name === '3D/3dmodel.model' || name === 'Metadata/project_settings.config',
    sizeOf: (name) => (name === '3D/3dmodel.model' ? hugePaintedBuf.length : name === 'Metadata/project_settings.config' ? projJsonBuf.length : undefined),
    read: async (name) => (name === '3D/3dmodel.model' ? hugePaintedBuf : name === 'Metadata/project_settings.config' ? projJsonBuf : undefined),
  };
  const defListed = await listModelPlates('huge-painted.3mf', { archive: hugeArchive });
  assert.deepEqual(defListed.plates[0].build_items, [0]);
  assert.deepEqual(defListed.plates[0].filaments.map(f => f.index), [1, 2]);
  assert.equal(defListed.plates[0].filaments_complete, false);
  const fullListed = await listModelPlates('huge-painted.3mf', {
    archive: hugeArchive,
    paintLimits: { meshBytes: 256 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 },
  });
  assert.deepEqual(fullListed.plates[0].build_items, [0]);
  assert.deepEqual(fullListed.plates[0].filaments.map(f => f.index), [1, 2]);
  assert.equal(fullListed.plates[0].filaments_complete, true);

  // 3. P2: Entity-encoded BambuStudio&#58;3mfVersion agrees across string, Buffer, and Parsed3mfModel.
  const entityModel = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Description">${'A'.repeat(65536)}</metadata><metadata name="BambuStudio&#58;3mfVersion">1</metadata><resources>${box(1)}</resources><build><item objectid="1"/></build></model>`;
  const entityZip = new JSZip();
  entityZip.file('3D/3dmodel.model', entityModel);
  entityZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'] }));
  const strStudio = await studioSettings(entityZip, entityModel);
  const bufStudio = await studioSettings(entityZip, Buffer.from(entityModel, 'utf8'));
  assert.equal(strStudio.studioProject, true);
  assert.equal(bufStudio.studioProject, true);

  // 4. P3: Declared foreign xmlns:p="p" on <component> must NOT be treated as an undeclared legacy 3MF Production prefix.
  const foreignPZip = new JSZip();
  foreignPZip.file(
    '3D/3dmodel.model',
    `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><components><component xmlns:p="p" p:path="/3D/decorative.model" objectid="2"/></components></object><object id="2" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3" paint_color="8"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`,
  );
  foreignPZip.file('Metadata/model_settings.config', '<config><object id="1"><metadata key="name" value="RootComp"/><metadata key="extruder" value="1"/><part id="2" subtype="normal_part"/></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
  foreignPZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
  const foreignPPath = path.join(dir, 'foreign-p.3mf');
  await fs.writeFile(foreignPPath, await foreignPZip.generateAsync({ type: 'nodebuffer' }));
  const foreignPListed = await listModelPlates(foreignPPath);
  assert.deepEqual(foreignPListed.plates[0].filaments.map(f => f.index), [1, 2]);
  assert.equal(foreignPListed.plates[0].filaments_complete, true);

  // 5. P3 (Standards): Deeply nested extension elements fail closed immediately at MAX_XML_DEPTH instead of walking quadratic ancestors.
  const deepXml = `<config>${'<ext:a xmlns:ext="urn:ext">'.repeat(4096)}${'</ext:a>'.repeat(4096)}</config>`;
  const t0 = performance.now();
  assert.throws(() => readModelObjects(deepXml), /maximum supported depth/i);
  assert.ok(performance.now() - t0 < 50, 'depth guard must fail immediately in O(1) time');

  // 6. P2: Painted root mesh with a different <part id="1"/> (object id="10") AND component object with omitted <part> metadata
  //    both preserve painted filaments and apply the unread-mesh fallback consistently.
  const mismatchPrefix = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="10" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/><vertex x="0" y="0" z="1"/></vertices><triangles>`;
  const mismatchSuffix = `<triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3" paint_color="8"/></triangles></mesh></object></resources><build><item objectid="10"/></build></model>`;
  const mismatchBuf = Buffer.concat([Buffer.from(mismatchPrefix, 'utf8'), filler, Buffer.from(mismatchSuffix, 'utf8')]);
  const mismatchSettings = Buffer.from('<config><object id="10"><metadata key="name" value="Peg"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="name" value="peg"/></part></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="10"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
  const mismatchArchive = {
    names: () => ['3D/3dmodel.model', 'Metadata/model_settings.config', 'Metadata/project_settings.config'],
    has: (name) => ['3D/3dmodel.model', 'Metadata/model_settings.config', 'Metadata/project_settings.config'].includes(name),
    sizeOf: (name) => (name === '3D/3dmodel.model' ? mismatchBuf.length : name === 'Metadata/model_settings.config' ? mismatchSettings.length : name === 'Metadata/project_settings.config' ? projJsonBuf.length : undefined),
    read: async (name) => (name === '3D/3dmodel.model' ? mismatchBuf : name === 'Metadata/model_settings.config' ? mismatchSettings : name === 'Metadata/project_settings.config' ? projJsonBuf : undefined),
  };
  const mmDefault = await listModelPlates('mismatch-root.3mf', { archive: mismatchArchive });
  assert.deepEqual(mmDefault.plates[0].filaments.map(f => f.index), [1, 2]);
  assert.equal(mmDefault.plates[0].filaments_complete, false);
  const mmFull = await listModelPlates('mismatch-root.3mf', {
    archive: mismatchArchive,
    paintLimits: { meshBytes: 256 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 },
  });
  assert.deepEqual(mmFull.plates[0].filaments.map(f => f.index), [1, 2]);
  assert.equal(mmFull.plates[0].filaments_complete, true);

  // Missing <part id="2"/> metadata on a component object still preserves painted filament 2.
  const noPartZip = new JSZip();
  noPartZip.file(
    '3D/3dmodel.model',
    `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><components><component objectid="2"/></components></object><object id="2" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3" paint_color="8"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`,
  );
  noPartZip.file('Metadata/model_settings.config', '<config><object id="1"><metadata key="name" value="NoPartMeta"/><metadata key="extruder" value="1"/></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
  noPartZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
  const noPartPath = path.join(dir, 'no-part-meta.3mf');
  await fs.writeFile(noPartPath, await noPartZip.generateAsync({ type: 'nodebuffer' }));
  const noPartListed = await listModelPlates(noPartPath);
  assert.deepEqual(noPartListed.plates[0].filaments.map(f => f.index), [1, 2]);
  assert.equal(noPartListed.plates[0].filaments_complete, true);
  assert.equal(noPartListed.plates[0].parts[0].painted, true);
});

test('Pass 4: root mesh object_id parity, partial part metadata geometry export, and mixed configured/unconfigured base filaments', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-parts-r9-'));
  const meshXml = (paintSecond = false) => `<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3"${paintSecond ? ' paint_color="8"' : ''}/></triangles></mesh>`;

  // 1. Root mesh object 10 with <part id="1"/> must report object_id: 10 and export cleanly via partMeshes.
  const rootZip = new JSZip();
  rootZip.file('[Content_Types].xml', '<Types/>');
  rootZip.file('3D/3dmodel.model', `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="10" type="model">${meshXml(true)}</object></resources><build><item objectid="10"/></build></model>`);
  rootZip.file('Metadata/model_settings.config', '<config><object id="10"><metadata key="name" value="Peg"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="name" value="peg"/></part></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="10"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
  rootZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
  const rootPath = path.join(dir, 'root-id.3mf');
  await fs.writeFile(rootPath, await rootZip.generateAsync({ type: 'nodebuffer' }));
  const rootListed = await listModelPlates(rootPath);
  assert.deepEqual(rootListed.plates[0].parts, [{ object_id: 10, build_object_id: 10, name: 'peg', filament: 1, painted: true }]);
  await fs.mkdir(path.join(dir, 'out-root'), { recursive: true });
  const rootExport = await partMeshes({ three_mf_path: rootPath, out_dir: path.join(dir, 'out-root') });
  assert.equal(rootExport.parts.length, 1);
  assert.equal(rootExport.skipped, undefined);

  // 2. Partial <part> metadata (object 10 has components 1 and 2; settings only declares part 1; component 2 is painted 8):
  //    both listModelPlates.parts AND partMeshes must include BOTH components without dropping component 2.
  const partialZip = new JSZip();
  partialZip.file('[Content_Types].xml', '<Types/>');
  partialZip.file('3D/3dmodel.model', `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"><resources><object id="10" type="model"><components><component p:path="/3D/Objects/sub.model" objectid="1"/><component p:path="/3D/Objects/sub.model" objectid="2"/></components></object></resources><build><item objectid="10"/></build></model>`);
  partialZip.file('3D/Objects/sub.model', `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model">${meshXml(false)}</object><object id="2" type="model">${meshXml(true)}</object></resources></model>`);
  partialZip.file('Metadata/model_settings.config', '<config><object id="10"><metadata key="name" value="Body"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="name" value="Main"/></part></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="10"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
  partialZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
  const partialPath = path.join(dir, 'partial-parts.3mf');
  await fs.writeFile(partialPath, await partialZip.generateAsync({ type: 'nodebuffer' }));
  const partialListed = await listModelPlates(partialPath);
  assert.deepEqual(partialListed.plates[0].filaments.map(f => f.index), [1, 2]);
  assert.deepEqual(partialListed.plates[0].parts.map(p => [p.object_id, Boolean(p.painted)]), [[1, false], [2, true]]);
  await fs.mkdir(path.join(dir, 'out-partial'), { recursive: true });
  const partialExport = await partMeshes({ three_mf_path: partialPath, out_dir: path.join(dir, 'out-partial') });
  assert.equal(partialExport.parts.length, 2);
  assert.equal(partialExport.skipped, undefined);

  // 3. Mixed metadata (unconfigured object 10 with unpainted + paint_color="8" component alongside configured object 11 on extruder 2)
  //    must return filaments [1, 2] under both explicit <plate> metadata and implicit allItems.
  for (const [label, cfg] of [
    ['explicit-plate', '<config><object id="11"><metadata key="name" value="Cap"/><metadata key="extruder" value="2"/></object><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="10"/><metadata key="instance_id" value="0"/></model_instance><model_instance><metadata key="object_id" value="11"/><metadata key="instance_id" value="0"/></model_instance></plate></config>'],
    ['all-items', '<config><object id="11"><metadata key="name" value="Cap"/><metadata key="extruder" value="2"/></object></config>'],
  ]) {
    const mixedZip = new JSZip();
    mixedZip.file('[Content_Types].xml', '<Types/>');
    mixedZip.file('3D/3dmodel.model', `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="10" type="model"><components><component objectid="2"/></components></object><object id="2" type="model">${meshXml(true)}</object><object id="11" type="model">${meshXml(false)}</object></resources><build><item objectid="10"/><item objectid="11"/></build></model>`);
    mixedZip.file('Metadata/model_settings.config', cfg);
    mixedZip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: ['#111111', '#22CC44'], filament_type: ['PLA', 'PLA'] }));
    const mixedPath = path.join(dir, `mixed-${label}.3mf`);
    await fs.writeFile(mixedPath, await mixedZip.generateAsync({ type: 'nodebuffer' }));
    const mixedListed = await listModelPlates(mixedPath);
    assert.deepEqual(mixedListed.plates[0].filaments.map(f => f.index), [1, 2], `mixed metadata (${label})`);
    assert.equal(mixedListed.plates[0].filaments_complete, true);
  }

  // 4. Single unsliced plate_1.json with no model_settings.config keeps allItems (filaments, build_items, parts, and STL export).
  const unslicedJsonZip = new JSZip();
  unslicedJsonZip.file('[Content_Types].xml', '<Types/>');
  unslicedJsonZip.file('3D/3dmodel.model', `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="10" type="model">${meshXml(false)}</object></resources><build><item objectid="10"/></build></model>`);
  unslicedJsonZip.file('Metadata/plate_1.json', JSON.stringify({ filament_ids: [], bbox_objects: [{ name: 'Peg' }] }));
  unslicedJsonZip.file('Metadata/project_settings.config', JSON.stringify({
    filament_colour: ['#111111', '#22CC44'],
    filament_type: ['PLA', 'PLA'],
    wall_filament: '2',
    sparse_infill_filament: '2',
    solid_infill_filament: '2',
  }));
  const unslicedJsonPath = path.join(dir, 'unsliced-plate-json.3mf');
  await fs.writeFile(unslicedJsonPath, await unslicedJsonZip.generateAsync({ type: 'nodebuffer' }));
  const ujListed = await listModelPlates(unslicedJsonPath);
  assert.deepEqual(ujListed.plates[0].filaments.map(f => f.index), [2]);
  assert.equal(ujListed.plates[0].filaments_complete, true);
  assert.deepEqual(ujListed.plates[0].build_items, [0]);
  assert.deepEqual(ujListed.plates[0].parts, [{ object_id: 10, build_object_id: 10, name: '', filament: 2 }]);
  await fs.mkdir(path.join(dir, 'out-uj'), { recursive: true });
  const ujExport = await partMeshes({ three_mf_path: unslicedJsonPath, out_dir: path.join(dir, 'out-uj') });
  assert.equal(ujExport.parts.length, 1);
  assert.equal(ujExport.skipped, undefined);
});

test('Pass 4: non-millimetre 3MF units (centimetre and inch) normalize bounds for prime-tower checks and plate relocation', async () => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), 'pass4-3mf-units-'));
  const bed256 = ['0x0', '256x0', '256x256', '0x256'];
  const bed180 = ['0x0', '180x0', '180x180', '0x180'];
  const boxInUnit = (id, x0Mm, x1Mm, y0Mm, y1Mm, scale) => {
    const [x0, x1, y0, y1, z1] = [x0Mm, x1Mm, y0Mm, y1Mm, 10].map(v => Number((v / scale).toFixed(6)));
    return `<object id="${id}" type="model"><mesh><vertices><vertex x="${x0}" y="${y0}" z="0"/><vertex x="${x1}" y="${y0}" z="0"/><vertex x="${x1}" y="${y1}" z="0"/><vertex x="${x0}" y="${y1}" z="0"/><vertex x="${x0}" y="${y0}" z="${z1}"/><vertex x="${x1}" y="${y0}" z="${z1}"/><vertex x="${x1}" y="${y1}" z="${z1}"/><vertex x="${x0}" y="${y1}" z="${z1}"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="4" v2="5" v3="6"/></triangles></mesh></object>`;
  };

  // 1. Tower collision parity: box at X=20..95 mm, Y=200..245 mm with saved tower (8, 20) mm.
  // Millimetre, centimetre, and inch encodings must all yield identical mm footprints and retain (8, 20).
  const profiles = path.join(dir, 'profiles');
  for (const sub of ['machine', 'process', 'filament']) {
    await fs.mkdir(path.join(profiles, 'BBL', sub), { recursive: true });
  }
  await fs.writeFile(path.join(profiles, 'BBL', 'cli_config.json'), JSON.stringify({
    printer: { 'Bambu Lab P1S': { downward_check: { 'Bambu Lab P1S 0.4 nozzle': ['Bambu Lab P1S 0.4 nozzle'] } } },
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'machine', 'Bambu Lab P1S 0.4 nozzle.json'), JSON.stringify({
    type: 'machine', from: 'system', instantiation: 'true',
    name: 'Bambu Lab P1S 0.4 nozzle', printer_model: 'Bambu Lab P1S',
    printable_area: bed256,
    nozzle_diameter: ['0.4'], default_nozzle_volume_type: ['Standard'],
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'process', '0.20mm Standard @BBL P1S.json'), JSON.stringify({
    type: 'process', from: 'system', instantiation: 'true',
    name: '0.20mm Standard @BBL P1S',
    compatible_printers: ['Bambu Lab P1S 0.4 nozzle'],
    enable_prime_tower: '1',
    prime_tower_width: '35',
    prime_tower_brim_width: '3',
  }));
  await fs.writeFile(path.join(profiles, 'BBL', 'filament', 'Generic PLA @BBL P1S.json'), JSON.stringify({
    type: 'filament', from: 'system', instantiation: 'true',
    name: 'Generic PLA @BBL P1S',
    filament_type: ['PLA'],
    compatible_printers: ['Bambu Lab P1S 0.4 nozzle'],
  }));
  const unitSpecs = [
    ['millimeter', 1],
    ['centimeter', 10],
    ['inch', 25.4],
  ];
  for (const [unit, scale] of unitSpecs) {
    const zip = new JSZip();
    zip.file('3D/3dmodel.model', `<model unit="${unit}" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${boxInUnit(1, 20, 95, 200, 245, scale)}</resources><build><item objectid="1"/></build></model>`);
    zip.file('Metadata/model_settings.config', '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate></config>');
    zip.file('Metadata/project_settings.config', JSON.stringify({ printable_area: bed256, wipe_tower_x: ['8'], wipe_tower_y: ['20'] }));
    const file = path.join(dir, `tower-${unit}.3mf`);
    await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const footprints = await extractPlateFootprints(file, 1, bed256);
    assert.equal(footprints.length, 1);
    assert.ok(Math.abs(footprints[0].minX - 20) < 1e-3 && Math.abs(footprints[0].maxX - 95) < 1e-3, `${unit} X bounds`);
    assert.ok(Math.abs(footprints[0].minY - 200) < 1e-3 && Math.abs(footprints[0].maxY - 245) < 1e-3, `${unit} Y bounds`);
    const flat = await flattenForCli({
      machineLeaf: 'Bambu Lab P1S 0.4 nozzle',
      processLeaf: '0.20mm Standard @BBL P1S',
      filamentLeaves: ['Generic PLA @BBL P1S', 'Generic PLA @BBL P1S'],
      profilesRoot: profiles,
      tempDir: path.join(dir, `flat-${unit}`),
      projectTowerPosition: { wipe_tower_x: ['8'], wipe_tower_y: ['20'] },
      plateFootprints: async () => [footprints],
    });
    const flatProc = JSON.parse(await fs.readFile(flat.processPath, 'utf8'));
    assert.deepEqual(flatProc.wipe_tower_x, ['8'], `${unit}: valid saved tower (8, 20) must be retained, not relocated`);
    assert.deepEqual(flatProc.wipe_tower_y, ['20'], `${unit}: valid saved tower (8, 20) must be retained, not relocated`);
  }

  // 2. Plate relocation parity: two centred 20x20 mm boxes on a 256 mm bed relocated to a 180 mm bed.
  // Millimetre, centimetre, and inch encodings must all relocate both plates' centres to (90, 90) mm.
  const twoPlateCfg = '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate><plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/></model_instance></plate></config>';
  for (const [unit, scale] of unitSpecs) {
    const zip = new JSZip();
    const t1 = `${Number((118 / scale).toFixed(6))} ${Number((118 / scale).toFixed(6))} 0`;
    const t2 = `${Number((425.2 / scale).toFixed(6))} ${Number((118 / scale).toFixed(6))} 0`;
    zip.file(
      '3D/3dmodel.model',
      `<model unit="${unit}" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${boxInUnit(1, 0, 20, 0, 20, scale)}${boxInUnit(2, 0, 20, 0, 20, scale)}</resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 ${t1}"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 ${t2}"/></build></model>`,
    );
    zip.file('Metadata/model_settings.config', twoPlateCfg);
    zip.file('Metadata/project_settings.config', JSON.stringify({ printable_area: bed256 }));
    const file = path.join(dir, `reloc-${unit}.3mf`);
    await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const moved = await fitPlatesToBed(file, bed180, dir);
    assert.notEqual(moved, file, `${unit}: expected relocation from 256 mm bed to 180 mm bed`);
    const movedFootprints = await fittedPlateFootprints(moved, undefined, bed180, dir, false);
    for (const plateIdx of [0, 1]) {
      const rect = movedFootprints[plateIdx][0];
      const cx = (rect.minX + rect.maxX) / 2;
      const cy = (rect.minY + rect.maxY) / 2;
      assert.ok(Math.abs(cx - 90) < 1e-2 && Math.abs(cy - 90) < 1e-2, `${unit} plate ${plateIdx + 1} centre=(${cx},${cy}), expected (90,90)`);
    }
  }

  // 3. Unsupported or empty unit fails safely without mis-scaling bounds or mutating transforms.
  for (const badUnit of ['parsec', '']) {
    const badUnitZip = new JSZip();
    badUnitZip.file('3D/3dmodel.model', `<model unit="${badUnit}" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${boxInUnit(1, 0, 20, 0, 20, 1)}${boxInUnit(2, 0, 20, 0, 20, 1)}</resources><build><item objectid="1"/><item objectid="2"/></build></model>`);
    badUnitZip.file('Metadata/model_settings.config', twoPlateCfg);
    const badUnitFile = path.join(dir, `bad-unit-${badUnit || 'empty'}.3mf`);
    await fs.writeFile(badUnitFile, await badUnitZip.generateAsync({ type: 'nodebuffer' }));
    assert.deepEqual(await extractPlateFootprints(badUnitFile, 1, bed256), []);
    assert.equal(await fitPlatesToBed(badUnitFile, bed180, dir), badUnitFile);
  }
});
