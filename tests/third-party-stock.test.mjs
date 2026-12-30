import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

let normalizeMaterial;
let validateTemperature;
let declarations;
let isolatedDeclarations;
let compileCustomFilamentProfile;
let tempDir = null;

async function loadModule(relSrc, relDist, outName) {
  const srcPath = path.join(repoRoot, relSrc);
  const distPath = path.join(repoRoot, relDist);
  if (fs.existsSync(distPath) && fs.statSync(distPath).mtimeMs >= fs.statSync(srcPath).mtimeMs) {
    return import(pathToFileURL(distPath).href);
  }
  const esbuild = await import("esbuild");
  if (!tempDir) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "third-party-stock-test-"));
    fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tempDir, "node_modules"), "dir");
    fs.symlinkSync(path.join(repoRoot, "src"), path.join(tempDir, "src"), "dir");
  }
  const subDir = path.join(tempDir, "out", path.dirname(outName));
  fs.mkdirSync(subDir, { recursive: true });
  const outFile = path.join(tempDir, "out", outName);
  await esbuild.build({
    entryPoints: [srcPath],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    outfile: outFile,
  });
  return import(pathToFileURL(outFile).href);
}

before(async () => {
  const limitsMod = await loadModule("src/safety/limits.ts", "dist/safety/limits.js", "safety/limits.mjs");
  const declMod = await loadModule("src/safety/material-declarations.ts", "dist/safety/material-declarations.js", "safety/material-declarations.mjs");
  const presetsMod = await loadModule("src/slicer/filament-presets.ts", "dist/slicer/filament-presets.js", "slicer/filament-presets.mjs");
  normalizeMaterial = limitsMod.normalizeMaterial;
  validateTemperature = limitsMod.validateTemperature;
  declarations = declMod.declarations;
  isolatedDeclarations = declMod.isolatedDeclarations;
  compileCustomFilamentProfile = presetsMod.compileCustomFilamentProfile;
});

