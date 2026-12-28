import type * as THREE from 'three';

type ThreeNumericTypedArray =
  | Float32Array
  | Float64Array
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array;

type NumericTypedArrayConstructor = {
  new (length: number): ThreeNumericTypedArray;
};

type BufferAttributeConstructor = new (
  array: ThreeNumericTypedArray,
  itemSize: number,
  normalized?: boolean
) => THREE.BufferAttribute;

export type MergeVerticesFallback = (
  geometry: THREE.BufferGeometry,
  tolerance?: number
) => THREE.BufferGeometry;

export interface MergeVerticesThreeDeps {
  Uint16BufferAttribute: typeof THREE.Uint16BufferAttribute;
  Uint32BufferAttribute: typeof THREE.Uint32BufferAttribute;
  mergeVerticesFallback: MergeVerticesFallback;
}

function isSupportedNumericTypedArray(arr: ArrayLike<number>): arr is ThreeNumericTypedArray {
  return (
    arr instanceof Float32Array ||
    arr instanceof Float64Array ||
    arr instanceof Int8Array ||
    arr instanceof Uint8Array ||
    arr instanceof Uint8ClampedArray ||
    arr instanceof Int16Array ||
    arr instanceof Uint16Array ||
    arr instanceof Int32Array ||
    arr instanceof Uint32Array
  );
}

function nextPowerOfTwo(n: number): number {
  let size = 16;
  while (size < n) size <<= 1;
  return size;
}

function mixHash(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return h;
}

function copyGeometryMetadata(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const result = new (source.constructor as new () => THREE.BufferGeometry)();
  result.name = source.name;
  result.morphTargetsRelative = source.morphTargetsRelative;
  for (let i = 0; i < source.groups.length; i++) {
    const g = source.groups[i];
    result.addGroup(g.start, g.count, g.materialIndex);
  }
  if (source.boundingBox !== null) result.boundingBox = source.boundingBox.clone();
  if (source.boundingSphere !== null) result.boundingSphere = source.boundingSphere.clone();
  result.drawRange.start = source.drawRange.start;
  result.drawRange.count = source.drawRange.count;
  result.userData = source.userData;
  return result;
}

/**
 * Typed-array open-addressed hash table equivalent to Three.js
 * BufferGeometryUtils.mergeVertices. Preserves exact `~~(v * mult + add)`
 * Int32 truncation semantics (including negative coordinates and unusual
 * tolerances), attribute constructors, index buffer width, and vertex order.
 * Falls back to Three.js for morph targets, interleaved or normalized
 * attributes, non-finite tolerances, or unusual attribute layouts.
 */
