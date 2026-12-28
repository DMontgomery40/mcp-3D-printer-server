import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import * as BufferGeometryUtils from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { mergeVerticesTypedArray } from '../dist/stl/merge-vertices.js';
import { STLManipulator } from '../dist/stl/stl-manipulator.js';

const DEPS = {
  Uint16BufferAttribute: THREE.Uint16BufferAttribute,
  Uint32BufferAttribute: THREE.Uint32BufferAttribute,
  mergeVerticesFallback: BufferGeometryUtils.mergeVertices,
};

function assertGeometriesIdentical(actual, expected, label) {
  const actualAttrs = Object.keys(actual.attributes);
  const expectedAttrs = Object.keys(expected.attributes);
  assert.deepEqual(actualAttrs, expectedAttrs, `${label}: attribute keys`);

  for (const name of expectedAttrs) {
    const a = actual.getAttribute(name);
    const e = expected.getAttribute(name);
    assert.equal(a.constructor, e.constructor, `${label}: ${name} constructor`);
    assert.equal(a.itemSize, e.itemSize, `${label}: ${name} itemSize`);
    assert.equal(a.normalized, e.normalized, `${label}: ${name} normalized`);
    assert.equal(a.count, e.count, `${label}: ${name} count`);
    assert.equal(a.array.constructor, e.array.constructor, `${label}: ${name} typed array`);
    assert.deepEqual(
      Buffer.from(a.array.buffer, a.array.byteOffset, a.array.byteLength),
      Buffer.from(e.array.buffer, e.array.byteOffset, e.array.byteLength),
      `${label}: ${name} bytes`
    );
  }

  const ai = actual.getIndex();
  const ei = expected.getIndex();
  assert.equal(Boolean(ai), Boolean(ei), `${label}: index presence`);
  if (ai && ei) {
    assert.equal(ai.constructor, ei.constructor, `${label}: index constructor`);
    assert.equal(ai.count, ei.count, `${label}: index count`);
    assert.deepEqual(
      Buffer.from(ai.array.buffer, ai.array.byteOffset, ai.array.byteLength),
      Buffer.from(ei.array.buffer, ei.array.byteOffset, ei.array.byteLength),
      `${label}: index bytes`
    );
  }
}

function makeSyntheticGeometry({ withNormals = true, withUv = false, withColor = false, withCustomInt = false, indexed = false } = {}) {
  const g = new THREE.BufferGeometry();
  // Include negative coordinates around half-tolerance boundaries (-0.004, -0.006, -0.016),
  // exact duplicates, near-duplicates, zeros, -0, and large values.
  const pts = [
    [-0.004, -0.006, -0.016],
    [-0.0041, -0.0059, -0.0158],
    [-0.0, 0.0, 1.2345],
    [0.0, -0.0, 1.2346],
    [10.0, -25.5, 100.004],
    [10.004, -25.504, 100.006],
    [-123.456, 78.901, -0.001],
    [-123.451, 78.904, -0.009],
    [0.005, 0.005, 0.005],
    [0.0049, 0.0051, 0.0049],
    [-1.005, -2.005, -3.005],
    [-1.0049, -2.0051, -3.0049],
  ];
  const nrms = [
    [0, 0, 1],
    [0, 0, 1],
    [0, 0, 1],
    [0, 0, 1],
    [0, 1, 0],
    [0, 1, 0],
    [-1, 0, 0],
    [-1, 0, 0],
    [0, 0, -1],
    [0, 0, -1],
    [0.57735, -0.57735, 0.57735],
    [0.57735, -0.57735, 0.57735],
  ];
  const posArr = new Float32Array(pts.flat());
  g.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  if (withNormals) {
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrms.flat()), 3));
  }
  if (withUv) {
    const uvs = pts.map((_, i) => [(i % 3) * 0.5, Math.floor(i / 3) * 0.25]);
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uvs.flat()), 2));
  }
  if (withColor) {
    const colors = pts.map((_, i) => [i * 0.05, 1 - i * 0.05, 0.5, 1.0]);
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(colors.flat()), 4));
  }
  if (withCustomInt) {
    const ids = new Int16Array(pts.map((_, i) => (i % 4) - 2));
    g.setAttribute('customId', new THREE.BufferAttribute(ids, 1));
  }
  if (indexed) {
    g.setIndex([0, 1, 2, 2, 3, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 0, 1, 3, 5]);
  }
  return g;
}

test('mergeVerticesTypedArray matches Three.js across negative coords, attributes, and unusual tolerances', () => {
  const tolerances = [0.01, 1e-4, 0.003, 0.3, 10, 1e-7, 0, -0.01, Number.EPSILON, NaN, Infinity];
  const configs = [
    { name: 'pos+normal', withNormals: true },
    { name: 'pos-only', withNormals: false },
    { name: 'pos+normal+uv+color+int', withNormals: true, withUv: true, withColor: true, withCustomInt: true },
    { name: 'indexed pos+normal', withNormals: true, indexed: true },
    { name: 'indexed pos-only', withNormals: false, indexed: true },
    { name: 'indexed multi-attr', withNormals: true, withUv: true, withCustomInt: true, indexed: true },
  ];

  for (const cfg of configs) {
    const geom = makeSyntheticGeometry(cfg);
    for (const tol of tolerances) {
      const actual = mergeVerticesTypedArray(geom, tol, DEPS);
      const expected = BufferGeometryUtils.mergeVertices(geom, tol);
      assertGeometriesIdentical(actual, expected, `${cfg.name} tol=${tol}`);
    }
  }
});

