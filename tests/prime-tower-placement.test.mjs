import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distDir = process.env.SLICE_TEST_DIST
  ? path.resolve(process.env.SLICE_TEST_DIST)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist');

const { chooseClearPrimeTowerPosition } = await import(
  pathToFileURL(path.join(distDir, 'slicer/prime-tower-placement.js')).href
);

const H3C_MACHINE = {
  printable_area: ['0x0', '330x0', '330x320', '0x320'],
  bed_exclude_area: [],
};

const P1S_MACHINE = {
  printable_area: ['0x0', '256x0', '256x256', '0x256'],
  bed_exclude_area: ['0x0', '28x0', '28x28', '0x28', '0x28', '8x28', '8x256', '0x256'],
};

const X2D_MACHINE = {
  printable_area: ['0x0', '350x0', '350x320', '0x320'],
  extruder_printable_area: ['0x0,325x0,325x320,0x320', '25x0,350x0,350x320,25x320'],
  bed_exclude_area: [],
};

test('relocates prime tower when default (15,220) collides with models on H3C without moving models', () => {
  const footprints = [
    { minX: 7.43, maxX: 164.15, minY: 75.68, maxY: 244.32 },
    { minX: 171.01, maxX: 322.57, minY: 73.51, maxY: 246.49 },
  ];
  const proc = { enable_prime_tower: '1', prime_tower_width: '60', prime_tower_brim_width: '3' };
  const pos = chooseClearPrimeTowerPosition(H3C_MACHINE, proc, footprints, 2);
  assert.ok(pos);
  const tower = { minX: pos.x - 3, maxX: pos.x + 63, minY: pos.y - 3, maxY: pos.y + 48 };
  assert.ok(tower.minX >= 5 && tower.maxX <= 325 && tower.minY >= 5 && tower.maxY <= 315);
  for (const fp of footprints) {
    const sep = Math.max(
      Math.max(tower.minX - fp.maxX, fp.minX - tower.maxX),
      Math.max(tower.minY - fp.maxY, fp.minY - tower.maxY),
    );
    assert.ok(sep >= 10, `expected >= 10 mm clearance, got ${sep}`);
  }
});

test('leaves default untouched when single-filament, explicit tower set, prime tower disabled, or default already clear', () => {
  const colliding = [{ minX: 10, maxX: 100, minY: 200, maxY: 260 }];
  assert.equal(chooseClearPrimeTowerPosition(H3C_MACHINE, {}, colliding, 1), undefined);
  assert.equal(chooseClearPrimeTowerPosition(H3C_MACHINE, { wipe_tower_x: ['20'] }, colliding, 2), undefined);
  assert.equal(chooseClearPrimeTowerPosition(H3C_MACHINE, { enable_prime_tower: '0' }, colliding, 2), undefined);
  const centered = [{ minX: 120, maxX: 200, minY: 100, maxY: 180 }];
  assert.equal(chooseClearPrimeTowerPosition(H3C_MACHINE, { prime_tower_width: '35' }, centered, 2), undefined);
});

test('honors bed_exclude_area on P1S and shared extruder_printable_area on dual-nozzle machines', () => {
  const p1sObjs = [{ minX: 10, maxX: 120, minY: 180, maxY: 245 }];
  const p1sPos = chooseClearPrimeTowerPosition(P1S_MACHINE, { prime_tower_width: '35', prime_tower_brim_width: '3' }, p1sObjs, 2);
  assert.ok(p1sPos);
  assert.ok(p1sPos.x - 3 >= 8);

  const x2dObjs = [{ minX: 30, maxX: 150, minY: 180, maxY: 260 }];
  const x2dPos = chooseClearPrimeTowerPosition(X2D_MACHINE, { prime_tower_width: '35', prime_tower_brim_width: '3' }, x2dObjs, 2);
  assert.ok(x2dPos);
  assert.ok(x2dPos.x - 3 >= 40 && x2dPos.x + 38 <= 310);
});

test('returns undefined when bed is genuinely full (never mutes or hides real collision)', () => {
  const fullBed = [{ minX: 10, maxX: 320, minY: 10, maxY: 310 }];
  assert.equal(chooseClearPrimeTowerPosition(H3C_MACHINE, { prime_tower_width: '35' }, fullBed, 2), undefined);
});

test('checks actual configured prime_tower_width > 65 mm instead of shrinking to a surrogate', () => {
  // On 256x256 with a model covering X=[0,160] across Y=[0,256], a 100 mm tower cannot fit anywhere inside X=[0,256].
  const wideModel = [{ minX: 0, maxX: 160, minY: 0, maxY: 256 }];
  const pos = chooseClearPrimeTowerPosition(P1S_MACHINE, { prime_tower_width: '100', prime_tower_brim_width: '3' }, wideModel, 2);
  assert.equal(pos, undefined);
});
