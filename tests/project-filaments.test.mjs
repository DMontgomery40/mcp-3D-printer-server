import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';

const distDir = process.env.SLICE_TEST_DIST
  ? path.resolve(process.env.SLICE_TEST_DIST)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist');

const {
  inspectProjectFilaments,
  isHeterogeneousProject,
  resolveProjectFilamentPaths,
  assertSlicedMaterialsMatchProject,
} = await import(pathToFileURL(path.join(distDir, 'slicer/project-filaments.js')).href);

async function write3mf(filePath, projectSettings, modelSettings) {
  const zip = new JSZip();
  zip.file('3D/3dmodel.model', '<?xml version="1.0"?><model><resources/><build/></model>');
  if (projectSettings !== undefined) {
    zip.file('Metadata/project_settings.config', JSON.stringify(projectSettings));
  }
  if (modelSettings !== undefined) {
    zip.file('Metadata/model_settings.config', modelSettings);
  }
  await fs.writeFile(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
}

async function seedFilamentDir(dir, profiles) {
  await fs.mkdir(dir, { recursive: true });
  const paths = {};
  for (const [filename, data] of Object.entries(profiles)) {
    const full = path.join(dir, filename);
    await fs.writeFile(full, JSON.stringify({ type: 'filament', instantiation: 'true', ...data }));
    paths[filename] = full;
  }
  return paths;
}

test('omitted load_filaments resolves heterogeneous PETG-TRANSLUCENT + TPU-90A to exact installed grades instead of multiplying default', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'proj-fila-'));
  try {
    const filaDir = path.join(root, 'filament');
    const files = await seedFilamentDir(filaDir, {
      'Generic PETG @BBL H3C.json': { name: 'Generic PETG @BBL H3C', filament_type: ['PETG'], filament_id: 'GFG99', filament_diameter: ['1.75'] },
      'Bambu PETG Translucent @BBL H3C.json': { name: 'Bambu PETG Translucent @BBL H3C', filament_type: ['PETG'], filament_id: 'GFG01', filament_diameter: ['1.75'] },
      'Bambu TPU 90A @BBL H3C.json': { name: 'Bambu TPU 90A @BBL H3C', filament_type: ['TPU'], filament_id: 'GFU03', filament_diameter: ['1.75'] },
      'Bambu TPU 75A @BBL H3C.json': { name: 'Bambu TPU 75A @BBL H3C', filament_type: ['TPU'], filament_id: 'GFU06', filament_diameter: ['2.85'] },
      'Inland PETG Translucent Clear.json': { name: 'Inland PETG Translucent Clear', filament_type: ['PETG'], filament_diameter: ['1.75'] },
    });

    const modelPath = path.join(root, 'mixed.3mf');
    await write3mf(modelPath, {
      filament_type: ['PETG-TRANSLUCENT', 'TPU-90A'],
      filament_colour: ['#FFFFFF', '#56B7E6'],
    });
    const info = await inspectProjectFilaments(modelPath, 1);
    assert.ok(info);

    // 1. Omitted load_filaments (machine default only): resolves each slot to its exact grade!
    const auto = resolveProjectFilamentPaths({
      info,
      filamentPaths: [files['Generic PETG @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      profileDirs: [filaDir],
    });
    assert.deepEqual(auto.filamentPaths, [
      files['Bambu PETG Translucent @BBL H3C.json'],
      files['Bambu TPU 90A @BBL H3C.json'],
    ]);
    assert.equal(auto.expandedFromSingle, false);

    // 2. Explicit single load_filaments on heterogeneous project is refused (never silently turns PETG into TPU or TPU into PETG).
    assert.throws(() => resolveProjectFilamentPaths({
      info,
      filamentPaths: [files['Bambu TPU 90A @BBL H3C.json']],
      explicitFilaments: true,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      profileDirs: [filaDir],
    }), /heterogeneous materials/i);

    // 3. Explicit per-slot load_filaments (human reprint override) is honored verbatim!
    const explicit = resolveProjectFilamentPaths({
      info,
      filamentPaths: [files['Generic PETG @BBL H3C.json'], files['Generic PETG @BBL H3C.json']],
      explicitFilaments: true,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      profileDirs: [filaDir],
    });
    assert.deepEqual(explicit.filamentPaths, [files['Generic PETG @BBL H3C.json'], files['Generic PETG @BBL H3C.json']]);

    // 4. Custom library preset & 2.85 mm TPU285 resolve accurately (2.85 mm never falls back to 1.75 mm TPU).
    const customAnd285 = path.join(root, 'custom285.3mf');
    await write3mf(customAnd285, {
      filament_settings_id: ['Inland PETG Translucent Clear', 'Bambu TPU 75A (2.85mm)'],
      filament_type: ['PETG', 'TPU'],
      filament_diameter: ['1.75', '2.85'],
    });
    const info285 = await inspectProjectFilaments(customAnd285, 1);
    const res285 = resolveProjectFilamentPaths({
      info: info285,
      filamentPaths: [files['Generic PETG @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      profileDirs: [filaDir],
    });
    assert.deepEqual(res285.filamentPaths, [
      files['Inland PETG Translucent Clear.json'],
      files['Bambu TPU 75A @BBL H3C.json'],
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('unresolved declared material fails closed; same-material multi-colour, colour-only, geometry-only, and multi-plate partials work cleanly', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'proj-fila-edge-'));
  try {
    const filaDir = path.join(root, 'filament');
    const files = await seedFilamentDir(filaDir, {
      'Generic PETG @BBL P1S.json': { name: 'Generic PETG @BBL P1S', filament_type: ['PETG'], filament_diameter: ['1.75'] },
      'Bambu PLA Basic @BBL P1S.json': { name: 'Bambu PLA Basic @BBL P1S', filament_type: ['PLA'], filament_diameter: ['1.75'] },
    });

    // 1. Missing TPU profile on heterogeneous PETG + TPU-90A fails closed (never substitutes Generic PETG).
    const missingTpu = path.join(root, 'missing-tpu.3mf');
    await write3mf(missingTpu, { filament_type: ['PETG', 'TPU-90A'] });
    const missingInfo = await inspectProjectFilaments(missingTpu, 1);
    assert.throws(() => resolveProjectFilamentPaths({
      info: missingInfo,
      filamentPaths: [files['Generic PETG @BBL P1S.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab P1S 0.4 nozzle',
      profileDirs: [filaDir],
    }), /slot 2.*TPU-90A/i);

    // 2. Homogeneous multi-colour PLA allows 1 explicit profile (human reprint in PETG).
    const multiPla = path.join(root, 'multi-pla.3mf');
    await write3mf(multiPla, { filament_type: ['PLA', 'PLA'], filament_colour: ['#FF0000', '#0000FF'] });
    const reprint = resolveProjectFilamentPaths({
      info: (await inspectProjectFilaments(multiPla, 1)),
      filamentPaths: [files['Generic PETG @BBL P1S.json']],
      explicitFilaments: true,
      printerPreset: 'Bambu Lab P1S 0.4 nozzle',
      profileDirs: [filaDir],
    });
    assert.equal(reprint.expandedFromSingle, true);
    assert.deepEqual(reprint.filamentPaths, [files['Generic PETG @BBL P1S.json'], files['Generic PETG @BBL P1S.json']]);

    // 3. Colour-only (missing material identity) uses machine default without blocking.
    const colorOnly = path.join(root, 'color-only.3mf');
    await write3mf(colorOnly, { filament_colour: ['#112233', '#445566'] });
    const colorRes = resolveProjectFilamentPaths({
      info: (await inspectProjectFilaments(colorOnly, 1)),
      filamentPaths: [files['Bambu PLA Basic @BBL P1S.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab P1S 0.4 nozzle',
      profileDirs: [filaDir],
    });
    assert.deepEqual(colorRes.filamentPaths, [files['Bambu PLA Basic @BBL P1S.json'], files['Bambu PLA Basic @BBL P1S.json']]);

    // 4. Geometry-only 3MF returns undefined from inspectProjectFilaments.
    const geomOnly = path.join(root, 'geom.3mf');
    await write3mf(geomOnly, undefined);
    assert.equal(await inspectProjectFilaments(geomOnly, 1), undefined);

    // 5. Multi-plate partial: plate 2 uses only slot 1 (PLA), while plate 1's unused slot 2 (TPU-90A) is uninstalled -> plate 2 succeeds!
    const multiPlate = path.join(root, 'multi-plate.3mf');
    await write3mf(
      multiPlate,
      { filament_type: ['PLA', 'TPU-90A'] },
      `<config>
        <object id="1"><metadata key="extruder" value="2"/></object>
        <object id="2"><metadata key="extruder" value="1"/></object>
        <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/></model_instance></plate>
        <plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="2"/></model_instance></plate>
      </config>`,
    );
    const p2Info = await inspectProjectFilaments(multiPlate, 2);
    const p2Res = resolveProjectFilamentPaths({
      info: p2Info,
      filamentPaths: [files['Bambu PLA Basic @BBL P1S.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab P1S 0.4 nozzle',
      profileDirs: [filaDir],
    });
    assert.equal(p2Res.filamentPaths[0], files['Bambu PLA Basic @BBL P1S.json']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('assertSlicedMaterialsMatchProject rejects flex->rigid substitution (including post-cache) unless explicit per-slot override', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'proj-fila-post-'));
  try {
    const src = path.join(root, 'model.3mf');
    const badOut = path.join(root, 'bad-sliced.3mf');
    const goodOut = path.join(root, 'good-sliced.3mf');
    await write3mf(src, { filament_type: ['PETG-TRANSLUCENT', 'TPU-90A'] });
    await write3mf(badOut, { filament_type: ['PETG', 'PETG'], filament_settings_id: ['Generic PETG @BBL H3C', 'Generic PETG @BBL H3C'] });
    await write3mf(goodOut, { filament_type: ['PETG', 'TPU'], filament_settings_id: ['Generic PETG @BBL H3C', 'Bambu TPU 90A @BBL H3C'] });

    await assert.rejects(
      () => assertSlicedMaterialsMatchProject(src, badOut, 1, false),
      /slot 2 declared TPU-90A but sliced as Generic PETG/i,
    );
    await assert.doesNotReject(() => assertSlicedMaterialsMatchProject(src, goodOut, 1, false));
    await assert.doesNotReject(() => assertSlicedMaterialsMatchProject(src, badOut, 1, true));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('hardening: distinct TPU hardnesses, filled vs unfilled, support, Tier 3 specialty guard, user preset precedence, inherited @base leaves, 0-slot process-only, filament_ids plural & generic GFG99', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'proj-fila-hard-'));
  try {
    const sysDir = path.join(root, 'system');
    const userDir = path.join(root, 'user');
    const sys = await seedFilamentDir(sysDir, {
      'fdm_filament_tpu285_base.json': {
        name: 'fdm_filament_tpu285_base',
        instantiation: 'false',
        filament_type: ['TPU'],
        filament_id: 'GFU06',
        filament_diameter: ['2.85'],
      },
      'Bambu TPU 75A @BBL H3C.json': {
        name: 'Bambu TPU 75A @BBL H3C',
        inherits: 'fdm_filament_tpu285_base',
        compatible_printers: ['Bambu Lab H3C 0.4 nozzle'],
      },
      'Bambu PLA Aero @BBL H3C.json': { name: 'Bambu PLA Aero @BBL H3C', filament_type: ['PLA'], filament_id: 'GFA11', filament_diameter: ['1.75'] },
      'Bambu PLA Silk @BBL H3C.json': { name: 'Bambu PLA Silk @BBL H3C', filament_type: ['PLA'], filament_id: 'GFA05', filament_diameter: ['1.75'] },
      'Bambu PLA Basic @BBL H3C.json': { name: 'Bambu PLA Basic @BBL H3C', filament_type: ['PLA'], filament_id: 'GFA00', filament_diameter: ['1.75'] },
      'Bambu PLA-CF @BBL H3C.json': { name: 'Bambu PLA-CF @BBL H3C', filament_type: ['PLA-CF'], filament_id: 'GFA50', filament_diameter: ['1.75'] },
      'Bambu Support For PLA @BBL H3C.json': { name: 'Bambu Support For PLA @BBL H3C', filament_type: ['PLA'], filament_id: 'GFS05', filament_diameter: ['1.75'] },
      'Bambu TPU 85A @BBL H3C.json': { name: 'Bambu TPU 85A @BBL H3C', filament_type: ['TPU'], filament_id: 'GFU04', filament_diameter: ['1.75'] },
      'Bambu TPU 95A HF @BBL H3C.json': { name: 'Bambu TPU 95A HF @BBL H3C', filament_type: ['TPU'], filament_id: 'GFU00', filament_diameter: ['1.75'] },
      'Bambu TPU for AMS @BBL H3C.json': { name: 'Bambu TPU for AMS @BBL H3C', filament_type: ['TPU-AMS'], filament_id: 'GFU02', filament_diameter: ['1.75'] },
      'Generic TPU @BBL H3C.json': { name: 'Generic TPU @BBL H3C', filament_type: ['TPU'], filament_id: 'GFU99', filament_diameter: ['1.75'] },
      'Generic PETG @BBL H3C.json': { name: 'Generic PETG @BBL H3C', filament_type: ['PETG'], filament_id: 'GFG99', filament_diameter: ['1.75'] },
      'Bambu PETG Translucent @BBL H3C.json': { name: 'Bambu PETG Translucent @BBL H3C', filament_type: ['PETG'], filament_id: 'GFG01', filament_diameter: ['1.75'] },
    });
    const usr = await seedFilamentDir(userDir, {
      'Inland PETG Translucent Clear.json': {
        name: 'Inland PETG Translucent Clear',
        filament_type: ['PETG'],
        filament_id: 'GFG99',
        filament_diameter: ['1.75'],
      },
      'Bambu PLA Basic @BBL H3C.json': {
        name: 'Bambu PLA Basic @BBL H3C',
        filament_type: ['PLA'],
        filament_id: 'GFA00',
        filament_diameter: ['1.75'],
      },
    });

    // 1. Distinct TPU hardnesses (85A vs 95A via legacy GFU01 alias) never collapse.
    const twoTpu = path.join(root, 'two-tpu.3mf');
    await write3mf(twoTpu, {
      filament_settings_id: ['Bambu TPU 85A @BBL H3C', 'Bambu TPU 95A @BBL H3C'],
      filament_type: ['TPU', 'TPU'],
      filament_ids: ['GFU04', 'GFU01'],
    });
    const twoTpuInfo = await inspectProjectFilaments(twoTpu, 1);
    const twoTpuRes = resolveProjectFilamentPaths({
      info: twoTpuInfo,
      filamentPaths: [sys['Generic TPU @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      systemDirs: [sysDir],
      userDirs: [userDir],
    });
    assert.deepEqual(twoTpuRes.filamentPaths, [
      sys['Bambu TPU 85A @BBL H3C.json'],
      sys['Bambu TPU 95A HF @BBL H3C.json'],
    ]);

    // Post-cache/post-slice guard rejects collapsing two TPU hardnesses to one grade or generic TPU.
    const collapsedTpu = path.join(root, 'collapsed-tpu.3mf');
    await write3mf(collapsedTpu, {
      filament_settings_id: ['Generic TPU @BBL H3C', 'Generic TPU @BBL H3C'],
      filament_type: ['TPU', 'TPU'],
      filament_ids: ['GFU99', 'GFU99'],
    });
    await assert.rejects(
      () => assertSlicedMaterialsMatchProject(twoTpu, collapsedTpu, 1, false),
      /slot 1 declared.*TPU 85A/i,
    );

    // 2. Filled vs unfilled (PLA vs PLA-CF) + Support + Tier 3 alphabetical guard (never picks PLA Aero/Silk for plain PLA).
    const filledAndSupport = path.join(root, 'filled-support.3mf');
    await write3mf(filledAndSupport, {
      filament_type: ['PLA', 'PLA-CF', 'Support For PLA'],
    });
    const fsInfo = await inspectProjectFilaments(filledAndSupport, 1);
    const fsRes = resolveProjectFilamentPaths({
      info: fsInfo,
      filamentPaths: [sys['Generic PETG @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      systemDirs: [sysDir],
      userDirs: [userDir],
    });
    assert.deepEqual(fsRes.filamentPaths, [
      usr['Bambu PLA Basic @BBL H3C.json'], // Tier 3 picks standard PLA Basic (user copy), NEVER PLA Aero or PLA Silk
      sys['Bambu PLA-CF @BBL H3C.json'],
      sys['Bambu Support For PLA @BBL H3C.json'],
    ]);

    // 3. Dynamic inherited @base profile (2.85mm TPU 75A leaf inherits diameter & filament_id from @base).
    const inh285 = path.join(root, 'inh-285.3mf');
    await write3mf(inh285, {
      filament_ids: ['GFU06'],
      filament_type: ['TPU'],
    });
    const inhRes = resolveProjectFilamentPaths({
      info: (await inspectProjectFilaments(inh285, 1)),
      filamentPaths: [sys['Generic PETG @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      systemDirs: [sysDir],
      userDirs: [userDir],
    });
    assert.deepEqual(inhRes.filamentPaths, [sys['Bambu TPU 75A @BBL H3C.json']]);

    // 4. Studio plural filament_ids with generic GFG99 must NOT erase specific user preset name or Bambu PETG Translucent!
    const pluralGfg99 = path.join(root, 'plural-gfg99.3mf');
    await write3mf(pluralGfg99, {
      filament_settings_id: ['Inland PETG Translucent Clear', 'Bambu PETG Translucent'],
      filament_type: ['PETG', 'PETG'],
      filament_ids: ['GFG99', 'GFG99'],
    });
    const gfgInfo = await inspectProjectFilaments(pluralGfg99, 1);
    assert.equal(gfgInfo.slots[0].filamentId, 'GFG99');
    const gfgRes = resolveProjectFilamentPaths({
      info: gfgInfo,
      filamentPaths: [sys['Generic PETG @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      systemDirs: [sysDir],
      userDirs: [userDir],
    });
    assert.deepEqual(gfgRes.filamentPaths, [
      usr['Inland PETG Translucent Clear.json'],
      sys['Bambu PETG Translucent @BBL H3C.json'],
    ]);

    // 5. Legacy GFL00 alias resolves to Bambu PLA Basic (GFA00) with user preset precedence.
    const alias3mf = path.join(root, 'alias-gfl00.3mf');
    await write3mf(alias3mf, { filament_ids: ['GFL00'] });
    const aliasRes = resolveProjectFilamentPaths({
      info: (await inspectProjectFilaments(alias3mf, 1)),
      filamentPaths: [sys['Generic PETG @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      systemDirs: [sysDir],
      userDirs: [userDir],
    });
    assert.deepEqual(aliasRes.filamentPaths, [usr['Bambu PLA Basic @BBL H3C.json']]);

    // 6. 0-slot process-only project_settings.config returns undefined without throwing (preserves saved process choices).
    const processOnly = path.join(root, 'process-only.3mf');
    await write3mf(processOnly, { layer_height: '0.16', wall_loops: '3' });
    assert.equal(await inspectProjectFilaments(processOnly, 1), undefined);

    // 7. Printer compatibility ranks ahead of user-preset preference (an A1 user preset never beats a compatible H3C bundled preset).
    const crossSysDir = path.join(root, 'cross-sys');
    const crossUserDir = path.join(root, 'cross-user');
    const crossSys = await seedFilamentDir(crossSysDir, {
      'Bambu PLA Basic @BBL H3C.json': {
        name: 'Bambu PLA Basic @BBL H3C',
        filament_type: ['PLA'],
        filament_id: 'GFA00',
        filament_diameter: ['1.75'],
        compatible_printers: ['Bambu Lab H3C 0.4 nozzle'],
      },
    });
    await seedFilamentDir(crossUserDir, {
      'Bambu PLA Basic @BBL A1.json': {
        name: 'Bambu PLA Basic @BBL A1',
        filament_type: ['PLA'],
        filament_id: 'GFA00',
        filament_diameter: ['1.75'],
        compatible_printers: ['Bambu Lab A1 0.4 nozzle'],
      },
    });
    const cross3mf = path.join(root, 'cross-printer-user.3mf');
    await write3mf(cross3mf, {
      filament_settings_id: ['Bambu PLA Basic @BBL H3C'],
      filament_type: ['PLA'],
      filament_ids: ['GFA00'],
    });
    const crossRes = resolveProjectFilamentPaths({
      info: (await inspectProjectFilaments(cross3mf, 1)),
      filamentPaths: [sys['Generic PETG @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      systemDirs: [crossSysDir],
      userDirs: [crossUserDir],
    });
    assert.deepEqual(crossRes.filamentPaths, [crossSys['Bambu PLA Basic @BBL H3C.json']]);

    // 8. Implicit slot-1 assignment (absent or extruder="0") counts as used alongside slot 2 so heterogeneous PLA+TPU stays heterogeneous.
    const implicitSlot1 = path.join(root, 'implicit-slot1.3mf');
    await write3mf(
      implicitSlot1,
      {
        filament_type: ['PLA', 'TPU'],
        filament_ids: ['GFA00', 'GFU04'],
      },
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><part id="1" subtype="normal_part"><metadata key="extruder" value="0"/></part></object>
  <object id="2"><part id="2" subtype="normal_part"><metadata key="extruder" value="2"/></part></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/></model_instance><model_instance><metadata key="object_id" value="2"/></model_instance></plate>
</config>`,
    );
    const implicitInfo = await inspectProjectFilaments(implicitSlot1, 1);
    assert.ok(implicitInfo?.usedSlots?.has(1) && implicitInfo?.usedSlots?.has(2));
    assert.equal(isHeterogeneousProject(implicitInfo.slots, implicitInfo.usedSlots), true);
    const implicitRes = resolveProjectFilamentPaths({
      info: implicitInfo,
      filamentPaths: [sys['Bambu TPU 85A @BBL H3C.json']],
      explicitFilaments: false,
      printerPreset: 'Bambu Lab H3C 0.4 nozzle',
      systemDirs: [sysDir],
      userDirs: [userDir],
    });
    assert.deepEqual(implicitRes.filamentPaths, [
      usr['Bambu PLA Basic @BBL H3C.json'],
      sys['Bambu TPU 85A @BBL H3C.json'],
    ]);

    // 9. Single-volume Studio 3MF: conflicting stale part extruder=1 on a TPU object (object extruder=3)
    // must follow Studio bbs_3mf.cpp semantics and preserve slot 3 (plus implicit slot 1 on an unassigned object).
    const studioConflict = path.join(root, 'studio-single-volume-conflict.3mf');
    const studioZip = new JSZip();
    studioZip.file(
      '3D/3dmodel.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="1" type="model"><components><component p:path="/3D/Objects/o1.model" objectid="101"/></components></object>
    <object id="2" type="model"><components><component p:path="/3D/Objects/o2.model" objectid="102"/></components></object>
    <object id="3" type="model"><components><component p:path="/3D/Objects/o3.model" objectid="103"/></components></object>
  </resources>
  <build><item objectid="1"/><item objectid="2"/><item objectid="3"/></build>
</model>`,
    );
    const meshStub = (id) => `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="${id}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources>
</model>`;
    studioZip.file('3D/Objects/o1.model', meshStub('101'));
    studioZip.file('3D/Objects/o2.model', meshStub('102'));
    studioZip.file('3D/Objects/o3.model', meshStub('103'));
    studioZip.file(
      'Metadata/project_settings.config',
      JSON.stringify({
        filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
        filament_type: ['PLA', 'PETG', 'TPU'],
        filament_ids: ['GFA00', 'GFG01', 'GFU04'],
      }),
    );
    studioZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><part id="101" subtype="normal_part"><metadata key="extruder" value="0"/></part></object>
  <object id="2"><metadata key="extruder" value="3"/><part id="102" subtype="normal_part"><metadata key="extruder" value="1"/></part></object>
  <object id="3"><metadata key="extruder" value="2"/><part id="103" subtype="normal_part"><metadata key="extruder" value="2"/></part></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/></model_instance><model_instance><metadata key="object_id" value="2"/></model_instance></plate>
  <plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="3"/></model_instance></plate>
</config>`,
    );
    await fs.writeFile(studioConflict, await studioZip.generateAsync({ type: 'nodebuffer' }));
    const conflictInfo = await inspectProjectFilaments(studioConflict, 1);
    assert.deepEqual([...(conflictInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 3]);
    assert.equal(isHeterogeneousProject(conflictInfo.slots, conflictInfo.usedSlots), true);
    // Missing TPU profile must reject instead of silently substituting PLA.
    const plaOnlyDir = path.join(root, 'pla-only-sys');
    const plaOnly = await seedFilamentDir(plaOnlyDir, {
      'Bambu PLA Basic @BBL H3C.json': {
        name: 'Bambu PLA Basic @BBL H3C',
        filament_type: ['PLA'],
        filament_id: 'GFA00',
        filament_diameter: ['1.75'],
      },
    });
    assert.throws(
      () => resolveProjectFilamentPaths({
        info: conflictInfo,
        filamentPaths: [plaOnly['Bambu PLA Basic @BBL H3C.json']],
        explicitFilaments: false,
        printerPreset: 'Bambu Lab H3C 0.4 nozzle',
        systemDirs: [plaOnlyDir],
        userDirs: [],
      }),
      /slot 3|TPU/i,
    );
    // Explicit single PLA override must also reject on the heterogeneous plate.
    assert.throws(
      () => resolveProjectFilamentPaths({
        info: conflictInfo,
        filamentPaths: [plaOnly['Bambu PLA Basic @BBL H3C.json']],
        explicitFilaments: true,
        printerPreset: 'Bambu Lab H3C 0.4 nozzle',
        systemDirs: [sysDir],
        userDirs: [userDir],
      }),
      /expects 3 filament profiles|heterogeneous|distinct materials/i,
    );
    // All-PLA sliced output must be rejected by assertSlicedMaterialsMatchProject.
    const allPlaOut = path.join(root, 'studio-all-pla-out.3mf');
    await write3mf(allPlaOut, {
      filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PLA Basic @BBL H3C', 'Bambu PLA Basic @BBL H3C'],
      filament_type: ['PLA', 'PLA', 'PLA'],
      filament_ids: ['GFA00', 'GFA00', 'GFA00'],
    });
    await assert.rejects(
      () => assertSlicedMaterialsMatchProject(studioConflict, allPlaOut, 1, false),
      /slot 3.*TPU/i,
    );

    // 10. Partial assembly metadata: component 3 overrides features to PLA slot 1, component 7 is omitted from <part>
    // and inherits object TPU slot 3, while component 8 is an explicit negative_part and stays excluded.
    const partialAsm = path.join(root, 'studio-partial-assembly.3mf');
    const partialZip = new JSZip();
    partialZip.file(
      '3D/3dmodel.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="4" type="model">
      <components>
        <component p:path="/3D/Objects/o3.model" objectid="3"/>
        <component p:path="/3D/Objects/o7.model" objectid="7"/>
        <component p:path="/3D/Objects/o8.model" objectid="8"/>
      </components>
    </object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
    );
    partialZip.file('3D/Objects/o3.model', meshStub('3'));
    partialZip.file('3D/Objects/o7.model', meshStub('7'));
    partialZip.file('3D/Objects/o8.model', meshStub('8'));
    partialZip.file(
      'Metadata/project_settings.config',
      JSON.stringify({
        filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
        filament_type: ['PLA', 'PETG', 'TPU'],
        filament_ids: ['GFA00', 'GFG01', 'GFU04'],
      }),
    );
    partialZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="4">
    <metadata key="extruder" value="3"/>
    <part id="3" subtype="normal_part">
      <metadata key="wall_filament" value="1"/>
      <metadata key="sparse_infill_filament" value="1"/>
      <metadata key="solid_infill_filament" value="1"/>
    </part>
    <part id="8" subtype="negative_part">
      <metadata key="extruder" value="2"/>
    </part>
  </object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="4"/></model_instance></plate>
</config>`,
    );
    await fs.writeFile(partialAsm, await partialZip.generateAsync({ type: 'nodebuffer' }));
    const partialInfo = await inspectProjectFilaments(partialAsm, 1);
    assert.deepEqual([...(partialInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 3]);
    assert.equal(isHeterogeneousProject(partialInfo.slots, partialInfo.usedSlots), true);
    assert.throws(
      () => resolveProjectFilamentPaths({
        info: partialInfo,
        filamentPaths: [plaOnly['Bambu PLA Basic @BBL H3C.json']],
        explicitFilaments: false,
        printerPreset: 'Bambu Lab H3C 0.4 nozzle',
        systemDirs: [plaOnlyDir],
        userDirs: [],
      }),
      /slot 3|TPU/i,
    );
    assert.throws(
      () => resolveProjectFilamentPaths({
        info: partialInfo,
        filamentPaths: [plaOnly['Bambu PLA Basic @BBL H3C.json']],
        explicitFilaments: true,
        printerPreset: 'Bambu Lab H3C 0.4 nozzle',
        systemDirs: [sysDir],
        userDirs: [userDir],
      }),
      /expects 3 filament profiles|heterogeneous|distinct materials/i,
    );
    await assert.rejects(
      () => assertSlicedMaterialsMatchProject(partialAsm, allPlaOut, 1, false),
      /slot 3.*TPU/i,
    );

    // 11. Enabled support interface filament (PLA slot 1 + Support For PLA slot 2) stays in usedSlots and heterogeneous.
    const supportIf = path.join(root, 'support-interface.3mf');
    await write3mf(
      supportIf,
      {
        filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu Support For PLA @BBL H3C'],
        filament_type: ['PLA', 'Support For PLA'],
        filament_ids: ['GFA00', 'GFS00'],
        enable_support: '1',
        support_interface_filament: '2',
      },
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"/></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/></model_instance></plate>
</config>`,
    );
    const supportInfo = await inspectProjectFilaments(supportIf, 1);
    assert.deepEqual([...(supportInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 2]);
    assert.equal(isHeterogeneousProject(supportInfo.slots, supportInfo.usedSlots), true);

    // 12. Painted TPU (paint_color="0C" -> state 3) on a PLA object is detected through canonical plateFilaments delegation.
    const paintedTpu = path.join(root, 'painted-tpu.3mf');
    const paintedZip = new JSZip();
    paintedZip.file(
      '3D/3dmodel.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="4" type="model"><components><component p:path="/3D/Objects/o4.model" objectid="1"/></components></object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
    );
    paintedZip.file(
      '3D/Objects/o4.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="2" paint_color="0C"/></triangles></mesh></object></resources>
</model>`,
    );
    paintedZip.file(
      'Metadata/project_settings.config',
      JSON.stringify({
        filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
        filament_type: ['PLA', 'PETG', 'TPU'],
        filament_ids: ['GFA00', 'GFG01', 'GFU04'],
      }),
    );
    paintedZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="4"><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"/></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="4"/></model_instance></plate>
</config>`,
    );
    await fs.writeFile(paintedTpu, await paintedZip.generateAsync({ type: 'nodebuffer' }));
    const paintedInfo = await inspectProjectFilaments(paintedTpu, 1);
    assert.deepEqual([...(paintedInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 3]);
    assert.equal(isHeterogeneousProject(paintedInfo.slots, paintedInfo.usedSlots), true);

    // 13. Cross-file component ID collision: two sub-models both define objectid="3" (one inherits TPU, one fully painted PLA).
    // Both component orders must return [1, 3] and reject missing TPU / single PLA / all-PLA substitution.
    for (const reverseOrder of [false, true]) {
      const collidePath = path.join(root, `collide-${reverseOrder ? 'rev' : 'fwd'}.3mf`);
      const collideZip = new JSZip();
      const compA = '<component p:path="/3D/Objects/a.model" objectid="3"/>';
      const compB = '<component p:path="/3D/Objects/b.model" objectid="3"/>';
      collideZip.file(
        '3D/3dmodel.model',
        `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="4" type="model"><components>${reverseOrder ? compB + compA : compA + compB}</components></object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
      );
      collideZip.file(
        '3D/Objects/a.model',
        `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="3" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources>
</model>`,
      );
      collideZip.file(
        '3D/Objects/b.model',
        `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="3" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2" paint_color="4"/></triangles></mesh></object></resources>
</model>`,
      );
      collideZip.file(
        'Metadata/project_settings.config',
        JSON.stringify({
          filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
          filament_type: ['PLA', 'PETG', 'TPU'],
          filament_ids: ['GFA00', 'GFG01', 'GFU04'],
        }),
      );
      collideZip.file(
        'Metadata/model_settings.config',
        `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="4"><metadata key="extruder" value="3"/></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="4"/></model_instance></plate>
</config>`,
      );
      await fs.writeFile(collidePath, await collideZip.generateAsync({ type: 'nodebuffer' }));
      const collideInfo = await inspectProjectFilaments(collidePath, 1);
      assert.deepEqual([...(collideInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 3]);
      assert.equal(isHeterogeneousProject(collideInfo.slots, collideInfo.usedSlots), true);
      await assert.rejects(
        () => assertSlicedMaterialsMatchProject(collidePath, allPlaOut, 1, false),
        /slot 3.*TPU/i,
      );
    }

    // 14. Partial instance_id metadata: PLA object specifies instance_id="0", while TPU object omits instance_id
    // with copy 0 printable="0" and copy 1 printable="1". Must keep printable TPU copy -> [1, 3].
    const partialInst = path.join(root, 'partial-instance-id.3mf');
    const partialInstZip = new JSZip();
    partialInstZip.file(
      '3D/3dmodel.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
    <object id="2" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
  </resources>
  <build><item objectid="1" printable="1"/><item objectid="2" printable="0"/><item objectid="2" printable="1"/></build>
</model>`,
    );
    partialInstZip.file(
      'Metadata/project_settings.config',
      JSON.stringify({
        filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
        filament_type: ['PLA', 'PETG', 'TPU'],
        filament_ids: ['GFA00', 'GFG01', 'GFU04'],
      }),
    );
    partialInstZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><metadata key="extruder" value="1"/></object>
  <object id="2"><metadata key="extruder" value="3"/></object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance>
    <model_instance><metadata key="object_id" value="2"/></model_instance>
    <model_instance><metadata key="object_id" value="2"/></model_instance>
  </plate>
</config>`,
    );
    await fs.writeFile(partialInst, await partialInstZip.generateAsync({ type: 'nodebuffer' }));
    const partialInstInfo = await inspectProjectFilaments(partialInst, 1);
    assert.deepEqual([...(partialInstInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 3]);
    assert.equal(isHeterogeneousProject(partialInstInfo.slots, partialInstInfo.usedSlots), true);

    // 15. Oversized project_settings.config (> 8 MiB) preserves support_interface_filament and single-volume TPU rules.
    const bigSettingsPath = path.join(root, 'big-project-settings.3mf');
    const bigSettingsZip = new JSZip();
    bigSettingsZip.file(
      '3D/3dmodel.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <resources>
    <object id="1" type="model"><components><component p:path="/3D/Objects/o1.model" objectid="101"/></components></object>
  </resources>
  <build><item objectid="1"/></build>
</model>`,
    );
    bigSettingsZip.file('3D/Objects/o1.model', meshStub('101'));
    const bigCfg = JSON.stringify({
      filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu Support For PLA @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
      filament_type: ['PLA', 'Support For PLA', 'TPU'],
      filament_ids: ['GFA00', 'GFS00', 'GFU04'],
      enable_support: '1',
      support_interface_filament: '2',
      padding: 'x'.repeat(8 * 1024 * 1024 + 64),
    });
    assert.ok(Buffer.byteLength(bigCfg, 'utf8') > 8 * 1024 * 1024);
    bigSettingsZip.file('Metadata/project_settings.config', bigCfg);
    bigSettingsZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><metadata key="extruder" value="3"/><part id="101" subtype="normal_part"><metadata key="extruder" value="1"/></part></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/></model_instance></plate>
</config>`,
    );
    await fs.writeFile(bigSettingsPath, await bigSettingsZip.generateAsync({ type: 'nodebuffer' }));
    const bigSettingsInfo = await inspectProjectFilaments(bigSettingsPath, 1);
    assert.deepEqual([...(bigSettingsInfo?.usedSlots ?? [])].sort((a, b) => a - b), [2, 3]);
    assert.equal(isHeterogeneousProject(bigSettingsInfo.slots, bigSettingsInfo.usedSlots), true);

    // 16. Disabled unconfigured copy on plate 1 must not inherit plate 2's printable copy materials/support/layer ranges.
    const { listModelPlates } = await import(pathToFileURL(path.join(distDir, 'counterpart/model-plates.js')).href);
    const disabledUnconfPath = path.join(root, 'disabled-unconfigured-copy.3mf');
    const disabledUnconfZip = new JSZip();
    disabledUnconfZip.file(
      '3D/3dmodel.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="5" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
  </resources>
  <build><item objectid="5" printable="0"/><item objectid="5" printable="1"/></build>
</model>`,
    );
    disabledUnconfZip.file(
      'Metadata/project_settings.config',
      JSON.stringify({
        filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu Support For PLA @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
        filament_type: ['PLA', 'Support For PLA', 'TPU'],
        filament_ids: ['GFA00', 'GFS00', 'GFU04'],
        enable_support: '1',
        support_interface_filament: '2',
      }),
    );
    disabledUnconfZip.file(
      'Metadata/layer_config_ranges.xml',
      `<objects><object id="1"><range min_z="0" max_z="5"><option opt_key="extruder">3</option></range></object></objects>`,
    );
    disabledUnconfZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="5"/><metadata key="instance_id" value="0"/></model_instance></plate>
  <plate><metadata key="plater_id" value="2"/><model_instance><metadata key="object_id" value="5"/><metadata key="instance_id" value="1"/></model_instance></plate>
</config>`,
    );
    await fs.writeFile(disabledUnconfPath, await disabledUnconfZip.generateAsync({ type: 'nodebuffer' }));
    const listed = await listModelPlates(disabledUnconfPath);
    assert.deepEqual(listed.plates[0].filaments.map((f) => f.index), []);
    assert.deepEqual(listed.plates[1].filaments.map((f) => f.index), [1, 2, 3]);

    // 17. Nested components (both root-only and external sub-model) preserve painted TPU (paint_color="0C" -> state 3).
    for (const external of [false, true]) {
      const nestedPath = path.join(root, `nested-painted-${external ? 'ext' : 'root'}.3mf`);
      const nestedZip = new JSZip();
      if (external) {
        nestedZip.file(
          '3D/3dmodel.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="4" type="model"><components>
      <component p:path="/3D/Objects/body.model" objectid="10"/>
      <component p:path="/3D/Objects/asm.model" objectid="11"/>
    </components></object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
        );
        nestedZip.file(
          '3D/Objects/body.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="10" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources>
</model>`,
        );
        nestedZip.file(
          '3D/Objects/asm.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <resources><object id="11" type="model"><components><component p:path="/3D/Objects/leaf.model" objectid="20"/></components></object></resources>
</model>`,
        );
        nestedZip.file(
          '3D/Objects/leaf.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="20" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2" paint_color="0C"/></triangles></mesh></object></resources>
</model>`,
        );
      } else {
        nestedZip.file(
          '3D/3dmodel.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="10" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
    <object id="20" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2" paint_color="0C"/></triangles></mesh></object>
    <object id="11" type="model"><components><component objectid="20"/></components></object>
    <object id="4" type="model"><components><component objectid="10"/><component objectid="11"/></components></object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
        );
      }
      nestedZip.file(
        'Metadata/project_settings.config',
        JSON.stringify({
          filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
          filament_type: ['PLA', 'PETG', 'TPU'],
          filament_ids: ['GFA00', 'GFG01', 'GFU04'],
        }),
      );
      nestedZip.file(
        'Metadata/model_settings.config',
        `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="4"><metadata key="extruder" value="1"/></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="4"/></model_instance></plate>
</config>`,
      );
      await fs.writeFile(nestedPath, await nestedZip.generateAsync({ type: 'nodebuffer' }));
      const nestedInfo = await inspectProjectFilaments(nestedPath, 1);
      assert.deepEqual([...(nestedInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 3]);
      assert.equal(isHeterogeneousProject(nestedInfo.slots, nestedInfo.usedSlots), true);
      await assert.rejects(
        () => assertSlicedMaterialsMatchProject(nestedPath, allPlaOut, 1, false),
        /slot 3.*TPU/i,
      );
      const nestedListed = await listModelPlates(nestedPath);
      assert.deepEqual(nestedListed.plates[0].filaments.map((f) => f.index), [1, 3]);
      assert.equal(nestedListed.plates[0].filaments_complete, true);
    }

    // 18. Cross-file colliding component object_id exports unique, stable part IDs ("1/3" and "1/3/2") in partMeshes.
    const { partMeshes } = await import(pathToFileURL(path.join(distDir, 'counterpart/part-meshes.js')).href);
    const outDir = path.join(root, 'part-meshes-out');
    await fs.mkdir(outDir, { recursive: true });
    const exportedCollide = await partMeshes({ three_mf_path: path.join(root, 'collide-fwd.3mf'), out_dir: outDir });
    assert.deepEqual(exportedCollide.parts.map((p) => p.id), ['1/3', '1/3/2']);
    assert.equal(exportedCollide.skipped?.length ?? 0, 0);

    // 19. Cross-plate partial instance_id: plate 1 has unspecified TPU copy, plate 2 explicitly owns printable copy 1,
    // while copy 0 is disabled. Plate 1 must only keep [1] and build_items [0, 1] without stealing copy 1 from plate 2.
    const crossPlateInst = path.join(root, 'cross-plate-partial-inst.3mf');
    const crossPlateZip = new JSZip();
    crossPlateZip.file(
      '3D/3dmodel.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
    <object id="2" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
  </resources>
  <build><item objectid="1" printable="1"/><item objectid="2" printable="0"/><item objectid="2" printable="1"/></build>
</model>`,
    );
    crossPlateZip.file(
      'Metadata/project_settings.config',
      JSON.stringify({
        filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
        filament_type: ['PLA', 'PETG', 'TPU'],
        filament_ids: ['GFA00', 'GFG01', 'GFU04'],
      }),
    );
    crossPlateZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><metadata key="extruder" value="1"/></object>
  <object id="2"><metadata key="extruder" value="3"/></object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance>
    <model_instance><metadata key="object_id" value="2"/></model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="2"/>
    <model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="1"/></model_instance>
  </plate>
</config>`,
    );
    await fs.writeFile(crossPlateInst, await crossPlateZip.generateAsync({ type: 'nodebuffer' }));
    const cp1Info = await inspectProjectFilaments(crossPlateInst, 1);
    assert.deepEqual([...(cp1Info?.usedSlots ?? [])].sort((a, b) => a - b), [1]);
    const cpListed = await listModelPlates(crossPlateInst);
    assert.deepEqual(cpListed.plates.map((p) => p.build_items), [[0, 1], [2]]);
    assert.deepEqual(cpListed.plates[0].filaments.map((f) => f.index), [1]);
    assert.deepEqual(cpListed.plates[1].filaments.map((f) => f.index), [3]);
    const cpExport = await partMeshes({ three_mf_path: crossPlateInst, out_dir: outDir });
    assert.deepEqual(cpExport.parts.map((p) => p.id), ['1/1', '3/2']);

    // 20. XML plate ordering (2, 1, 3) with ambiguous unspecified TPU on plates 1 and 2, explicit copy 2 on plate 3,
    // copy 0 disabled and copy 1 printable: both listing and guard must agree ([1, 3] on plates 1 and 2, [3] on plate 3)
    // and reject missing TPU / single PLA / all-PLA on plate 2 while keeping disjoint build_items.
    const unorderedPlates = path.join(root, 'unordered-plates-2-1-3.3mf');
    const unorderedZip = new JSZip();
    unorderedZip.file(
      '3D/3dmodel.model',
      `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
    <object id="2" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
  </resources>
  <build>
    <item objectid="1" printable="1"/>
    <item objectid="1" printable="1"/>
    <item objectid="2" printable="0"/>
    <item objectid="2" printable="1"/>
    <item objectid="2" printable="1"/>
  </build>
</model>`,
    );
    unorderedZip.file(
      'Metadata/project_settings.config',
      JSON.stringify({
        filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
        filament_type: ['PLA', 'PETG', 'TPU'],
        filament_ids: ['GFA00', 'GFG01', 'GFU04'],
      }),
    );
    unorderedZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><metadata key="extruder" value="1"/></object>
  <object id="2"><metadata key="extruder" value="3"/></object>
  <plate>
    <metadata key="plater_id" value="2"/>
    <model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="1"/></model_instance>
    <model_instance><metadata key="object_id" value="2"/></model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="1"/>
    <model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance>
    <model_instance><metadata key="object_id" value="2"/></model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="3"/>
    <model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="2"/></model_instance>
  </plate>
</config>`,
    );
    await fs.writeFile(unorderedPlates, await unorderedZip.generateAsync({ type: 'nodebuffer' }));
    const uListed = await listModelPlates(unorderedPlates);
    assert.deepEqual(uListed.plates.map((p) => p.filaments.map((f) => f.index)), [[1, 3], [1, 3], [3]]);
    assert.deepEqual(uListed.plates.map((p) => p.build_items), [[0, 2], [1, 3], [4]]);
    for (const [pNum, expected] of [[1, [1, 3]], [2, [1, 3]], [3, [3]]]) {
      const infoP = await inspectProjectFilaments(unorderedPlates, pNum);
      assert.deepEqual([...(infoP?.usedSlots ?? [])].sort((a, b) => a - b), expected);
    }
    const uPlate2Info = await inspectProjectFilaments(unorderedPlates, 2);
    assert.throws(
      () => resolveProjectFilamentPaths({
        info: uPlate2Info,
        filamentPaths: [plaOnly['Bambu PLA Basic @BBL H3C.json']],
        explicitFilaments: false,
        printerPreset: 'Bambu Lab H3C 0.4 nozzle',
        systemDirs: [plaOnlyDir],
        userDirs: [],
      }),
      /slot 3|TPU/i,
    );
    assert.throws(
      () => resolveProjectFilamentPaths({
        info: uPlate2Info,
        filamentPaths: [plaOnly['Bambu PLA Basic @BBL H3C.json']],
        explicitFilaments: true,
        printerPreset: 'Bambu Lab H3C 0.4 nozzle',
        systemDirs: [sysDir],
        userDirs: [userDir],
      }),
      /expects 3 filament profiles|heterogeneous|distinct materials/i,
    );
    await assert.rejects(
      () => assertSlicedMaterialsMatchProject(unorderedPlates, allPlaOut, 2, false),
      /slot 3.*TPU/i,
    );

    // 21. Missing, empty, wrong-object-ID, empty <mesh/>, and empty <triangles/> component sub-models (both nested and direct) fail closed.
    for (const direct of [false, true]) {
    for (const defect of ['missing', 'empty', 'wrong_id', 'empty_mesh', 'empty_triangles']) {
      const badNestedPath = path.join(root, `bad-${direct ? 'direct' : 'nested'}-${defect}.3mf`);
      const badNestedZip = new JSZip();
      if (direct) {
        badNestedZip.file(
          '3D/3dmodel.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="4" type="model"><components>
      <component p:path="/3D/Objects/body.model" objectid="10"/>
      <component p:path="/3D/Objects/leaf.model" objectid="20"/>
    </components></object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
        );
      } else {
        badNestedZip.file(
          '3D/3dmodel.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="4" type="model"><components>
      <component p:path="/3D/Objects/body.model" objectid="10"/>
      <component p:path="/3D/Objects/asm.model" objectid="11"/>
    </components></object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
        );
        badNestedZip.file(
          '3D/Objects/asm.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
  <resources><object id="11" type="model"><components><component p:path="/3D/Objects/leaf.model" objectid="20"/></components></object></resources>
</model>`,
        );
      }
      badNestedZip.file('3D/Objects/body.model', meshStub('10'));
      if (defect === 'empty') {
        badNestedZip.file('3D/Objects/leaf.model', '<?xml version="1.0" encoding="UTF-8"?><model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources/></model>');
      } else if (defect === 'wrong_id') {
        badNestedZip.file('3D/Objects/leaf.model', meshStub('999'));
      } else if (defect === 'empty_mesh') {
        badNestedZip.file('3D/Objects/leaf.model', '<?xml version="1.0" encoding="UTF-8"?><model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="20" type="model"><mesh/></object></resources></model>');
      } else if (defect === 'empty_triangles') {
        badNestedZip.file('3D/Objects/leaf.model', '<?xml version="1.0" encoding="UTF-8"?><model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="20" type="model"><mesh><vertices/><triangles/></mesh></object></resources></model>');
      }
      badNestedZip.file(
        'Metadata/project_settings.config',
        JSON.stringify({
          filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
          filament_type: ['PLA', 'PETG', 'TPU'],
          filament_ids: ['GFA00', 'GFG01', 'GFU04'],
        }),
      );
      badNestedZip.file(
        'Metadata/model_settings.config',
        `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="4"><metadata key="extruder" value="1"/></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="4"/></model_instance></plate>
</config>`,
      );
      await fs.writeFile(badNestedPath, await badNestedZip.generateAsync({ type: 'nodebuffer' }));
      const badListed = await listModelPlates(badNestedPath);
      assert.equal(badListed.plates[0].filaments_complete, false, `${direct ? 'direct' : 'nested'}/${defect}: expected incomplete`);
      assert.deepEqual(badListed.plates[0].filaments.map((f) => f.index), [1, 2, 3], `${direct ? 'direct' : 'nested'}/${defect}: expected all declared slots`);
      await assert.rejects(
        () => assertSlicedMaterialsMatchProject(badNestedPath, allPlaOut, 1, false),
        /slot 3.*TPU/i,
      );
    }
    }

    // 22. Shared declared-slot count includes filament_settings_id and singular filament_id even when filament_type has 1 entry.
    for (const cyclic of [false, true]) {
      const sparseDeclPath = path.join(root, `sparse-decl-${cyclic ? 'cycle' : 'painted'}.3mf`);
      const sparseZip = new JSZip();
      if (cyclic) {
        sparseZip.file(
          '3D/3dmodel.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="10" type="model"><components><component objectid="11"/></components></object>
    <object id="11" type="model"><components><component objectid="10"/></components></object>
    <object id="4" type="model"><components><component objectid="10"/></components></object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
        );
      } else {
        sparseZip.file(
          '3D/3dmodel.model',
          `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="BambuStudio:3mfVersion">1</metadata>
  <resources>
    <object id="10" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>
    <object id="20" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2" paint_color="0C"/></triangles></mesh></object>
    <object id="11" type="model"><components><component objectid="20"/></components></object>
    <object id="4" type="model"><components><component objectid="10"/><component objectid="11"/></components></object>
  </resources>
  <build><item objectid="4"/></build>
</model>`,
        );
      }
      sparseZip.file(
        'Metadata/project_settings.config',
        JSON.stringify({
          filament_settings_id: ['Bambu PLA Basic @BBL H3C', 'Bambu PETG Translucent @BBL H3C', 'Bambu TPU 85A @BBL H3C'],
          filament_type: ['PLA'],
          filament_id: ['GFA00', 'GFG01', 'GFU04'],
        }),
      );
      sparseZip.file(
        'Metadata/model_settings.config',
        `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="4"><metadata key="extruder" value="1"/></object>
  <plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="4"/></model_instance></plate>
</config>`,
      );
      await fs.writeFile(sparseDeclPath, await sparseZip.generateAsync({ type: 'nodebuffer' }));
      const spListed = await listModelPlates(sparseDeclPath);
      const spInfo = await inspectProjectFilaments(sparseDeclPath, 1);
      if (cyclic) {
        assert.equal(spListed.plates[0].filaments_complete, false);
        assert.deepEqual(spListed.plates[0].filaments.map((f) => f.index), [1, 2, 3]);
        assert.deepEqual([...(spInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 2, 3]);
      } else {
        assert.equal(spListed.plates[0].filaments_complete, true);
        assert.deepEqual(spListed.plates[0].filaments.map((f) => f.index), [1, 3]);
        assert.deepEqual([...(spInfo?.usedSlots ?? [])].sort((a, b) => a - b), [1, 3]);
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