after(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function makeBblFixture(t, leaves) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "third-party-bbl-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bblDir = path.join(root, "BBL", "filament");
  const userDir = path.join(root, "user-filaments");
  fs.mkdirSync(bblDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  for (const leaf of leaves) {
    fs.writeFileSync(path.join(bblDir, `${leaf.name}.json`), JSON.stringify({
      type: "filament",
      from: "system",
      instantiation: "true",
      filament_vendor: [leaf.vendor ?? "Generic"],
      filament_diameter: [leaf.diameter ?? "1.75"],
      filament_colour: ["#112233"],
      nozzle_temperature: [String(leaf.nozzle ?? 240)],
      nozzle_temperature_initial_layer: [String(leaf.nozzle ?? 240)],
      compatible_printers: [leaf.printer],
      ...leaf.extra,
      name: leaf.name,
      filament_type: [leaf.type],
    }));
  }
  return { root, userDir, compiledDir: path.join(root, "compiled") };
}

test("exact third-party engineering stock resolves to verified families with grounded ceilings", () => {
  const cases = [
    ["Polymaker Fiberon PA6-CF20", "PA", 350, "h2d"],
    ["3DXTech CarbonX PA12+CF", "PA", 350, "h2d"],
    ["Siraya Tech PPA-CF", "PPA", 350, "h2d"],
    ["3D-Fuel Pro PCTG", "PCTG", 280, "h2d"],
    ["Ultrafuse Z PCTG", "PCTG", 280, "h2d"],
    ["Prusament PC Blend Carbon Fiber", "PC", 350, "h2d"],
    ["BASF Forward AM Ultrafuse TPU 85A", "TPU", 290, "h2d"],
    ["NinjaTek NinjaFlex 85A", "TPU", 290, "h2d"],
    ["colorFabb allPHA", "PHA", 240, "h2d"],
    ["Polymaker PolySmooth", "PVB", 225, "h2d"],
    ["Polymaker HT-PLA Pro", "PLA", 260, "h2d"],
    ["TPEE", "TPEE", 260, "h2d"],
    ["TPC", "TPEE", 260, "h2d"],
    ["TPEE 45D", "TPEE", 260, "h2d"],
    ["PC-PBT", "PC-PBT", 280, "h2d"],
    ["Polymaker PC-PBT", "PC-PBT", 280, "h2d"],
  ];
  for (const [label, expected, ceiling, model] of cases) {
    assert.equal(normalizeMaterial(label), expected, `normalizeMaterial(${label})`);
    assert.equal(validateTemperature("nozzle", ceiling, model, [label]), ceiling, `${label} at ${ceiling} C`);
    assert.throws(() => validateTemperature("nozzle", ceiling + 1, model, [label]), new RegExp(`${ceiling} C`), `${label} above ${ceiling} C`);
  }
});

test("rejects ambiguous blends, unknown high-temp grades, and permissive substrings", () => {
  const rejected = [
    "PEEK", "PEEK-CF", "PEI", "ULTEM", "PPSU", "PVDF",
    "PCTG?", "EVA+PE", "PLA/ABS", "PETG+PC", "PHA-B", "PE-CFnylon",
    "Mystery Carbon", "Custom Blend", "ColorFabb nGen Clear",
  ];
  for (const bad of rejected) {
    assert.equal(normalizeMaterial(bad), undefined, `expected undefined for ${bad}`);
  }
  // Qualified single-polymer branded labels inherit the built-in polymer ceiling (never bypassing it)
  assert.equal(normalizeMaterial("New ABS"), "ABS");
  assert.equal(validateTemperature("nozzle", 300, "h2d", ["New ABS"]), 300);
  assert.throws(() => validateTemperature("nozzle", 301, "h2d", ["New ABS"]), /300 C/);
});

test("isolatedDeclarations isolates bad rows and rejects conflicting duplicates without weakening limits", () => {
  const goodA = { material: "Workshop-PEEK-A", max_nozzle_c: 345, source: "Shop TDS 101" };
  const goodB = { material: "Workshop-Grade-B", max_nozzle_c: 295, source: "Shop TDS 102" };
  const badBuiltin = { material: "PLA+", max_nozzle_c: 340, source: "Attempted override" };
  const badTemp = { material: "Bad-Zero", max_nozzle_c: 0, source: "Shop TDS 103" };
  const dupLo = { material: "Dup-Grade", max_nozzle_c: 260, source: "Shop TDS 104" };
  const dupHi = { material: "Dup-Grade", max_nozzle_c: 340, source: "Shop TDS 105" };

  const { lookup, rejected } = isolatedDeclarations(
    JSON.stringify([goodA, badBuiltin, badTemp, dupLo, dupHi, goodB]),
    normalizeMaterial,
  );
  assert.equal(lookup("Workshop-PEEK-A")?.max_nozzle_c, 345);
  assert.equal(lookup("Workshop-Grade-B")?.max_nozzle_c, 295);
  assert.equal(lookup("PLA+"), undefined);
  assert.equal(lookup("Bad-Zero"), undefined);
  // Conflicting duplicates must invalidate BOTH entries so higher value never wins
  assert.equal(lookup("Dup-Grade"), undefined);
  assert.equal(rejected.length, 3);

  // Strict declarations() remains throwing for backward compatibility
  assert.throws(() => declarations(JSON.stringify([goodA, badBuiltin]), normalizeMaterial));
});

test("compileCustomFilamentProfile never silently substitutes a family profile when explicit basePreset is missing", async (t) => {
  const { root, userDir, compiledDir } = makeBblFixture(t, [
    { name: "Generic PETG @BBL P1S", type: "PETG", nozzle: 255, printer: "Bambu Lab P1S 0.4 nozzle" },
  ]);

  await assert.rejects(
    compileCustomFilamentProfile(
      {
        name: "My Special PETG",
        basePreset: "Missing Vendor Overlay @BBL P1S",
        material: "PETG",
        settings: { nozzleTemp: 250 },
      },
      {
        profilesRoot: root,
        slicerType: "bambustudio",
        model: "p1s",
        nozzleDiameter: "0.4",
        tempDir: compiledDir,
        userFilamentDirs: [userDir],
      },
    ),
    /Requested base preset "Missing Vendor Overlay @BBL P1S" is not installed or not compatible/,
  );
});

test("compileCustomFilamentProfile resolves third-party engineering stock via carrier leaf only with custom thermal metadata and enforces stock ceilings", async (t) => {
  const { root, userDir, compiledDir } = makeBblFixture(t, [
    { name: "Generic PETG @BBL H2D", type: "PETG", nozzle: 255, printer: "Bambu Lab H2D 0.4 nozzle" },
    { name: "Generic TPU @BBL H2D", type: "TPU", nozzle: 230, printer: "Bambu Lab H2D 0.4 nozzle" },
    { name: "Generic PC @BBL H2D", type: "PC", nozzle: 280, printer: "Bambu Lab H2D 0.4 nozzle" },
  ]);
  const opts = {
    profilesRoot: root,
    slicerType: "bambustudio",
    model: "h2d",
    nozzleDiameter: "0.4",
    tempDir: compiledDir,
    userFilamentDirs: [userDir],
  };

  // 1. PCTG with explicit custom thermal metadata compiles onto Generic PETG carrier and enforces PCTG 280 C ceiling
  const pctg = await compileCustomFilamentProfile(
    { name: "3D-Fuel Pro PCTG", vendor: "3D-Fuel", material: "PCTG", settings: { nozzleTemp: 265, bedTempTextured: 75 } },
    opts,
  );
  assert.equal(pctg.baseLeafName, "Generic PETG @BBL H2D");
  assert.deepEqual(JSON.parse(fs.readFileSync(pctg.filePath, "utf8")).filament_type, ["PCTG"]);
  await assert.rejects(
    compileCustomFilamentProfile(
      { name: "3D-Fuel Pro PCTG Hot", vendor: "3D-Fuel", material: "PCTG", settings: { nozzleTemp: 285 } },
      opts,
    ),
    /280 C/,
  );

  // 2. PCTG WITHOUT custom thermal metadata is rejected (does not invent temps from Generic PETG)
  await assert.rejects(
    compileCustomFilamentProfile({ name: "3D-Fuel Pro PCTG Unconfigured", vendor: "3D-Fuel", material: "PCTG" }, opts),
    /No compatible slicer filament preset found/,
  );

  // 3. PEBA & TPEE with custom thermal metadata compile onto Generic TPU carrier and enforce their own ceilings (245 C / 260 C)
  const peba = await compileCustomFilamentProfile(
    { name: "Arkema PEBA 90A", material: "PEBA 90A", settings: { nozzleTemp: 235 } },
    opts,
  );
  assert.equal(peba.baseLeafName, "Generic TPU @BBL H2D");
  await assert.rejects(
    compileCustomFilamentProfile({ name: "Arkema PEBA Hot", material: "PEBA 90A", settings: { nozzleTemp: 255 } }, opts),
    /245 C/,
  );

  const tpee = await compileCustomFilamentProfile(
    { name: "Arnitel TPEE 45D", material: "TPEE", settings: { nozzleTemp: 245 } },
    opts,
  );
  assert.equal(tpee.baseLeafName, "Generic TPU @BBL H2D");
  await assert.rejects(
    compileCustomFilamentProfile({ name: "Arnitel TPEE Hot", material: "TPEE", settings: { nozzleTemp: 265 } }, opts),
    /260 C/,
  );

  // 4. PC-PBT compiles onto Generic PC carrier and enforces PC-PBT's 280 C ceiling (tighter than PC's 350 C)
  const pcpbt = await compileCustomFilamentProfile(
    { name: "Polymaker PC-PBT", vendor: "Polymaker", material: "PC-PBT", settings: { nozzleTemp: 270 } },
    opts,
  );
  assert.equal(pcpbt.baseLeafName, "Generic PC @BBL H2D");
  await assert.rejects(
    compileCustomFilamentProfile(
      { name: "Polymaker PC-PBT Hot", vendor: "Polymaker", material: "PC-PBT", settings: { nozzleTemp: 295 } },
      opts,
    ),
    /280 C/,
  );

  // 5. Support/foam roles never substitute a structural carrier leaf
  await assert.rejects(
    compileCustomFilamentProfile(
      { name: "Custom Support for PCTG", material: "Support for PCTG", settings: { nozzleTemp: 250 } },
      opts,
    ),
    /No compatible slicer filament preset found/,
  );
});

test("BUILTIN_OVERRIDE_GUARD refuses branded host override of built-in polymer ceiling (e.g. Acme PLA at 295 C)", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "builtin-guard-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.symlinkSync(path.join(repoRoot, "src"), path.join(scratch, "src"), "dir");
  const outFile = path.join(scratch, "dist", "safety", "limits.mjs");
  const esbuild = await import("esbuild");
  await esbuild.build({
    entryPoints: [path.join(repoRoot, "src/safety/limits.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: outFile,
  });
  const probe = `
    import { normalizeMaterial, validateTemperature } from ${JSON.stringify(pathToFileURL(outFile).href)};
    if (normalizeMaterial("Acme PLA") !== "PLA") throw new Error("Acme PLA should inherit built-in PLA limit, not host override");
    if (validateTemperature("nozzle", 260, "h3c", ["Acme PLA"]) !== 260) throw new Error("Acme PLA should remain usable at PLA 260 C ceiling");
    let refused261 = false;
    try { validateTemperature("nozzle", 261, "h3c", ["Acme PLA"]); } catch { refused261 = true; }
    if (!refused261) throw new Error("Acme PLA at 261 C should be refused by built-in PLA 260 C ceiling");
    let refused295 = false;
    try { validateTemperature("nozzle", 295, "h3c", ["Acme PLA"]); } catch { refused295 = true; }
    if (!refused295) throw new Error("Acme PLA at 295 C host override should be refused");
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
    env: {
      ...process.env,
      COUNTERPART_MATERIAL_LIMITS: JSON.stringify([{ material: "Acme PLA", max_nozzle_c: 295, source: "host test" }]),
    },
    stdio: "pipe",
  });
});
