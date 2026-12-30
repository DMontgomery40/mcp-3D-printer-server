import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distDir = process.env.SLICE_TEST_DIST
  ? path.resolve(process.env.SLICE_TEST_DIST)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist');

const { throughProfile, throughOverhangCap } = await import(
  pathToFileURL(path.join(distDir, 'slicer/clarity.js')).href
);

test('throughOverhangCap caps overhang speeds >20 mm/s on custom/library transparent profiles without altering thermal, flow, fan, or MVS', () => {
  const inland = {
    name: 'Inland PETG Translucent Clear',
    filament_type: ['PETG', 'PETG'],
    nozzle_temperature: ['245', '245'],
    filament_flow_ratio: ['0.98', '0.98'],
    fan_min_speed: ['20'],
    fan_max_speed: ['50'],
    filament_max_volumetric_speed: ['8', '8'],
    override_process_overhang_speed: ['0', '0'],
    filament_enable_overhang_speed: ['1', '1'],
    filament_overhang_1_4_speed: ['0', '0'],
    filament_overhang_2_4_speed: ['50', '50'],
    filament_overhang_3_4_speed: ['30', '30'],
    filament_overhang_4_4_speed: ['10', '10'],
    filament_overhang_totally_speed: ['10', '10'],
  };
  assert.equal(throughProfile(inland), undefined);
  const capped = throughOverhangCap(inland);
  assert.ok(capped);
  assert.deepEqual(capped.override_process_overhang_speed, ['1', '1']);
  assert.deepEqual(capped.filament_overhang_1_4_speed, ['0', '0']);
  assert.deepEqual(capped.filament_overhang_2_4_speed, ['20', '20']);
  assert.deepEqual(capped.filament_overhang_3_4_speed, ['20', '20']);
  assert.deepEqual(capped.filament_overhang_4_4_speed, ['10', '10']);
  assert.deepEqual(capped.filament_overhang_totally_speed, ['10', '10']);
  assert.deepEqual(capped.nozzle_temperature, inland.nozzle_temperature);
  assert.deepEqual(capped.filament_flow_ratio, inland.filament_flow_ratio);
  assert.deepEqual(capped.fan_min_speed, inland.fan_min_speed);
  assert.deepEqual(capped.fan_max_speed, inland.fan_max_speed);
  assert.deepEqual(capped.filament_max_volumetric_speed, inland.filament_max_volumetric_speed);
});

test('throughOverhangCap is a no-op when already capped or explicitly disabled, and fills missing 2_4/3_4 keys', () => {
  assert.equal(throughOverhangCap({
    filament_type: ['PETG'],
    override_process_overhang_speed: ['1'],
    filament_enable_overhang_speed: ['1'],
    filament_overhang_2_4_speed: ['18'],
    filament_overhang_3_4_speed: ['15'],
  }), undefined);

  assert.equal(throughOverhangCap({
    filament_type: ['PETG'],
    override_process_overhang_speed: ['1'],
    filament_enable_overhang_speed: ['0'],
    filament_overhang_2_4_speed: ['50'],
  }), undefined);

  const minimal = throughOverhangCap({ filament_type: ['PETG'] });
  assert.deepEqual(minimal?.override_process_overhang_speed, ['1']);
  assert.deepEqual(minimal?.filament_overhang_2_4_speed, ['20']);
  assert.deepEqual(minimal?.filament_overhang_3_4_speed, ['20']);
});