export function mergeVerticesTypedArray(
  geometry: THREE.BufferGeometry,
  tolerance: number = 1e-4,
  deps: MergeVerticesThreeDeps
): THREE.BufferGeometry {
  if (!Number.isFinite(tolerance)) {
    return deps.mergeVerticesFallback(geometry, tolerance);
  }

  const effTolerance = Math.max(tolerance, Number.EPSILON);
  const halfTolerance = effTolerance * 0.5;
  const exponent = Math.log10(1 / effTolerance);
  const hashMultiplier = Math.pow(10, exponent);
  const hashAdditive = halfTolerance * hashMultiplier;
  if (!Number.isFinite(hashMultiplier) || !Number.isFinite(hashAdditive)) {
    return deps.mergeVerticesFallback(geometry, tolerance);
  }

  const positions = geometry.getAttribute('position');
  if (!positions) {
    return deps.mergeVerticesFallback(geometry, tolerance);
  }

  const indices = geometry.getIndex();
  let indexArray: ThreeNumericTypedArray | null = null;
  if (indices) {
    if (
      (indices as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute ||
      indices.normalized ||
      !isSupportedNumericTypedArray(indices.array)
    ) {
      return deps.mergeVerticesFallback(geometry, tolerance);
    }
    indexArray = indices.array;
  }

  for (const morphName in geometry.morphAttributes) {
    const morph = geometry.morphAttributes[morphName];
    if (morph && morph.length > 0) {
      return deps.mergeVerticesFallback(geometry, tolerance);
    }
  }

  const attributeNames = Object.keys(geometry.attributes);
  if (attributeNames.length === 0) {
    return deps.mergeVerticesFallback(geometry, tolerance);
  }

  const inputVertexCount = positions.count;
  const attrs: THREE.BufferAttribute[] = [];
  const srcArrays: ThreeNumericTypedArray[] = [];
  const itemSizes: number[] = [];
  let totalComponents = 0;

  for (let i = 0; i < attributeNames.length; i++) {
    const attr = geometry.attributes[attributeNames[i]];
    if (
      !attr ||
      (attr as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute ||
      attr.normalized ||
      attr.itemSize < 1 ||
      attr.itemSize > 4 ||
      attr.count !== inputVertexCount ||
      !isSupportedNumericTypedArray(attr.array)
    ) {
      return deps.mergeVerticesFallback(geometry, tolerance);
    }
    attrs.push(attr as THREE.BufferAttribute);
    srcArrays.push(attr.array);
    itemSizes.push(attr.itemSize);
    totalComponents += attr.itemSize;
  }

  const vertexCount = indices ? indices.count : inputVertexCount;
  if (indexArray) {
    for (let i = 0; i < vertexCount; i++) {
      const idx = indexArray[i];
      if (idx < 0 || idx >= inputVertexCount) {
        return deps.mergeVerticesFallback(geometry, tolerance);
      }
    }
  }

  const outArrays: ThreeNumericTypedArray[] = new Array(attrs.length);
  for (let a = 0; a < attrs.length; a++) {
    const Ctor = srcArrays[a].constructor as NumericTypedArrayConstructor;
    outArrays[a] = new Ctor(inputVertexCount * itemSizes[a]);
  }

  const newIndices = new Uint32Array(vertexCount);
  let tableSize = nextPowerOfTwo(Math.max(16, Math.ceil(Math.min(vertexCount, inputVertexCount) / 2) * 2));
  let mask = tableSize - 1;
  let buckets = new Int32Array(tableSize);
  buckets.fill(-1);
  let nextIndex = 0;

  if (
    attrs.length === 2 &&
    ((attributeNames[0] === 'position' && attributeNames[1] === 'normal') ||
      (attributeNames[0] === 'normal' && attributeNames[1] === 'position')) &&
    itemSizes[0] === 3 &&
    itemSizes[1] === 3
  ) {
    const a0 = srcArrays[0];
    const a1 = srcArrays[1];
    const o0 = outArrays[0];
    const o1 = outArrays[1];

    const rehash2x3 = () => {
      tableSize <<= 1;
      mask = tableSize - 1;
      buckets = new Int32Array(tableSize);
      buckets.fill(-1);
      for (let u = 0; u < nextIndex; u++) {
        const b = u * 3;
        let h = 2166136261 | 0;
        h = Math.imul(h ^ ~~(o0[b] * hashMultiplier + hashAdditive), 16777619);
        h = Math.imul(h ^ ~~(o0[b + 1] * hashMultiplier + hashAdditive), 16777619);
        h = Math.imul(h ^ ~~(o0[b + 2] * hashMultiplier + hashAdditive), 16777619);
        h = Math.imul(h ^ ~~(o1[b] * hashMultiplier + hashAdditive), 16777619);
        h = Math.imul(h ^ ~~(o1[b + 1] * hashMultiplier + hashAdditive), 16777619);
        h = Math.imul(h ^ ~~(o1[b + 2] * hashMultiplier + hashAdditive), 16777619);
        let slot = mixHash(h) & mask;
        while (buckets[slot] !== -1) slot = (slot + 1) & mask;
        buckets[slot] = u;
      }
    };

    for (let i = 0; i < vertexCount; i++) {
      const srcIdx = indexArray ? indexArray[i] : i;
      const base = srcIdx * 3;
      const v0 = a0[base];
      const v1 = a0[base + 1];
      const v2 = a0[base + 2];
      const v3 = a1[base];
      const v4 = a1[base + 1];
      const v5 = a1[base + 2];

      const q0 = ~~(v0 * hashMultiplier + hashAdditive);
      const q1 = ~~(v1 * hashMultiplier + hashAdditive);
      const q2 = ~~(v2 * hashMultiplier + hashAdditive);
      const q3 = ~~(v3 * hashMultiplier + hashAdditive);
      const q4 = ~~(v4 * hashMultiplier + hashAdditive);
      const q5 = ~~(v5 * hashMultiplier + hashAdditive);

      let h = 2166136261 | 0;
      h = Math.imul(h ^ q0, 16777619);
      h = Math.imul(h ^ q1, 16777619);
      h = Math.imul(h ^ q2, 16777619);
      h = Math.imul(h ^ q3, 16777619);
      h = Math.imul(h ^ q4, 16777619);
      h = Math.imul(h ^ q5, 16777619);

      let slot = mixHash(h) & mask;
      while (true) {
        const existing = buckets[slot];
        if (existing === -1) {
          const dst = nextIndex * 3;
          o0[dst] = v0;
          o0[dst + 1] = v1;
          o0[dst + 2] = v2;
          o1[dst] = v3;
          o1[dst + 1] = v4;
          o1[dst + 2] = v5;
          buckets[slot] = nextIndex;
          newIndices[i] = nextIndex;
          nextIndex++;
          if (nextIndex * 2 >= tableSize) rehash2x3();
          break;
        }
        const eb = existing * 3;
        if (
          ~~(o0[eb] * hashMultiplier + hashAdditive) === q0 &&
          ~~(o0[eb + 1] * hashMultiplier + hashAdditive) === q1 &&
          ~~(o0[eb + 2] * hashMultiplier + hashAdditive) === q2 &&
          ~~(o1[eb] * hashMultiplier + hashAdditive) === q3 &&
          ~~(o1[eb + 1] * hashMultiplier + hashAdditive) === q4 &&
          ~~(o1[eb + 2] * hashMultiplier + hashAdditive) === q5
        ) {
          newIndices[i] = existing;
          break;
        }
        slot = (slot + 1) & mask;
      }
    }
  } else if (attrs.length === 1 && itemSizes[0] === 3) {
    const a0 = srcArrays[0];
    const o0 = outArrays[0];

    const rehash1x3 = () => {
      tableSize <<= 1;
      mask = tableSize - 1;
      buckets = new Int32Array(tableSize);
      buckets.fill(-1);
      for (let u = 0; u < nextIndex; u++) {
        const b = u * 3;
        let h = 2166136261 | 0;
        h = Math.imul(h ^ ~~(o0[b] * hashMultiplier + hashAdditive), 16777619);
        h = Math.imul(h ^ ~~(o0[b + 1] * hashMultiplier + hashAdditive), 16777619);
        h = Math.imul(h ^ ~~(o0[b + 2] * hashMultiplier + hashAdditive), 16777619);
        let slot = mixHash(h) & mask;
        while (buckets[slot] !== -1) slot = (slot + 1) & mask;
        buckets[slot] = u;
      }
    };

    for (let i = 0; i < vertexCount; i++) {
      const srcIdx = indexArray ? indexArray[i] : i;
      const base = srcIdx * 3;
      const v0 = a0[base];
      const v1 = a0[base + 1];
      const v2 = a0[base + 2];

      const q0 = ~~(v0 * hashMultiplier + hashAdditive);
      const q1 = ~~(v1 * hashMultiplier + hashAdditive);
      const q2 = ~~(v2 * hashMultiplier + hashAdditive);

      let h = 2166136261 | 0;
      h = Math.imul(h ^ q0, 16777619);
      h = Math.imul(h ^ q1, 16777619);
      h = Math.imul(h ^ q2, 16777619);

      let slot = mixHash(h) & mask;
      while (true) {
        const existing = buckets[slot];
        if (existing === -1) {
          const dst = nextIndex * 3;
          o0[dst] = v0;
          o0[dst + 1] = v1;
          o0[dst + 2] = v2;
          buckets[slot] = nextIndex;
          newIndices[i] = nextIndex;
          nextIndex++;
          if (nextIndex * 2 >= tableSize) rehash1x3();
          break;
        }
        const eb = existing * 3;
        if (
          ~~(o0[eb] * hashMultiplier + hashAdditive) === q0 &&
          ~~(o0[eb + 1] * hashMultiplier + hashAdditive) === q1 &&
          ~~(o0[eb + 2] * hashMultiplier + hashAdditive) === q2
        ) {
          newIndices[i] = existing;
          break;
        }
        slot = (slot + 1) & mask;
      }
    }
  } else {
    const numAttrs = attrs.length;
    const keyScratch = new Int32Array(totalComponents);

    const rehashGeneral = () => {
      tableSize <<= 1;
      mask = tableSize - 1;
      buckets = new Int32Array(tableSize);
      buckets.fill(-1);
      for (let u = 0; u < nextIndex; u++) {
        let h = 2166136261 | 0;
        for (let a = 0; a < numAttrs; a++) {
          const sz = itemSizes[a];
          const oa = outArrays[a];
          const b = u * sz;
          for (let k = 0; k < sz; k++) {
            h = Math.imul(h ^ ~~(oa[b + k] * hashMultiplier + hashAdditive), 16777619);
          }
        }
        let slot = mixHash(h) & mask;
        while (buckets[slot] !== -1) slot = (slot + 1) & mask;
        buckets[slot] = u;
      }
    };

    for (let i = 0; i < vertexCount; i++) {
      const srcIdx = indexArray ? indexArray[i] : i;
      let h = 2166136261 | 0;
      let c = 0;
      for (let a = 0; a < numAttrs; a++) {
        const sz = itemSizes[a];
        const sa = srcArrays[a];
        const b = srcIdx * sz;
        for (let k = 0; k < sz; k++) {
          const q = ~~(sa[b + k] * hashMultiplier + hashAdditive);
          keyScratch[c++] = q;
          h = Math.imul(h ^ q, 16777619);
        }
      }

      let slot = mixHash(h) & mask;
      while (true) {
        const existing = buckets[slot];
        if (existing === -1) {
          for (let a = 0; a < numAttrs; a++) {
            const sz = itemSizes[a];
            const sa = srcArrays[a];
            const oa = outArrays[a];
            const sb = srcIdx * sz;
            const db = nextIndex * sz;
            for (let k = 0; k < sz; k++) {
              oa[db + k] = sa[sb + k];
            }
          }
          buckets[slot] = nextIndex;
          newIndices[i] = nextIndex;
          nextIndex++;
          if (nextIndex * 2 >= tableSize) rehashGeneral();
          break;
        }

        let match = true;
        let kc = 0;
        for (let a = 0; a < numAttrs; a++) {
          const sz = itemSizes[a];
          const oa = outArrays[a];
          const eb = existing * sz;
          for (let k = 0; k < sz; k++) {
            if (~~(oa[eb + k] * hashMultiplier + hashAdditive) !== keyScratch[kc++]) {
              match = false;
              break;
            }
          }
          if (!match) break;
        }
        if (match) {
          newIndices[i] = existing;
          break;
        }
        slot = (slot + 1) & mask;
      }
    }
  }

  const result = copyGeometryMetadata(geometry);
  for (let a = 0; a < attrs.length; a++) {
    const attr = attrs[a];
    const sz = itemSizes[a];
    const trimmed = outArrays[a].slice(0, nextIndex * sz);
    const AttrCtor = attr.constructor as BufferAttributeConstructor;
    result.setAttribute(attributeNames[a], new AttrCtor(trimmed, sz, attr.normalized));
  }

  // Match Three.js arrayNeedsUint32 (>= 65535 uses Uint32BufferAttribute)
  if (nextIndex >= 65536) {
    result.setIndex(new deps.Uint32BufferAttribute(newIndices, 1));
  } else {
    result.setIndex(new deps.Uint16BufferAttribute(new Uint16Array(newIndices), 1));
  }

  return result;
}