test('mergeVerticesTypedArray handles empty geometry and fallback paths identically to Three.js', () => {
  // Empty geometry
  const empty = new THREE.BufferGeometry();
  empty.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
  assertGeometriesIdentical(
    mergeVerticesTypedArray(empty, 0.01, DEPS),
    BufferGeometryUtils.mergeVertices(empty, 0.01),
    'empty'
  );

  // Normalized attribute -> fallback
  let fallbackCalls = 0;
  const trackingDeps = {
    ...DEPS,
    mergeVerticesFallback: (g, tol) => {
      fallbackCalls++;
      return BufferGeometryUtils.mergeVertices(g, tol);
    },
  };
  const normGeom = makeSyntheticGeometry({ withNormals: false });
  normGeom.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(12 * 3).fill(128), 3, true));
  const normActual = mergeVerticesTypedArray(normGeom, 0.01, trackingDeps);
  const normExpected = BufferGeometryUtils.mergeVertices(normGeom, 0.01);
  assert.equal(fallbackCalls, 1, 'normalized attribute should trigger fallback');
  assertGeometriesIdentical(normActual, normExpected, 'normalized-fallback');

  // Interleaved attribute -> fallback (Three.js itself rejects InterleavedBufferAttribute; verify fallback is invoked)
  const interleavedBuf = new THREE.InterleavedBuffer(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0]), 3);
  const interGeom = new THREE.BufferGeometry();
  interGeom.setAttribute('position', new THREE.InterleavedBufferAttribute(interleavedBuf, 3, 0));
  assert.throws(() => mergeVerticesTypedArray(interGeom, 0.01, trackingDeps));
  assert.throws(() => BufferGeometryUtils.mergeVertices(interGeom, 0.01));
  assert.equal(fallbackCalls, 2, 'interleaved attribute should trigger fallback');

  // Morph attributes -> fallback
  const morphGeom = makeSyntheticGeometry({ withNormals: false });
  morphGeom.morphAttributes.position = [new THREE.Float32BufferAttribute(new Float32Array(12 * 3), 3)];
  const morphActual = mergeVerticesTypedArray(morphGeom, 0.01, trackingDeps);
  const morphExpected = BufferGeometryUtils.mergeVertices(morphGeom, 0.01);
  assert.equal(fallbackCalls, 3, 'morph attributes should trigger fallback');
  assertGeometriesIdentical(morphActual, morphExpected, 'morph-fallback');
});

test('mergeVerticesTypedArray handles >65535 unique vertices (Uint32 index buffer + rehash)', () => {
  // 70,000 unique positions + 10,000 duplicates = 80,000 vertices
  const unique = 70000;
  const total = 80000;
  const pos = new Float32Array(total * 3);
  const nrm = new Float32Array(total * 3);
  for (let i = 0; i < total; i++) {
    const id = i < unique ? i : i - unique;
    pos[i * 3] = (id % 500) * 0.5 - 125.0;
    pos[i * 3 + 1] = Math.floor(id / 500) * 0.5 - 35.0;
    pos[i * 3 + 2] = (id % 7) * 0.25 - 0.75;
    nrm[i * 3 + 2] = 1;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));

  const actual = mergeVerticesTypedArray(g, 0.01, DEPS);
  const expected = BufferGeometryUtils.mergeVertices(g, 0.01);
  assert.equal(actual.getAttribute('position').count, unique);
  assert.equal(actual.getIndex().constructor, THREE.Uint32BufferAttribute);
  assertGeometriesIdentical(actual, expected, 'uint32-rehash');
});

test('STLManipulator.mergeVertices produces byte-identical binary STL files to Three.js', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'merge-vertices-e2e-'));
  try {
    // Build a non-indexed sphere shifted into negative coordinates with subtle jitter
    const sphere = new THREE.SphereGeometry(25, 32, 24).toNonIndexed();
    sphere.translate(-12.345, -6.789, -0.006);
    const exporter = new STLExporter();
    const rawBin = exporter.parse(new THREE.Mesh(sphere), { binary: true });
    const inputPath = path.join(tmpDir, 'negative_sphere.stl');
    await fs.writeFile(inputPath, Buffer.from(rawBin.buffer, rawBin.byteOffset, rawBin.byteLength));

    const manip = new STLManipulator(tmpDir);
    for (const tol of [0.01, 0.003, 0.5]) {
      const actualPath = await manip.mergeVertices(inputPath, tol);
      const actualBytes = await fs.readFile(actualPath);

      // Reference output using Three.js BufferGeometryUtils.mergeVertices directly
      const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
      const inputBuf = await fs.readFile(inputPath);
      const rawAb = inputBuf.buffer.slice(inputBuf.byteOffset, inputBuf.byteOffset + inputBuf.byteLength);
      const parsed = new STLLoader().parse(rawAb);
      const refMerged = BufferGeometryUtils.mergeVertices(parsed, tol);
      const refBin = exporter.parse(new THREE.Mesh(refMerged), { binary: true });
      const expectedBytes = Buffer.from(refBin.buffer, refBin.byteOffset, refBin.byteLength);

      assert.deepEqual(actualBytes, expectedBytes, `STL output bytes must be identical for tolerance=${tol}`);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
