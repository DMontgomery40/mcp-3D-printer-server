import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';

const distDir = process.env.SAFETY_TEST_DIST
  ? path.resolve(process.env.SAFETY_TEST_DIST)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../dist');

const { inspectPrintFile } = await import(pathToFileURL(path.join(distDir, 'safety/print-file.js')).href);
const { h3cNozzleArgs, readFilamentNozzles } = await import(pathToFileURL(path.join(distDir, 'h3c-nozzles.js')).href);

const RACK_SLOTS = ['0', '1', '2', '3', '4', '5', '6', '7', '8'];
const RACK_DIAMETERS = ['0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.2'];
const RACK_FLOWS = ['Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'TPU285', 'Standard'];

function buildSynthetic3mf({ gcode, project, sliceInfo, plateJson }) {
  const zip = new JSZip();
  zip.file('Metadata/plate_1.gcode', gcode);
  if (project !== undefined) zip.file('Metadata/project_settings.config', JSON.stringify(project));
  if (sliceInfo !== undefined) zip.file('Metadata/slice_info.config', sliceInfo);
  if (plateJson !== undefined) zip.file('Metadata/plate_1.json', JSON.stringify(plateJson));
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildAutoFlushTpu285({
  gcodeOverrides = {},
  projectOverrides = {},
  sliceInfoOverride,
  plateJsonOverride,
  extraBody = '',
  initialHeat = [],
} = {}) {
  const gcodeCfg = {
    printer_model: 'Bambu Lab H3C',
    printer_settings_id: 'Bambu Lab H3C 0.4 nozzle',
    nozzle_diameter: '0.4',
    nozzle_volume_type: 'Hybrid',
    curr_bed_type: 'Textured PEI Plate',
    filament_map_mode: 'Auto For Flush',
    multi_nozzle_diameter_mode: '0',
    extruder_nozzle_count: '9',
    extruder_nozzle_slot: RACK_SLOTS.join(','),
    extruder_nozzle_diameter: RACK_DIAMETERS.join(','),
    extruder_nozzle_volume_type: RACK_FLOWS.join(','),
    extruder_type: 'Direct Drive',
    physical_extruder_map: '0',
    filament_map: '1',
    filament_self_index: '1',
    filament_nozzle_map: '7',
    filament_volume_map: '4',
    filament_extruder_variant: '"Direct Drive TPU285"',
    filament_diameter_map: '""',
    filament_diameter: '2.85',
    filament_type: 'TPU',
    filament_ids: 'GFU06',
    nozzle_temperature: '240',
    nozzle_temperature_initial_layer: '240',
    ...gcodeOverrides,
  };
  const cfgLines = Object.entries(gcodeCfg)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `; ${k} = ${v}`)
    .join('\n');

  const gcode = [
    '; HEADER_BLOCK_START',
    '; BambuStudio 02.09.02.65',
    `; filament_diameter: ${gcodeCfg.filament_diameter}`,
    '; HEADER_BLOCK_END',
    '; EXECUTABLE_BLOCK_START',
    '; MACHINE_START_GCODE_START',
    'M140 S35',
    'M190 S35',
    'M620 M',
    'M650.1 S0',
    ...initialHeat,
    'M620.10 A0 F94.05 H0.4 T250 P240 S1',
    'M620.10 A1 F94.05 H0.4 T250 P240 S1 V1.56',
    'M620 S0A',
    'T0',
    'M621 S0A',
    'M109 S240',
    '; MACHINE_START_GCODE_END',
    'G90',
    'G1 X10 Y10 Z0.2 E1.5 F1200',
    extraBody,
    'M104 S0',
    'M140 S0',
    '; CONFIG_BLOCK_START',
    cfgLines,
    '; CONFIG_BLOCK_END',
    '',
  ].join('\n');

  const project = {
    printer_model: 'Bambu Lab H3C',
    printer_settings_id: 'Bambu Lab H3C 0.4 nozzle',
    nozzle_diameter: ['0.4'],
    nozzle_volume_type: ['Hybrid'],
    curr_bed_type: 'Textured PEI Plate',
    filament_map_mode: 'Auto For Flush',
    multi_nozzle_diameter_mode: '0',
    extruder_nozzle_count: ['9'],
    extruder_nozzle_slot: RACK_SLOTS,
    extruder_nozzle_diameter: RACK_DIAMETERS,
    extruder_nozzle_volume_type: RACK_FLOWS,
    extruder_type: ['Direct Drive'],
    physical_extruder_map: ['0'],
    filament_map: ['1'],
    filament_self_index: ['1'],
    filament_nozzle_map: ['1'],
    filament_volume_map: ['0'],
    filament_extruder_variant: ['Direct Drive TPU285'],
    filament_diameter_map: ['0.4'],
    filament_diameter: ['2.85'],
    filament_type: ['TPU'],
    filament_ids: ['GFU06'],
    nozzle_temperature: ['240'],
    nozzle_temperature_initial_layer: ['240'],
    ...projectOverrides,
  };

  const sliceInfo = sliceInfoOverride !== undefined ? sliceInfoOverride : `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="nozzle_volume_type" value="2"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="multi_nozzle_diameter_mode" value="0"/>
    <metadata key="filament_maps" value="1"/>
    <filament id="1" tray_info_idx="GFU06" type="TPU" color="#000000" group_id="7" nozzle_diameter="0.40" volume_type="TPU285"/>
    <nozzle id="7" extruder_id="1" nozzle_diameter="0.4" volume_type="TPU285"/>
  </plate>
</config>`;

  const plateJson = plateJsonOverride !== undefined ? plateJsonOverride : {
    bed_type: 'textured_plate',
    filament_ids: [0],
    nozzle_diameter: 0.4,
  };

  return buildSynthetic3mf({ gcode, project, sliceInfo, plateJson });
}

async function inspectBuf(buf, options = { model: 'h3c' }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'h3c-auto-flush-'));
  const file = path.join(dir, 'synthetic.gcode.3mf');
  try {
    await fs.writeFile(file, buf);
    return await inspectPrintFile(file, options);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('H3C accepts corroborated OEM Auto For Flush Hybrid 9-head TPU285 routing (single and multi-filament)', async () => {
  // 1. Single-filament 0.4 mm TPU285 on group 7 of a 9-head Hybrid rack (with an unused 0.2 mm head 8).
  const res = await inspectBuf(await buildAutoFlushTpu285());
  assert.deepEqual(res.nozzleDiameters, [0.4]);
  assert.deepEqual(res.nozzleFlows, ['hybrid']);
  assert.deepEqual(res.filamentNozzleGroups, [7]);
  assert.deepEqual(res.filamentNozzles, [{ diameter: 0.4, flow: 'tpu285' }]);
  assert.deepEqual(res.usedFilamentPositions, [0]);
  assert.equal(res.maxNozzleTemperature, 250);
  assert.equal(res.maxBedTemperature, 35);

  // Caller nozzle diameter mismatch is still refused.
  await assert.rejects(
    async () => inspectBuf(await buildAutoFlushTpu285(), { model: 'h3c', nozzleDiameters: [0.6] }),
    /nozzle/i,
  );

  // 2. Multi-filament Auto For Flush Hybrid: slot 0 = PLA 1.75 mm on group 0 Standard, slot 1 = TPU 2.85 mm on group 7 TPU285.
  const multiBuf = await buildAutoFlushTpu285({
    gcodeOverrides: {
      filament_map: '1,1',
      filament_self_index: '1,2',
      filament_nozzle_map: '0,7',
      filament_volume_map: '0,4',
      filament_extruder_variant: '"Direct Drive Standard";"Direct Drive TPU285"',
      filament_diameter_map: ';',
      filament_diameter: '1.75,2.85',
      filament_type: 'PLA;TPU',
      filament_ids: 'GFA00,GFU06',
      nozzle_temperature: '220,240',
      nozzle_temperature_initial_layer: '220,240',
    },
    projectOverrides: {
      filament_map: ['1', '1'],
      filament_self_index: ['1', '2'],
      filament_nozzle_map: ['1', '1'],
      filament_volume_map: ['0', '0'],
      filament_extruder_variant: ['Direct Drive Standard', 'Direct Drive TPU285'],
      filament_diameter_map: ['0.4', '0.4'],
      filament_diameter: ['1.75', '2.85'],
      filament_type: ['PLA', 'TPU'],
      filament_ids: ['GFA00', 'GFU06'],
      nozzle_temperature: ['220', '240'],
      nozzle_temperature_initial_layer: ['220', '240'],
    },
    extraBody: 'M620 S1A\nT1\nM621 S1A\nM109 S240\nG1 X20 Y20 E2.5 F1200',
    sliceInfoOverride: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="nozzle_volume_type" value="2"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="multi_nozzle_diameter_mode" value="0"/>
    <filament id="1" tray_info_idx="GFA00" type="PLA" group_id="0" nozzle_diameter="0.40" volume_type="Standard"/>
    <filament id="2" tray_info_idx="GFU06" type="TPU" group_id="7" nozzle_diameter="0.40" volume_type="TPU285"/>
    <nozzle id="0" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/>
    <nozzle id="7" extruder_id="1" nozzle_diameter="0.4" volume_type="TPU285"/>
  </plate>
</config>`,
    plateJsonOverride: { bed_type: 'textured_plate', filament_ids: [0, 1], nozzle_diameter: 0.4 },
  });
  const multiRes = await inspectBuf(multiBuf);
  assert.deepEqual(multiRes.filamentNozzleGroups, [0, 7]);
  assert.deepEqual(multiRes.filamentNozzles, [
    { diameter: 0.4, flow: 'standard' },
    { diameter: 0.4, flow: 'tpu285' },
  ]);
});

test('H3C rejects incompatible Standard 2.85 mm file and all Auto For Flush Hybrid tamper/conflict variants', async () => {
  // 1. Incompatible Standard file (Bambuddy-style: Standard, 1 head, group 0, volume 0, TPU285 variant + 2.85 mm diameter).
  const incompatibleStandard = await buildAutoFlushTpu285({
    gcodeOverrides: {
      nozzle_volume_type: 'Standard',
      extruder_nozzle_count: '1',
      extruder_nozzle_slot: '0',
      extruder_nozzle_diameter: '0.4',
      extruder_nozzle_volume_type: 'Standard',
      filament_nozzle_map: '0',
      filament_volume_map: '0',
    },
    projectOverrides: {
      nozzle_volume_type: ['Standard'],
      extruder_nozzle_count: ['1'],
      extruder_nozzle_slot: ['0'],
      extruder_nozzle_diameter: ['0.4'],
      extruder_nozzle_volume_type: ['Standard'],
    },
    sliceInfoOverride: `<?xml version="1.0" encoding="UTF-8"?>
<config><plate>
  <metadata key="index" value="1"/>
  <metadata key="nozzle_volume_type" value="0"/>
  <metadata key="nozzle_diameters" value="0.4"/>
  <metadata key="multi_nozzle_diameter_mode" value="0"/>
  <filament id="1" tray_info_idx="GFU06" type="TPU" group_id="0" nozzle_diameter="0.40" volume_type="Standard"/>
  <nozzle id="0" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/>
</plate></config>`,
  });
  await assert.rejects(() => inspectBuf(incompatibleStandard), /2\.85 mm TPU.*standard/i);

  // 2. Tamper variants that must all be refused.
  const tamperCases = [
    ['missing slice_info.config', { sliceInfoOverride: '' }],
    ['slice_info nozzle_volume_type not Hybrid (0)', {
      sliceInfoOverride: `<?xml version="1.0"?><config><plate><metadata key="index" value="1"/><metadata key="nozzle_volume_type" value="0"/><metadata key="nozzle_diameters" value="0.4"/><metadata key="multi_nozzle_diameter_mode" value="0"/><filament id="1" type="TPU" group_id="7" nozzle_diameter="0.40" volume_type="TPU285"/><nozzle id="7" extruder_id="1" nozzle_diameter="0.4" volume_type="TPU285"/></plate></config>`,
    }],
    ['slice_info nozzle table contradicts rack head 7', {
      sliceInfoOverride: `<?xml version="1.0"?><config><plate><metadata key="index" value="1"/><metadata key="nozzle_volume_type" value="2"/><metadata key="nozzle_diameters" value="0.4"/><metadata key="multi_nozzle_diameter_mode" value="0"/><filament id="1" type="TPU" group_id="7" nozzle_diameter="0.40" volume_type="TPU285"/><nozzle id="7" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/></plate></config>`,
    }],
    ['slice_info filament group_id contradicts header filament_nozzle_map', {
      sliceInfoOverride: `<?xml version="1.0"?><config><plate><metadata key="index" value="1"/><metadata key="nozzle_volume_type" value="2"/><metadata key="nozzle_diameters" value="0.4"/><metadata key="multi_nozzle_diameter_mode" value="0"/><filament id="1" type="TPU" group_id="6" nozzle_diameter="0.40" volume_type="TPU285"/><nozzle id="7" extruder_id="1" nozzle_diameter="0.4" volume_type="TPU285"/></plate></config>`,
    }],
    ['slice_info filament type contradicts declared TPU', {
      sliceInfoOverride: `<?xml version="1.0"?><config><plate><metadata key="index" value="1"/><metadata key="nozzle_volume_type" value="2"/><metadata key="nozzle_diameters" value="0.4"/><metadata key="multi_nozzle_diameter_mode" value="0"/><filament id="1" type="PLA" group_id="7" nozzle_diameter="0.40" volume_type="TPU285"/><nozzle id="7" extruder_id="1" nozzle_diameter="0.4" volume_type="TPU285"/></plate></config>`,
    }],
    ['slice_info filament diameter contradicts 0.4 mm', {
      sliceInfoOverride: `<?xml version="1.0"?><config><plate><metadata key="index" value="1"/><metadata key="nozzle_volume_type" value="2"/><metadata key="nozzle_diameters" value="0.4"/><metadata key="multi_nozzle_diameter_mode" value="0"/><filament id="1" type="TPU" group_id="7" nozzle_diameter="0.60" volume_type="TPU285"/><nozzle id="7" extruder_id="1" nozzle_diameter="0.4" volume_type="TPU285"/></plate></config>`,
    }],
    ['header selects 0.2 mm head 8 under mode 0', {
      gcodeOverrides: { filament_nozzle_map: '8', filament_volume_map: '0', filament_extruder_variant: '"Direct Drive Standard"' },
    }],
    ['header selects Standard head 0 with TPU285 volume 4', {
      gcodeOverrides: { filament_nozzle_map: '0' },
    }],
    ['1.75 mm filament on TPU285 hotend', {
      gcodeOverrides: { filament_diameter: '1.75' },
      projectOverrides: { filament_diameter: ['1.75'] },
    }],
    ['duplicate extruder_nozzle_slot', {
      gcodeOverrides: {
        extruder_nozzle_count: '8',
        extruder_nozzle_slot: '0,1,2,4,5,6,7,7',
        extruder_nozzle_diameter: '0.4,0.4,0.4,0.4,0.4,0.4,0.4,0.4',
        extruder_nozzle_volume_type: 'Standard,Standard,Standard,Standard,Standard,Standard,TPU285,TPU285',
      },
      projectOverrides: {
        extruder_nozzle_count: ['8'],
        extruder_nozzle_slot: ['0', '1', '2', '4', '5', '6', '7', '7'],
        extruder_nozzle_diameter: Array(8).fill('0.4'),
        extruder_nozzle_volume_type: ['Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'TPU285', 'TPU285'],
      },
    }],
    ['used filament targets empty dock 3 in sparse rack', {
      gcodeOverrides: {
        extruder_nozzle_count: '8',
        extruder_nozzle_slot: '0,1,2,4,5,6,7,8',
        extruder_nozzle_diameter: '0.4,0.4,0.4,0.4,0.4,0.4,0.4,0.2',
        extruder_nozzle_volume_type: 'Standard,Standard,Standard,Standard,Standard,Standard,TPU285,Standard',
        filament_nozzle_map: '3',
      },
      projectOverrides: {
        extruder_nozzle_count: ['8'],
        extruder_nozzle_slot: ['0', '1', '2', '4', '5', '6', '7', '8'],
        extruder_nozzle_diameter: ['0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.2'],
        extruder_nozzle_volume_type: ['Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'TPU285', 'Standard'],
      },
    }],
    ['project and header rack mismatch', {
      projectOverrides: { extruder_nozzle_volume_type: Array(9).fill('Standard') },
    }],
    ['thermal ceiling exceeded in gcode', {
      extraBody: 'M109 S310',
    }],
  ];

  for (const [label, opts] of tamperCases) {
    await assert.rejects(async () => inspectBuf(await buildAutoFlushTpu285(opts)), /Print safety/, label);
  }
});

test('unused project filaments, sparse rack with empty dock, and 10+ project filaments (up to Studio 64-filament cap)', async () => {
  // 1a. PETG plate with an unused 2.85 mm TPU in project slot 2 (Studio ToolOrdering.cpp:3709 leaves unused volume_map at its default
  //     while PrintConfig.cpp:10407-10420 keeps Direct Drive TPU285 variant).
  const petgPlate = {
    gcodeOverrides: {
      filament_map: '1,1',
      filament_self_index: '1,2',
      filament_nozzle_map: '0,0',
      filament_volume_map: '0,2',
      filament_extruder_variant: '"Direct Drive Standard";"Direct Drive TPU285"',
      filament_diameter_map: ';',
      filament_diameter: '1.75,2.85',
      filament_type: 'PETG;TPU',
      filament_ids: 'GFG01,GFU06',
      nozzle_temperature: '250,240',
      nozzle_temperature_initial_layer: '250,240',
    },
    projectOverrides: {
      filament_map: ['1', '1'],
      filament_self_index: ['1', '2'],
      filament_nozzle_map: ['1', '1'],
      filament_volume_map: ['0', '0'],
      filament_extruder_variant: ['Direct Drive Standard', 'Direct Drive TPU285'],
      filament_diameter_map: ['0.4', '0.4'],
      filament_diameter: ['1.75', '2.85'],
      filament_type: ['PETG', 'TPU'],
      filament_ids: ['GFG01', 'GFU06'],
      nozzle_temperature: ['250', '240'],
      nozzle_temperature_initial_layer: ['250', '240'],
    },
    sliceInfoOverride: `<?xml version="1.0" encoding="UTF-8"?>
<config><plate>
  <metadata key="index" value="1"/>
  <metadata key="nozzle_volume_type" value="2"/>
  <metadata key="nozzle_diameters" value="0.4"/>
  <metadata key="multi_nozzle_diameter_mode" value="0"/>
  <filament id="1" tray_info_idx="GFG01" type="PETG" group_id="0" nozzle_diameter="0.40" volume_type="Standard"/>
  <nozzle id="0" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/>
</plate></config>`,
    plateJsonOverride: { bed_type: 'textured_plate', filament_ids: [0], nozzle_diameter: 0.4 },
  };
  const resUnused = await inspectBuf(await buildAutoFlushTpu285(petgPlate));
  assert.deepEqual(resUnused.usedFilamentPositions, [0]);
  assert.deepEqual(resUnused.filamentNozzles[0], { diameter: 0.4, flow: 'standard' });
  assert.equal(readFilamentNozzles(resUnused.filamentNozzles).length, 2);

  // Studio 02.09.02.65 keeps the unused spool's own variant on a Standard
  // rack too. The selected PETG sets the early M104 heat, 250 - 80 = 170.
  const uniformRack = {
    nozzle_volume_type: ['Standard'],
    extruder_nozzle_diameter: Array(9).fill('0.4'),
    extruder_nozzle_volume_type: Array(9).fill('Standard'),
  };
  const uniform = {
    ...petgPlate,
    projectOverrides: {...petgPlate.projectOverrides, ...uniformRack},
    gcodeOverrides: {
      ...petgPlate.gcodeOverrides, filament_volume_map: '0,0',
      ...Object.fromEntries(Object.entries(uniformRack).map(([k,v]) => [k, v.join(',')])),
    },
    sliceInfoOverride: petgPlate.sliceInfoOverride.replace('key="nozzle_volume_type" value="2"', 'key="nozzle_volume_type" value="0"'),
    initialHeat: ['M104 S170 A L2', 'M104 I0 S170'],
  };
  const single = await inspectBuf(await buildAutoFlushTpu285(uniform));
  assert.deepEqual(single.usedFilamentPositions, [0]);
  await assert.rejects(inspectBuf(await buildAutoFlushTpu285({
    ...uniform, extraBody: 'M620 S1A\nT1\nM621 S1A\nG1 X20 Y20 E2.5 F1200',
  })), /flow contradicts|diameter contradicts|TPU285/);
  await assert.rejects(inspectBuf(await buildAutoFlushTpu285({
    ...uniform, plateJsonOverride: {...uniform.plateJsonOverride, filament_ids: [0, 1]},
  })), /selected filament extruder variant/);

  // Studio also emits Auto For Flush with all installed heads alike
  // and an empty position, leaving their physical slot indices intact.
  const sparse = {
    extruder_nozzle_count: ['8'],
    extruder_nozzle_slot: RACK_SLOTS.filter(v => v !== '3'),
    extruder_nozzle_diameter: Array(8).fill('0.4'),
    extruder_nozzle_volume_type: Array(8).fill('Standard'),
  };
  const installed = {
    ...uniform,
    projectOverrides: {...uniform.projectOverrides, ...sparse},
    gcodeOverrides: {...uniform.gcodeOverrides, ...Object.fromEntries(Object.entries(sparse).map(([k,v]) => [k, v.join(',')]))},
  };
  const sparsePlate = await inspectBuf(await buildAutoFlushTpu285(installed));
  assert.deepEqual(sparsePlate.usedFilamentPositions, [0]);
  assert.deepEqual(sparsePlate.filamentNozzles[0], {diameter: 0.4, flow: 'standard'});
  await assert.rejects(inspectBuf(await buildAutoFlushTpu285({
    ...installed, gcodeOverrides: {...installed.gcodeOverrides, filament_nozzle_map: '3,0'},
  })), /hotend group/);
  for (const bad of [undefined, installed.sliceInfoOverride.replace('key="nozzle_volume_type" value="0"', 'key="nozzle_volume_type" value="2"')]) {
    await assert.rejects(inspectBuf(await buildAutoFlushTpu285({
      ...installed, sliceInfoOverride: bad ?? '',
    })), /slice_info/);
  }

  // Control: if G-code sneaks in T1 (the uncorroborated unused 2.85 mm TPU), it MUST be rejected.
  const sneakyT1 = await buildAutoFlushTpu285({
    gcodeOverrides: {
      filament_map: '1,1', filament_self_index: '1,2', filament_nozzle_map: '0,0', filament_volume_map: '0,0',
      filament_extruder_variant: '"Direct Drive Standard";"Direct Drive TPU285"',
      filament_diameter_map: ';', filament_diameter: '1.75,2.85', filament_type: 'PETG;TPU',
      filament_ids: 'GFG01,GFU06', nozzle_temperature: '250,240', nozzle_temperature_initial_layer: '250,240',
    },
    projectOverrides: {
      filament_map: ['1', '1'], filament_self_index: ['1', '2'], filament_nozzle_map: ['1', '1'], filament_volume_map: ['0', '0'],
      filament_extruder_variant: ['Direct Drive Standard', 'Direct Drive TPU285'],
      filament_diameter_map: ['0.4', '0.4'], filament_diameter: ['1.75', '2.85'], filament_type: ['PETG', 'TPU'],
      filament_ids: ['GFG01', 'GFU06'], nozzle_temperature: ['250', '240'], nozzle_temperature_initial_layer: ['250', '240'],
    },
    extraBody: 'M620 S1A\nT1\nM621 S1A\nG1 X20 Y20 E2.5 F1200',
    sliceInfoOverride: `<?xml version="1.0" encoding="UTF-8"?>
<config><plate>
  <metadata key="index" value="1"/>
  <metadata key="nozzle_volume_type" value="2"/>
  <metadata key="nozzle_diameters" value="0.4"/>
  <metadata key="multi_nozzle_diameter_mode" value="0"/>
  <filament id="1" tray_info_idx="GFG01" type="PETG" group_id="0" nozzle_diameter="0.40" volume_type="Standard"/>
  <nozzle id="0" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/>
</plate></config>`,
    plateJsonOverride: { bed_type: 'textured_plate', filament_ids: [0], nozzle_diameter: 0.4 },
  });
  await assert.rejects(() => inspectBuf(sneakyT1), /corroborated|flow|diameter/i);

  // 1b. TPU285 on group 7 + unused PLA in slot 2 while dock 0 holds High Flow.
  const hfRackFlows = ['High Flow', 'Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'TPU285', 'Standard'];
  const tpuWithUnusedPlaOnHfDock0 = await buildAutoFlushTpu285({
    gcodeOverrides: {
      extruder_nozzle_volume_type: hfRackFlows.join(','),
      filament_map: '1,1', filament_self_index: '1,2', filament_nozzle_map: '7,0', filament_volume_map: '4,2',
      filament_extruder_variant: '"Direct Drive TPU285";"Direct Drive Standard"',
      filament_diameter_map: ';', filament_diameter: '2.85,1.75', filament_type: 'TPU;PLA',
      filament_ids: 'GFU06,GFA00', nozzle_temperature: '240,220', nozzle_temperature_initial_layer: '240,220',
    },
    projectOverrides: {
      extruder_nozzle_volume_type: hfRackFlows,
      filament_map: ['1', '1'], filament_self_index: ['1', '2'], filament_nozzle_map: ['1', '1'], filament_volume_map: ['0', '0'],
      filament_extruder_variant: ['Direct Drive TPU285', 'Direct Drive Standard'],
      filament_diameter_map: ['0.4', '0.4'], filament_diameter: ['2.85', '1.75'], filament_type: ['TPU', 'PLA'],
      filament_ids: ['GFU06', 'GFA00'], nozzle_temperature: ['240', '220'], nozzle_temperature_initial_layer: ['240', '220'],
    },
    plateJsonOverride: { bed_type: 'textured_plate', filament_ids: [0], nozzle_diameter: 0.4 },
  });
  const resHf = await inspectBuf(tpuWithUnusedPlaOnHfDock0);
  assert.deepEqual(resHf.filamentNozzleGroups, [7, 0]);
  assert.deepEqual(resHf.filamentNozzles[0], { diameter: 0.4, flow: 'tpu285' });

  // 2. Sparse rack with empty dock 3 (count=8, slots=0,1,2,4,5,6,7,8; MultiNozzleUtils.cpp:38-95).
  const sparseSlots = ['0', '1', '2', '4', '5', '6', '7', '8'];
  const sparseDiams = ['0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.2'];
  const sparseFlows = ['Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'TPU285', 'Standard'];
  const sparseRes = await inspectBuf(await buildAutoFlushTpu285({
    gcodeOverrides: {
      extruder_nozzle_count: '8',
      extruder_nozzle_slot: sparseSlots.join(','),
      extruder_nozzle_diameter: sparseDiams.join(','),
      extruder_nozzle_volume_type: sparseFlows.join(','),
    },
    projectOverrides: {
      extruder_nozzle_count: ['8'],
      extruder_nozzle_slot: sparseSlots,
      extruder_nozzle_diameter: sparseDiams,
      extruder_nozzle_volume_type: sparseFlows,
    },
  }));
  assert.deepEqual(sparseRes.filamentNozzleGroups, [7]);
  assert.deepEqual(sparseRes.filamentNozzles, [{ diameter: 0.4, flow: 'tpu285' }]);

  // 3. Ten project filaments with 1 used (Studio FilamentGroup.cpp:19 ENUM_MAX_FILAMENT_NUM = 64).
  const tenCount = 10;
  const tenBuf = await buildAutoFlushTpu285({
    gcodeOverrides: {
      filament_map: Array(tenCount).fill('1').join(','),
      filament_self_index: Array.from({ length: tenCount }, (_, i) => String(i + 1)).join(','),
      filament_nozzle_map: ['7', ...Array(tenCount - 1).fill('0')].join(','),
      filament_volume_map: ['4', ...Array(tenCount - 1).fill('0')].join(','),
      filament_extruder_variant: ['"Direct Drive TPU285"', ...Array(tenCount - 1).fill('"Direct Drive Standard"')].join(';'),
      filament_diameter_map: Array(tenCount).fill('').join(';'),
      filament_diameter: ['2.85', ...Array(tenCount - 1).fill('1.75')].join(','),
      filament_type: ['TPU', ...Array(tenCount - 1).fill('PLA')].join(';'),
      filament_ids: ['GFU06', ...Array(tenCount - 1).fill('GFA00')].join(','),
      nozzle_temperature: ['240', ...Array(tenCount - 1).fill('220')].join(','),
      nozzle_temperature_initial_layer: ['240', ...Array(tenCount - 1).fill('220')].join(','),
    },
    projectOverrides: {
      filament_map: Array(tenCount).fill('1'),
      filament_self_index: Array.from({ length: tenCount }, (_, i) => String(i + 1)),
      filament_nozzle_map: Array(tenCount).fill('1'),
      filament_volume_map: Array(tenCount).fill('0'),
      filament_extruder_variant: ['Direct Drive TPU285', ...Array(tenCount - 1).fill('Direct Drive Standard')],
      filament_diameter_map: Array(tenCount).fill('0.4'),
      filament_diameter: ['2.85', ...Array(tenCount - 1).fill('1.75')],
      filament_type: ['TPU', ...Array(tenCount - 1).fill('PLA')],
      filament_ids: ['GFU06', ...Array(tenCount - 1).fill('GFA00')],
      nozzle_temperature: ['240', ...Array(tenCount - 1).fill('220')],
      nozzle_temperature_initial_layer: ['240', ...Array(tenCount - 1).fill('220')],
    },
    plateJsonOverride: { bed_type: 'textured_plate', filament_ids: [0], nozzle_diameter: 0.4 },
  });
  const tenRes = await inspectBuf(tenBuf);
  assert.equal(tenRes.filamentNozzles.length, 10);
  assert.deepEqual(tenRes.filamentNozzles[0], { diameter: 0.4, flow: 'tpu285' });
  assert.equal(readFilamentNozzles(tenRes.filamentNozzles).length, 10);
  assert.throws(() => h3cNozzleArgs(tenRes.filamentNozzles), /at most 9/i);
  assert.throws(() => readFilamentNozzles(Array(65).fill({ diameter: 0.4, flow: 'standard' })), /up to 64/i);
});

test('H3C startup M620.10 A0/A1 pair binds to initial PETG/PCTG filament without false PLA refusal, while preserving all PLA and multi-tool heater limits', async () => {
  const buildPetgWithUnusedPla = ({
    initialM6501 = 'M650.1 S0',
    a0 = 'M620.10 A0 F623.628 H0.4 T270 P245 S1',
    a1 = 'M620.10 A1 F623.628 H0.4 T270 P245 S1 V10.3938',
    selectCmd = 'M620 S0A\nT0\nM621 S0A',
    extraBody = '',
    sliceInfo,
    plateIds = [0],
  } = {}) => {
    const gcodeCfg = {
      printer_model: 'Bambu Lab H3C',
      printer_settings_id: 'Bambu Lab H3C 0.4 nozzle',
      nozzle_diameter: '0.4',
      nozzle_volume_type: 'Hybrid',
      curr_bed_type: 'Textured PEI Plate',
      filament_map_mode: 'Auto For Flush',
      multi_nozzle_diameter_mode: '0',
      extruder_nozzle_count: '8',
      extruder_nozzle_slot: '0,1,2,4,5,6,7,8',
      extruder_nozzle_diameter: '0.4,0.4,0.4,0.4,0.4,0.4,0.4,0.2',
      extruder_nozzle_volume_type: 'Standard,Standard,Standard,Standard,Standard,Standard,TPU285,Standard',
      extruder_type: 'Direct Drive',
      physical_extruder_map: '0',
      filament_map: '1,1',
      filament_self_index: '1,2',
      filament_nozzle_map: '0,1',
      filament_volume_map: '0,0',
      filament_extruder_variant: '"Direct Drive Standard";"Direct Drive Standard"',
      filament_diameter_map: ';',
      filament_diameter: '1.75,1.75',
      filament_type: 'PETG;PLA',
      filament_ids: 'GFG02,GFA00',
      fins_extrude_safe_temp: '69,57',
      nozzle_temperature: '245,220',
      nozzle_temperature_initial_layer: '245,220',
    };
    const cfgLines = Object.entries(gcodeCfg).map(([k, v]) => `; ${k} = ${v}`).join('\n');
    const gcode = [
      '; HEADER_BLOCK_START',
      '; BambuStudio 02.09.02.65',
      '; filament_diameter: 1.75,1.75',
      '; HEADER_BLOCK_END',
      '; EXECUTABLE_BLOCK_START',
      '; MACHINE_START_GCODE_START',
      'M140 S70',
      'M190 S70',
      initialM6501,
      a0,
      a1,
      'M620.11 P0 I0 E0',
      'M620.11 K0 I0 R0',
      'M650.11 E1',
      'M650.11 A69 B64',
      'M650.8 C2',
      selectCmd,
      'M109 S245',
      '; MACHINE_START_GCODE_END',
      'G90',
      'G1 X10 Y10 Z0.2 E1.5 F1200',
      extraBody,
      'M104 S0',
      'M140 S0',
      '; CONFIG_BLOCK_START',
      cfgLines,
      '; CONFIG_BLOCK_END',
      '',
    ].join('\n');
    const project = {
      printer_model: 'Bambu Lab H3C',
      printer_settings_id: 'Bambu Lab H3C 0.4 nozzle',
      nozzle_diameter: ['0.4'],
      nozzle_volume_type: ['Hybrid'],
      curr_bed_type: 'Textured PEI Plate',
      filament_map_mode: 'Auto For Flush',
      multi_nozzle_diameter_mode: '0',
      extruder_nozzle_count: ['8'],
      extruder_nozzle_slot: ['0', '1', '2', '4', '5', '6', '7', '8'],
      extruder_nozzle_diameter: ['0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.4', '0.2'],
      extruder_nozzle_volume_type: ['Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'Standard', 'TPU285', 'Standard'],
      extruder_type: ['Direct Drive'],
      physical_extruder_map: ['0'],
      filament_map: ['1', '1'],
      filament_self_index: ['1', '2'],
      filament_nozzle_map: ['1', '1'],
      filament_volume_map: ['0', '0'],
      filament_extruder_variant: ['Direct Drive Standard', 'Direct Drive Standard'],
      filament_diameter_map: ['0.4', '0.4'],
      filament_diameter: ['1.75', '1.75'],
      filament_type: ['PETG', 'PLA'],
      filament_ids: ['GFG02', 'GFA00'],
      nozzle_temperature: ['245', '220'],
      nozzle_temperature_initial_layer: ['245', '220'],
    };
    const xml = sliceInfo ?? `<?xml version="1.0" encoding="UTF-8"?>
<config><plate>
  <metadata key="index" value="1"/>
  <metadata key="nozzle_volume_type" value="2"/>
  <metadata key="nozzle_diameters" value="0.4"/>
  <metadata key="multi_nozzle_diameter_mode" value="0"/>
  <filament id="1" tray_info_idx="GFG02" type="PETG" group_id="0" nozzle_diameter="0.40" volume_type="Standard"/>
  <nozzle id="0" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/>
</plate></config>`;
    return buildSynthetic3mf({ gcode, project, sliceInfo: xml, plateJson: { bed_type: 'textured_plate', filament_ids: plateIds, nozzle_diameter: 0.4 } });
  };

  // 1. Positive: PETG printed at 270 C flush with unused PLA in project passes cleanly.
  const ok = await inspectBuf(await buildPetgWithUnusedPla());
  assert.deepEqual(ok.usedFilamentPositions, [0]);
  assert.equal(ok.maxNozzleTemperature, 270);

  // 2. Negative: startup M620.10 T270 followed by M620 S1A (PLA) is refused.
  await assert.rejects(
    async () => inspectBuf(await buildPetgWithUnusedPla({ initialM6501: 'M650.1 S1', selectCmd: 'M620 S1A\nT1\nM621 S1A' })),
    /PLA nozzle temperature 270 C exceeds|contradict/i,
  );

  // 3. Negative: contradictory M650.1 S1 vs M620 S0A refuses to bind and blocks 270 C against PLA.
  await assert.rejects(
    async () => inspectBuf(await buildPetgWithUnusedPla({ initialM6501: 'M650.1 S1' })),
    /PLA nozzle temperature 270 C exceeds/i,
  );

  // 4. Negative: mismatched M620.10 A0/A1 temperatures fail to bind and block 270 C against PLA.
  await assert.rejects(
    async () => inspectBuf(await buildPetgWithUnusedPla({ a1: 'M620.10 A1 F623.628 H0.4 T245 P245 S1 V10.3938' })),
    /PLA nozzle temperature 270 C exceeds/i,
  );

  // 5. Negative: active multi-tool PETG + PLA switching to PLA (T1) at 270 C is refused.
  const dualSliceInfo = `<?xml version="1.0" encoding="UTF-8"?>
<config><plate>
  <metadata key="index" value="1"/>
  <metadata key="nozzle_volume_type" value="2"/>
  <metadata key="nozzle_diameters" value="0.4"/>
  <metadata key="multi_nozzle_diameter_mode" value="0"/>
  <filament id="1" tray_info_idx="GFG02" type="PETG" group_id="0" nozzle_diameter="0.40" volume_type="Standard"/>
  <filament id="2" tray_info_idx="GFA00" type="PLA" group_id="1" nozzle_diameter="0.40" volume_type="Standard"/>
  <nozzle id="0" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/>
  <nozzle id="1" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/>
</plate></config>`;
  await assert.rejects(
    async () => inspectBuf(await buildPetgWithUnusedPla({
      sliceInfo: dualSliceInfo,
      plateIds: [0, 1],
      extraBody: 'M620 S1A\nM620.10 A1 F623.628 H0.4 T270 P220 S1 V5.0\nT1\nM621 S1A',
    })),
    /PLA nozzle temperature 270 C exceeds/i,
  );

  // 6. Negative: PETG exceeding its own ceiling (305 C) is still refused.
  await assert.rejects(
    async () => inspectBuf(await buildPetgWithUnusedPla({
      a0: 'M620.10 A0 F623.628 H0.4 T305 P245 S1',
      a1: 'M620.10 A1 F623.628 H0.4 T305 P245 S1 V10.3938',
    })),
    /PETG nozzle temperature 305 C exceeds/i,
  );
});
