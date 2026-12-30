import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distDir = process.env.SLICE_TEST_DIST
  ? path.resolve(process.env.SLICE_TEST_DIST)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist');

const {
  captureDesignSliceSource,
  extractDesignSliceSlicer,
  recordDesignSlice,
} = await import(pathToFileURL(path.join(distDir, 'slicer/design-slices.js')).href);

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function createStdioClient(entryPath, env) {
  const child = spawn(process.execPath, [entryPath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout waiting for ${method}. stderr:\n${stderr}`));
    }, 15000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  await call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'design-slices-test', version: '1.0.0' },
  });
  notify('notifications/initialized', {});
  return {
    callTool: (name, args) => call('tools/call', { name, arguments: args }),
    close: async () => {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    },
  };
}

test('extractDesignSliceSlicer keeps only explicit printerSlicerSchema design-process fields (including explicit false) and strips all others', () => {
  assert.deepEqual(extractDesignSliceSlicer(undefined), {});
  assert.deepEqual(extractDesignSliceSlicer({
    stl_path: '/tmp/secret/model.3mf',
    bambu_model: 'h3c',
    load_filaments: '/Users/me/Secret.json',
    slicer_profile: '/Users/me/Profile.json',
    ams_slots: [28, 29],
    nozzle_temperature: 260,
    wall_loops: 4,
    layer_height: 0.2,
    sparse_infill_density: ' 25 % ',
    quality: 'fine',
    strength: 'strong',
    enable_support: false,
    support_type: 'tree(auto)',
    process_intent: {
      goals: ['clear-through'],
      clear_slots: [1],
      direction_deg: 45,
      trial: 'preset',
      extra_forbidden: 'nope',
    },
  }), {
    wallLoops: 4,
    layerHeightMm: 0.2,
    sparseInfillDensity: '25%',
    quality: 'fine',
    strength: 'strong',
    enableSupport: false,
    supportType: 'tree(auto)',
    processIntent: {
      goals: ['clear-through'],
      clear_slots: [1],
      direction_deg: 45,
      trial: 'preset',
    },
  });

  // Out-of-schema values are ignored rather than emitting invalid printerSlicerSchema data.
  assert.deepEqual(extractDesignSliceSlicer({
    wall_loops: 0,
    layer_height: 0.01,
    sparse_infill_density: '15.5%',
    quality: 'ultra',
    strength: 'extreme',
    enable_support: 'yes',
    support_type: 'normal(manual)',
    process_intent: { goals: ['BAD GOAL!'] },
  }), {});
});

test('section_probe recorded, review_required/refused/failed invalidate with slicer:{}, multi-plate sliced_plates recorded, machine sanitized, 0600 & O_NOFOLLOW', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'design-slices-unit-'));
  try {
    const passDir = path.join(root, 'pass');
    await fs.mkdir(passDir, { recursive: true });
    const stockPath = path.join(passDir, 'pass-stock.json');
    await fs.writeFile(stockPath, '{}');
    const ndjsonPath = path.join(passDir, 'design-slices.ndjson');
    const modelPath = path.join(root, 'part.stl');
    const modelBytes = Buffer.from('solid part\nendsolid part\n');
    await fs.writeFile(modelPath, modelBytes);
    const expectedHash = sha256Buf(modelBytes);

    // 1. Outside code design pass: captureDesignSliceSource returns undefined, nothing written.
    await withEnv({ COUNTERPART_DESIGN_PASS: undefined, COUNTERPART_PASS_STOCK: stockPath }, async () => {
      assert.equal(await captureDesignSliceSource({ stl_path: modelPath, wall_loops: 4 }), undefined);
    });
    await withEnv({ COUNTERPART_DESIGN_PASS: 'question', COUNTERPART_PASS_STOCK: stockPath }, async () => {
      assert.equal(await captureDesignSliceSource({ stl_path: modelPath, wall_loops: 4 }), undefined);
    });
    await withEnv({ COUNTERPART_DESIGN_PASS: 'code', COUNTERPART_PASS_STOCK: undefined }, async () => {
      assert.equal(await captureDesignSliceSource({ stl_path: modelPath, wall_loops: 4 }), undefined);
    });

    await withEnv({ COUNTERPART_DESIGN_PASS: 'code', COUNTERPART_PASS_STOCK: stockPath }, async () => {
      // 2. recipe_only & cache_only probes are never captured.
      assert.equal(await captureDesignSliceSource({ stl_path: modelPath, recipe_only: true }), undefined);
      assert.equal(await captureDesignSliceSource({ stl_path: modelPath, cache_only: true }), undefined);

      // 3. full slice with section_probe IS captured & recorded normally (beats earlier 2-wall trial).
      const cap1 = await captureDesignSliceSource({ stl_path: modelPath, wall_loops: 2 });
      assert.ok(cap1);
      await recordDesignSlice(cap1, {
        args: { stl_path: modelPath, wall_loops: 2 },
        slicedPath: '/tmp/out1.3mf',
        slicerReport: { failed: false, plate_count: 1 },
        manufacturingReport: { verdict: 'pass' },
        machine: { model: 'P1S', nozzleDiameterMm: 0.4 },
      });

      const capProbe = await captureDesignSliceSource({ stl_path: modelPath, wall_loops: 4, section_probe: { z_mm: 5 } });
      assert.ok(capProbe);
      await recordDesignSlice(capProbe, {
        args: { stl_path: modelPath, wall_loops: 4, section_probe: { z_mm: 5 } },
        slicedPath: '/tmp/out2.3mf',
        slicerReport: { failed: false, plate_count: 1 },
        manufacturingReport: { verdict: 'pass' },
        machine: { model: 'p1s', nozzleDiameterMm: 0.4 },
      });

      // 4. later review_required / refused / failed slice writes slicer:{} invalidation so older trial cannot stand in.
      await recordDesignSlice(capProbe, {
        args: { stl_path: modelPath, wall_loops: 6 },
        slicedPath: '/tmp/out3.3mf',
        slicerReport: { failed: false, plate_count: 1 },
        manufacturingReport: { verdict: 'review_required' },
        machine: { model: 'p1s', nozzleDiameterMm: 0.4 },
      });
      await recordDesignSlice(capProbe, {
        args: { stl_path: modelPath, wall_loops: 6 },
        slicedPath: '/tmp/out4.3mf',
        slicerReport: { failed: false, plate_count: 1 },
        manufacturingReport: { verdict: 'refused' },
        machine: { model: 'p1s', nozzleDiameterMm: 0.4 },
      });

      // 5. multi-plate aggregate writes one line per actual plate in sliced_plates (using id-1, never array order).
      await recordDesignSlice(capProbe, {
        args: { stl_path: modelPath, wall_loops: 4, layer_height: 0.2 },
        slicedPath: '/tmp/multi.3mf',
        slicerResult: { sliced_plates: [{ id: 1 }, { id: 3 }] },
        slicerReport: { failed: false, plate_count: 2 },
        manufacturingReport: { verdict: 'pass' },
        machine: { model: 'h2d', nozzleDiameterMm: 0.6 },
      });

      // Malformed/partial sliced_plates or plate_count>1 without sliced_plates writes NOTHING (never guesses partial order).
      await recordDesignSlice(capProbe, {
        args: { stl_path: modelPath, wall_loops: 5 },
        slicedPath: '/tmp/bad-multi.3mf',
        slicerResult: { sliced_plates: [{ id: 1 }, {}] },
        slicerReport: { failed: false, plate_count: 2 },
        manufacturingReport: { verdict: 'pass' },
      });
      await recordDesignSlice(capProbe, {
        args: { stl_path: modelPath, wall_loops: 5 },
        slicedPath: '/tmp/bad-multi2.3mf',
        slicerReport: { failed: false, plate_count: 2 },
        manufacturingReport: { verdict: 'pass' },
      });

      // 6. invalid machine strings/nozzles are omitted; truthful partial machine keeps only valid field.
      await recordDesignSlice(capProbe, {
        args: { stl_path: modelPath, wall_loops: 3 },
        slicedPath: '/tmp/partial-machine.3mf',
        slicerReport: { failed: false },
        manufacturingReport: { verdict: 'pass' },
        machine: { model: 'not a valid model/serial with spaces', nozzleDiameterMm: 0.4 },
      });

      const st = await fs.stat(ndjsonPath);
      assert.equal(st.mode & 0o777, 0o600);

      // 7. Source modified mid-slice is skipped!
      await fs.writeFile(modelPath, Buffer.from('solid mutated\nendsolid mutated\n'));
      await recordDesignSlice(capProbe, {
        args: { stl_path: modelPath, wall_loops: 8 },
        slicedPath: '/tmp/out5.3mf',
        slicerReport: { failed: false },
        manufacturingReport: { verdict: 'pass' },
      });

      const lines = (await fs.readFile(ndjsonPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(lines, [
        { version: 1, sourceSha256: expectedHash, plateIndex: 0, slicer: { wallLoops: 2 }, machine: { model: 'p1s', nozzleDiameterMm: 0.4 } },
        { version: 1, sourceSha256: expectedHash, plateIndex: 0, slicer: { wallLoops: 4 }, machine: { model: 'p1s', nozzleDiameterMm: 0.4 } },
        { version: 1, sourceSha256: expectedHash, plateIndex: 0, slicer: {}, machine: { model: 'p1s', nozzleDiameterMm: 0.4 } },
        { version: 1, sourceSha256: expectedHash, plateIndex: 0, slicer: {}, machine: { model: 'p1s', nozzleDiameterMm: 0.4 } },
        { version: 1, sourceSha256: expectedHash, plateIndex: 0, slicer: { wallLoops: 4, layerHeightMm: 0.2 }, machine: { model: 'h2d', nozzleDiameterMm: 0.6 } },
        { version: 1, sourceSha256: expectedHash, plateIndex: 2, slicer: { wallLoops: 4, layerHeightMm: 0.2 }, machine: { model: 'h2d', nozzleDiameterMm: 0.6 } },
        { version: 1, sourceSha256: expectedHash, plateIndex: 0, slicer: { wallLoops: 3 }, machine: { nozzleDiameterMm: 0.4 } },
      ]);
    });

    // 8. O_NOFOLLOW: symlink at design-slices.ndjson is never followed and causes no error.
    const decoy = path.join(root, 'decoy.txt');
    await fs.writeFile(decoy, 'untouched');
    await fs.unlink(ndjsonPath);
    await fs.symlink(decoy, ndjsonPath);
    await withEnv({ COUNTERPART_DESIGN_PASS: 'code', COUNTERPART_PASS_STOCK: stockPath }, async () => {
      const cap = await captureDesignSliceSource({ stl_path: modelPath, wall_loops: 3 });
      await recordDesignSlice(cap, {
        args: { stl_path: modelPath, wall_loops: 3 },
        slicedPath: '/tmp/out.3mf',
        slicerReport: { failed: false },
        manufacturingReport: { verdict: 'pass' },
      });
    });
    assert.equal(await fs.readFile(decoy, 'utf8'), 'untouched');

    // 9. Missing pass directory is harmless.
    await withEnv({ COUNTERPART_DESIGN_PASS: 'code', COUNTERPART_PASS_STOCK: path.join(root, 'no-such-dir', 'pass-stock.json') }, async () => {
      const cap = await captureDesignSliceSource({ stl_path: modelPath, wall_loops: 3 });
      await assert.doesNotReject(() => recordDesignSlice(cap, {
        args: { stl_path: modelPath, wall_loops: 3 },
        slicedPath: '/tmp/out.3mf',
        slicerReport: { failed: false },
        manufacturingReport: { verdict: 'pass' },
      }));
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('real MCP stdio slice_stl writes design-slices.ndjson with truthful resolved machine (omits unresolved model on generic PrusaSlicer), clears on empty slicer, and preserves tool response', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'design-slices-stdio-'));
  try {
    const passDir = path.join(root, 'pass');
    const tmpDir = path.join(root, 'tmp');
    await fs.mkdir(passDir, { recursive: true });
    await fs.mkdir(tmpDir, { recursive: true });
    const stockPath = path.join(passDir, 'pass-stock.json');
    await fs.writeFile(stockPath, '{}');
    const ndjsonPath = path.join(passDir, 'design-slices.ndjson');

    const stlPath = path.join(root, 'cube.stl');
    const stlBytes = Buffer.from(
      'solid cube\n' +
      'facet normal 0 0 1\n outer loop\n  vertex 0 0 0\n  vertex 10 0 0\n  vertex 0 10 0\n endloop\nendfacet\n' +
      'endsolid cube\n',
    );
    await fs.writeFile(stlPath, stlBytes);
    const expectedHash = sha256Buf(stlBytes);

    const stubSlicer = path.join(root, 'stub-prusa.sh');
    await fs.writeFile(stubSlicer, `#!/bin/sh
OUT=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then OUT="$2"; shift 2; continue; fi
  shift
done
mkdir -p "$(dirname "$OUT")"
printf "; generated by stub\\nG28\\nG1 X1 Y1 E1\\n" > "$OUT"
`, { mode: 0o755 });

    const entryPath = path.join(distDir, 'index.js');
    const client = await createStdioClient(entryPath, {
      COUNTERPART_DESIGN_PASS: 'code',
      COUNTERPART_PASS_STOCK: stockPath,
      SLICER_TYPE: 'prusaslicer',
      SLICER_PATH: stubSlicer,
      TEMP_DIR: tmpDir,
      SLICE_CACHE: 'off',
    });
    try {
      // 1. Scoped slice_stl with explicit wall_loops, layer_height, sparse_infill_density, nozzle_diameter (no Bambu model resolved -> model omitted truthfully).
      const res1 = await client.callTool('slice_stl', {
        stl_path: stlPath,
        slicer_type: 'prusaslicer',
        wall_loops: 4,
        layer_height: 0.2,
        sparse_infill_density: '20%',
        nozzle_diameter: '0.6',
        use_printer_filaments: false,
      });
      assert.notEqual(res1.isError, true, res1.content?.[0]?.text);
      assert.ok(typeof res1.content?.[0]?.text === 'string' && res1.content[0].text.endsWith('.gcode'));

      // 2. recipe_only: true must NOT write a line.
      const resRecipe = await client.callTool('slice_stl', {
        stl_path: stlPath,
        slicer_type: 'prusaslicer',
        wall_loops: 8,
        recipe_only: true,
        use_printer_filaments: false,
      });
      assert.notEqual(resRecipe.isError, true);

      // 3. cache_only: true miss must NOT write a line.
      const resCache = await client.callTool('slice_stl', {
        stl_path: stlPath,
        slicer_type: 'prusaslicer',
        wall_loops: 7,
        cache_only: true,
        use_printer_filaments: false,
      });
      assert.notEqual(resCache.isError, true);

      // 4. Subsequent slice_stl with NO explicit design-process inputs writes slicer:{} to clear previous experiments.
      const res2 = await client.callTool('slice_stl', {
        stl_path: stlPath,
        slicer_type: 'prusaslicer',
        use_printer_filaments: false,
      });
      assert.notEqual(res2.isError, true);
    } finally {
      await client.close();
    }

    const st = await fs.stat(ndjsonPath);
    assert.equal(st.mode & 0o777, 0o600);
    const lines = (await fs.readFile(ndjsonPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines, [
      {
        version: 1,
        sourceSha256: expectedHash,
        plateIndex: 0,
        slicer: { wallLoops: 4, layerHeightMm: 0.2, sparseInfillDensity: '20%' },
        machine: { nozzleDiameterMm: 0.6 },
      },
      {
        version: 1,
        sourceSha256: expectedHash,
        plateIndex: 0,
        slicer: {},
        machine: { nozzleDiameterMm: 0.4 },
      },
    ]);

    // 5. Ordinary (unscoped) stdio server writes nothing.
    const unscopedPassDir = path.join(root, 'unscoped-pass');
    await fs.mkdir(unscopedPassDir, { recursive: true });
    const unscopedStock = path.join(unscopedPassDir, 'pass-stock.json');
    await fs.writeFile(unscopedStock, '{}');
    const unscoped = await createStdioClient(entryPath, {
      COUNTERPART_DESIGN_PASS: '',
      COUNTERPART_PASS_STOCK: unscopedStock,
      SLICER_TYPE: 'prusaslicer',
      SLICER_PATH: stubSlicer,
      TEMP_DIR: tmpDir,
      SLICE_CACHE: 'off',
    });
    try {
      const res = await unscoped.callTool('slice_stl', {
        stl_path: stlPath,
        slicer_type: 'prusaslicer',
        wall_loops: 4,
        use_printer_filaments: false,
      });
      assert.notEqual(res.isError, true);
    } finally {
      await unscoped.close();
    }
    await assert.rejects(() => fs.stat(path.join(unscopedPassDir, 'design-slices.ndjson')), /ENOENT/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
