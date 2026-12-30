import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import JSZip from 'jszip';

import { analyzeSlicedGcode } from '../dist/slicer/manufacturing-check.js';
import { compileCustomFilamentProfile } from '../dist/slicer/filament-presets.js';
import {
  assertSlicedProjectOutput,
  BambuCliProfilePreparer,
  keepsPlateLayout,
} from '../dist/slicer/bambu-cli.js';
import { compareControls } from '../dist/slicer/compare-controls.js';
import { chooseClearPrimeTowerPosition, definedPlates, occupiedPlates } from '../dist/slicer/prime-tower-placement.js';
import { flattenForCli } from '../dist/slicer/profile-flatten.js';
import { sliceCacheKey } from '../dist/slicer/slice-cache.js';
import { identityFixture } from './support/cache-executable.mjs';
import { trackedMkdtemp } from './support/temp.mjs';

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

  // Valid authored coordinate on plate 1 + missing plate 2: plate 1 stays 160/100, plate 2 is recomputed >= 40.
  const partial = await flattenForCli({
    machineLeaf: 'Bambu Lab H2D 0.4 nozzle',
    processLeaf: '0.20mm Standard @BBL H2D',
    filamentLeaves: ['Generic PLA @BBL H2D', 'Generic PLA @BBL H2D'],
    profilesRoot: profiles,
    tempDir: path.join(root, 'out-partial'),
    projectTowerPosition: { wipe_tower_x: ['160'], wipe_tower_y: ['100'] },
    plateFootprints: async () => [[part], [part]],
  });
  const p2 = JSON.parse(await fs.readFile(partial.processPath, 'utf8'));
  assert.equal(p2.wipe_tower_x[0], '160');
  assert.equal(p2.wipe_tower_y[0], '100');
  assert.ok(Number(p2.wipe_tower_x[1]) >= 40);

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
