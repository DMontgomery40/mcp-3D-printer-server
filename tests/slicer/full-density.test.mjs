import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeProcessKeys as merge } from '../../dist/slicer/print-quality.js';

test('100% infill uses the slicer’s rectilinear pattern when the preset needs it', () => {
  const request = {sparse_infill_density: '100%'};
  for (const [slicer, rectilinear] of [['bambustudio', 'zig-zag'], ['orcaslicer', 'rectilinear']]) {
    for (const pattern of ['grid', 'gyroid', 'zigzag', undefined]) {
      const preset = Object.freeze({sparse_infill_pattern: pattern, sparse_infill_density: '15%', top_surface_pattern: 'monotonic'});
      assert.deepEqual(merge(preset, request, slicer), {...preset, ...request, sparse_infill_pattern: rectilinear});
    }
    for (const pattern of [rectilinear, 'alignedrectilinear', 'concentric', 'hilbertcurve', 'archimedeanchords', 'octagramspiral']) {
      const preset = {sparse_infill_pattern: pattern};
      assert.deepEqual(merge(preset, request, slicer), {...preset, ...request});
    }
  }
});

test('lower density and strength floors never replace the designer’s pattern', () => {
  const preset = {sparse_infill_density: '15%', sparse_infill_pattern: 'grid'};
  const partial = {sparse_infill_density: '99.8%'};
  assert.deepEqual(merge(preset, partial, 'bambustudio'), {...preset, ...partial});
  assert.deepEqual(merge(preset, {sparse_infill_density_floor: '40%'}, 'orcaslicer'),
    {...preset, sparse_infill_density: '40%'});
  const solid = {...preset, sparse_infill_density: '100%'};
  assert.deepEqual(merge(solid, {wall_loops: '4'}, 'bambustudio'), {...solid, wall_loops: '4'});
});
