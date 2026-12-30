import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distDir = process.env.SLICE_TEST_DIST
  ? path.resolve(process.env.SLICE_TEST_DIST)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist');

const {
  sliceCacheKey,
  restoreSlice,
  keepSlice,
  cachedSliceOrMiss,
  cacheMissResult,
  recipeOnlyResult,
} = await import(pathToFileURL(path.join(distDir, 'slicer/slice-cache.js')).href);

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeExec(filePath, content) {
  await fs.writeFile(filePath, content, { mode: 0o755 });
}

test('recipe_only probe, SLICE_CACHE=off, eviction, profile edits, and normalized inputs produce deterministic slice_recipe', async () => {
  const root = await makeTempDir('generic-slice-recipe-');
  const prevCache = process.env.SLICE_CACHE;
  const prevDir = process.env.SLICE_CACHE_DIR;
  const prevEntries = process.env.SLICE_CACHE_ENTRIES;
  try {
    const cacheDir = path.join(root, 'cache');
    process.env.SLICE_CACHE = 'on';
    process.env.SLICE_CACHE_DIR = cacheDir;
    process.env.SLICE_CACHE_ENTRIES = '1';

    const bin = path.join(root, 'prusa-bin');
    await writeExec(bin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 5, 6, 7, 8]));
    const stlA = path.join(root, 'partA.stl');
    const stlACopy = path.join(root, 'partA-renamed.stl');
    const stlB = path.join(root, 'partB.stl');
    await fs.writeFile(stlA, 'solid a\nendsolid a\n');
    await fs.writeFile(stlACopy, 'solid a\nendsolid a\n');
    await fs.writeFile(stlB, 'solid b\nendsolid b\n');
    const profile = path.join(root, 'profile.ini');
    await fs.writeFile(profile, 'layer_height = 0.2\n');

    const makeRun = (input, outFile) => ({
      command: bin,
      args: ['--slice', '--load', profile, '--output', outFile, input],
      outputs: [outFile],
    });

    const probeOnly = { only: true };
    const missed = await cachedSliceOrMiss(sliceCacheKey(makeRun(stlA, path.join(root, 'a1.gcode')), probeOnly));
    assert.equal(missed, undefined);
    assert.ok(probeOnly.result);
    assert.match(probeOnly.result.sha256, /^[0-9a-f]{64}$/);
    assert.equal(probeOnly.result.scope, 'local');
    assert.equal(recipeOnlyResult(probeOnly.result).structuredContent.slice_recipe.sha256, probeOnly.result.sha256);

    // Same bytes at different source path -> identical sha256.
    const probeCopy = { only: true };
    await cachedSliceOrMiss(sliceCacheKey(makeRun(stlACopy, path.join(root, 'a2.gcode')), probeCopy));
    assert.equal(probeCopy.result?.sha256, probeOnly.result.sha256);

    // Normal slice + keepSlice + eviction by B -> cache_miss still carries identical slice_recipe.
    const outA = path.join(root, 'outA.gcode');
    await fs.writeFile(outA, '; gcode A\n');
    const keyA = await sliceCacheKey(makeRun(stlA, outA), { only: false });
    assert.equal(keyA, probeOnly.result.sha256);
    await keepSlice(keyA, makeRun(stlA, outA));

    const outB = path.join(root, 'outB.gcode');
    await fs.writeFile(outB, '; gcode B\n');
    const keyB = await sliceCacheKey(makeRun(stlB, outB), { only: false });
    await keepSlice(keyB, makeRun(stlB, outB));

    const probeEvict = { only: false };
    const keyAfterEvict = await sliceCacheKey(makeRun(stlA, path.join(root, 'outA2.gcode')), probeEvict);
    assert.equal(await restoreSlice(keyAfterEvict, makeRun(stlA, path.join(root, 'outA2.gcode'))), false);
    assert.equal(cacheMissResult(probeEvict.result).structuredContent.slice_recipe?.sha256, probeOnly.result.sha256);

    // SLICE_CACHE=off still returns identical slice_recipe without creating cache dir.
    process.env.SLICE_CACHE = 'off';
    const disabledDir = path.join(root, 'disabled-cache');
    process.env.SLICE_CACHE_DIR = disabledDir;
    const probeOff = { only: false };
    const keyOff = await sliceCacheKey(makeRun(stlA, path.join(root, 'outOff.gcode')), probeOff);
    assert.equal(keyOff, undefined);
    assert.deepEqual(probeOff.result, probeOnly.result);
    await assert.rejects(() => fs.stat(disabledDir));

    // Profile edit changes recipe sha256.
    await fs.writeFile(profile, 'layer_height = 0.15\n');
    const probeEdited = { only: true };
    await cachedSliceOrMiss(sliceCacheKey(makeRun(stlA, path.join(root, 'outEdit.gcode')), probeEdited));
    assert.notEqual(probeEdited.result?.sha256, probeOnly.result.sha256);

    // Wrapper script hashes target binary and invalidates on update; opaque wrapper gets session scope.
    process.env.SLICE_CACHE = 'on';
    const wrapper = path.join(root, 'wrap.sh');
    await writeExec(wrapper, `#!/bin/sh\nexec "${bin}" "$@"\n`);
    const pWrap1 = { only: false };
    const kWrap1 = await sliceCacheKey({ command: wrapper, args: ['--slice', stlA], outputs: [path.join(root, 'w1.gcode')] }, pWrap1);
    assert.ok(kWrap1);
    assert.equal(pWrap1.result?.scope, 'local');
    await writeExec(bin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 5, 6, 7, 99]));
    const pWrap2 = { only: false };
    const kWrap2 = await sliceCacheKey({ command: wrapper, args: ['--slice', stlA], outputs: [path.join(root, 'w2.gcode')] }, pWrap2);
    assert.notEqual(kWrap2, kWrap1);

    const opaque = path.join(root, 'opaque.sh');
    await writeExec(opaque, `#!/bin/sh\nexec "$REAL_BIN" "$@"\n`);
    const pOpaque = { only: false };
    const kOpaque = await sliceCacheKey({ command: opaque, args: ['--slice', stlA], outputs: [path.join(root, 'w3.gcode')] }, pOpaque);
    assert.equal(kOpaque, undefined);
    assert.equal(pOpaque.result?.scope, 'session');

    // Non-pure launchers (cd+relative, env, node, if, logging, flatpak) + execute-only binary all get session scope (never undefined).
    for (const [name, content] of [
      ['cd-rel.sh', `#!/bin/sh\ncd /no-such-dir\nexec ./slicer "$@"\n`],
      ['env-wrap.sh', `#!/bin/sh\nexec /usr/bin/env "${bin}" "$@"\n`],
      ['log-wrap.sh', `#!/bin/sh\necho x >> "$LOG"\nexec "${bin}" "$@"\n`],
      ['flatpak-wrap.sh', `#!/bin/sh\nexec flatpak run org.example.Slicer "$@"\n`],
    ]) {
      const f = path.join(root, name);
      await writeExec(f, content);
      const p = { only: false };
      const k = await sliceCacheKey({ command: f, args: ['--slice', stlA], outputs: [path.join(root, `${name}.gcode`)] }, p);
      assert.equal(k, undefined);
      assert.equal(p.result?.scope, 'session');
      assert.match(p.result?.sha256 ?? '', /^[0-9a-f]{64}$/);
    }

    // Mid-slice profile edit race (#7): keepSlice refuses to save if profile changed while slicing.
    const raceProfile = path.join(root, 'race.ini');
    await fs.writeFile(raceProfile, 'layer_height = 0.2\n');
    const outRace = path.join(root, 'race.gcode');
    await fs.writeFile(outRace, '; race\n');
    const raceRun = { command: bin, args: ['--load', raceProfile, '--output', outRace, stlA], outputs: [outRace] };
    const raceKey = await sliceCacheKey(raceRun, { only: false });
    assert.ok(raceKey);
    await fs.writeFile(raceProfile, 'layer_height = 0.3\n');
    await keepSlice(raceKey, raceRun);
    assert.equal(await restoreSlice(raceKey, { ...raceRun, outputs: [path.join(root, 'race2.gcode')] }), false);
  } finally {
    if (prevCache === undefined) delete process.env.SLICE_CACHE; else process.env.SLICE_CACHE = prevCache;
    if (prevDir === undefined) delete process.env.SLICE_CACHE_DIR; else process.env.SLICE_CACHE_DIR = prevDir;
    if (prevEntries === undefined) delete process.env.SLICE_CACHE_ENTRIES; else process.env.SLICE_CACHE_ENTRIES = prevEntries;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('STLManipulator end-to-end: recipe_only never launches slicer and matches fresh, cached, SLICE_CACHE=off, and unwritable cache', async () => {
  const { STLManipulator } = await import(pathToFileURL(path.join(distDir, 'stl/stl-manipulator.js')).href);
  const root = await makeTempDir('generic-stl-e2e-');
  const prevCache = process.env.SLICE_CACHE;
  const prevDir = process.env.SLICE_CACHE_DIR;
  try {
    const cacheDir = path.join(root, 'cache');
    process.env.SLICE_CACHE = 'on';
    process.env.SLICE_CACHE_DIR = cacheDir;

    const launchLog = path.join(root, 'launches.log');
    const stubJs = path.join(root, 'stub-slicer.mjs');
    await fs.writeFile(stubJs, `
      import fs from 'node:fs';
      import path from 'node:path';
      fs.appendFileSync(${JSON.stringify(launchLog)}, 'run\\n');
      const args = process.argv.slice(2);
      const outIdx = args.indexOf('--output');
      if (outIdx >= 0 && args[outIdx + 1]) {
        fs.mkdirSync(path.dirname(args[outIdx + 1]), { recursive: true });
        fs.writeFileSync(args[outIdx + 1], '; generated gcode\\nG28\\n');
      }
    `);
    const stubSlicer = path.join(root, 'stub-slicer.sh');
    await writeExec(stubSlicer, `#!/bin/sh\nexec "${process.execPath}" "${stubJs}" "$@"\n`);

    const stl = path.join(root, 'cube.stl');
    await fs.writeFile(stl, 'solid cube\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 10 0\nendloop\nendfacet\nendsolid cube\n');
    const ini = path.join(root, 'prusa.ini');
    await fs.writeFile(ini, 'layer_height = 0.2\n');

    const manip = new STLManipulator(path.join(root, 'tmp'));

    // 1. recipe_only: true -> 0 launches, session-scoped recipe (node script wrapper)
    const probeRecipe = { only: true };
    const missed = await cachedSliceOrMiss(manip.sliceSTLWithResult(stl, 'prusaslicer', stubSlicer, ini, undefined, undefined, undefined, { probe: probeRecipe }));
    assert.equal(missed, undefined);
    assert.ok(probeRecipe.result);
    assert.equal(probeRecipe.result.scope, 'session');
    await assert.rejects(() => fs.stat(launchLog), 'recipe_only must never launch the slicer');

    // 2. Fresh slice -> 1 launch, identical slice_recipe
    const probeFresh = { only: false };
    const fresh = await manip.sliceSTLWithResult(stl, 'prusaslicer', stubSlicer, ini, undefined, undefined, undefined, { probe: probeFresh });
    assert.ok(fresh.path);
    assert.deepEqual(probeFresh.result, probeRecipe.result);
    assert.equal((await fs.readFile(launchLog, 'utf8')).trim().split('\n').length, 1);

    // 3. Second slice with session-scoped wrapper -> 2 launches, identical slice_recipe
    const probeSecond = { only: false };
    const second = await manip.sliceSTLWithResult(stl, 'prusaslicer', stubSlicer, ini, undefined, undefined, undefined, { probe: probeSecond });
    assert.ok(second.path);
    assert.deepEqual(probeSecond.result, probeRecipe.result);
    assert.equal((await fs.readFile(launchLog, 'utf8')).trim().split('\n').length, 2);

    // 4. SLICE_CACHE=off -> runs slicer (3 launches) and still returns identical slice_recipe
    process.env.SLICE_CACHE = 'off';
    const probeOff = { only: false };
    const offOut = await manip.sliceSTLWithResult(stl, 'prusaslicer', stubSlicer, ini, undefined, undefined, undefined, { probe: probeOff });
    assert.ok(offOut.path);
    assert.deepEqual(probeOff.result, probeRecipe.result);
    assert.equal((await fs.readFile(launchLog, 'utf8')).trim().split('\n').length, 3);

    // 5. Unwritable cache dir -> still succeeds and returns identical slice_recipe
    const unwritable = path.join(root, 'not-a-dir');
    await fs.writeFile(unwritable, 'block');
    process.env.SLICE_CACHE = 'on';
    process.env.SLICE_CACHE_DIR = unwritable;
    const probeUnwritable = { only: false };
    const unwritableOut = await manip.sliceSTLWithResult(stl, 'prusaslicer', stubSlicer, ini, undefined, undefined, undefined, { probe: probeUnwritable });
    assert.ok(unwritableOut.path);
    assert.deepEqual(probeUnwritable.result, probeRecipe.result);
  } finally {
    if (prevCache === undefined) delete process.env.SLICE_CACHE; else process.env.SLICE_CACHE = prevCache;
    if (prevDir === undefined) delete process.env.SLICE_CACHE_DIR; else process.env.SLICE_CACHE_DIR = prevDir;
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('wrapper recipes only persist for literal exec with exact argument forwarding', async t => {
  const root = await makeTempDir('slice-forward-');
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const bin=path.join(root,'slicer');
  const stl=path.join(root,'geometry.stl');
  await fs.writeFile(stl,'solid p\nendsolid p\n');
  const elf=Buffer.from([127,69,76,70,0,0,1]);
  await writeExec(bin,elf);
  await writeExec(path.join(root,'python3.12'),elf);
  for (const [name,shell,recipe] of [
    ['dropped','/bin/sh','"'+bin+'"'],
    ['joined','/bin/sh','"'+bin+'" "$*"'],
    ['unquoted','/bin/sh','"'+bin+'" $@'],
    ['relative','/bin/sh','./slicer "$@"'],
    ['foreign','/usr/bin/python3','"'+bin+'" "$@"'],
    ['interpreter','/bin/sh','"'+path.join(root,'python3.12')+'" "$@"'],
  ]) {
    const wrapper=path.join(root,name+'.sh');
    await writeExec(wrapper,'#!'+shell+'\nexec '+recipe+'\n');
    const probe={only:false};
    const key=await sliceCacheKey({command:wrapper,args:['--slice',stl],outputs:[path.join(root,'out.gcode')]},probe);
    assert.equal(key,undefined,name);
    assert.equal(probe.result?.scope,'session',name);
  }
});
