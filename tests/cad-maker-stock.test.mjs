import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compound, expandedResin, label, marketed, productKey, proposalMaterial, qualifiedFamily } from "../dist/cad/grade-labels.js";
import { identity } from "../dist/cad/estimate.js";
import { normalizeMaterial, validateTemperature } from "../dist/safety/limits.js";
import { proposeFilaments } from "../dist/counterpart/filaments.js";

const catalog = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../src/cad/materials.json", import.meta.url)), "utf8"));

test("qualifiedFamily resolves maker/colour-qualified stock for calculation & thermal policy while proposalMaterial preserves exact third-party spool identity", () => {
  assert.equal(label("Inland PETG Translucent Clear"), "inland petg translucent");
  // Calculation & thermal policy use qualifiedFamily:
  assert.equal(qualifiedFamily("Inland PETG Translucent Clear"), "PETG");
  assert.equal(normalizeMaterial("Inland PETG Translucent Clear"), "PETG");
  // Physical spool dispatch identity stays exact (never collapses third-party spool to generic "PETG"):
  assert.equal(marketed("Inland PETG Translucent Clear"), undefined);
  assert.equal(proposalMaterial("Inland PETG Translucent Clear"), "INLAND PETG TRANSLUCENT CLEAR");

  const makerCases = [
    ["Inland PETG Translucent Clear", "PETG", "PETG", 300],
    ["Inland PETG+ Black", "PETG", "PETG", 300],
    ["Polymaker PolyLite ASA Army Green", "ASA", "ASA", 300],
    ["3D-Fuel Pro PCTG Clear", "PCTG", "PCTG", 280],
    ["Overture High Speed TPU 95A Black", "TPU", "TPU", 290],
    ["Siraya Tech TPU 85A", "TPU", "TPU", 290],
    ["eSUN ePLA+ Cold White", "PLA", "PLA", 260],
    ["eSUN eABS+HS Black", "ABS", "ABS", 300],
    ["Prusament PETG Jet Black", "PETG", "PETG", 300],
    ["Bambu Lab TPU for AMS Gray (53102)", "TPU-AMS", "TPU", 290],
  ];

  for (const [name, expectedFamily, expectedThermal, capC] of makerCases) {
    assert.equal(qualifiedFamily(name), expectedFamily, `qualifiedFamily(${name})`);
    assert.equal(normalizeMaterial(name), expectedThermal, `normalizeMaterial(${name})`);
    assert.equal(validateTemperature("nozzle", Math.min(capC, 300), "h3c", [name]), Math.min(capC, 300), `valid temp for ${name}`);
    assert.throws(() => validateTemperature("nozzle", capC + 1, "h3c", [name]), /limit/, `cap enforced for ${name}`);
  }

  // Reinforced & blend compounds stay in compound() and enforce their own ceilings
  for (const [name, expectedCompound, expectedThermal, capC] of [
    ["Fiberon PA6-CF20", "PA6-CF", "PA", 350],
    ["Prusament PC Blend Carbon Fiber", "PC-CF", "PC", 350],
    ["3D-Fuel PCTG-CF10", "PCTG-CF", "PCTG", 280],
    ["Polymaker PolyMax PC-PBT", "PC-PBT", "PC-PBT", 280],
  ]) {
    assert.equal(compound(name), expectedCompound, `compound(${name})`);
    assert.equal(normalizeMaterial(name), expectedThermal, `normalizeMaterial(${name})`);
    assert.equal(validateTemperature("nozzle", Math.min(capC, 300), "h3c", [name]), Math.min(capC, 300));
    assert.throws(() => validateTemperature("nozzle", capC + 1, "h3c", [name]), /limit/);
  }

  // Machine hardware ceiling still wins over higher polymer ceiling (P1S 300 C vs PA 350 C)
  assert.throws(() => validateTemperature("nozzle", 310, "p1s", ["Fiberon PA6-CF20"]), /hardware limit/);
  // Multi-material job enforces the lowest material ceiling (TPU 290 C vs PETG 300 C)
  assert.equal(validateTemperature("nozzle", 250, "h3c", ["Inland PETG Translucent Clear", "Bambu TPU 90A"]), 250);
  assert.throws(() => validateTemperature("nozzle", 295, "h3c", ["Inland PETG Translucent Clear", "Bambu TPU 90A"]), /TPU.*290 C/);

  // Third-party stock must NOT be confused with a Bambu SKU in estimate.identity()
  const inlandId = identity("Inland PETG Translucent Clear", catalog);
  assert.equal(inlandId.exact, undefined, "Third-party Inland PETG must never claim exact Bambu SKU match");
  assert.equal(inlandId.polymer, "PETG");

  // Bambu colour-qualified SKU still resolves as Bambu productKey
  assert.equal(productKey("Bambu Lab TPU for AMS Gray (53102)"), "bambu tpu for ams");
});

test("controlled single-spool and multi-part dispatch separate exact third-party spool identity from generic polymer family across makers", () => {
  const overtureBlack = { slot: 0, label: "1-1", feed: "ams", material: "ASA", colour: "#111111", name: "Overture ASA Black", filamentId: "GFB99", nameSource: "manual", profile: "/profiles/asa.json", sliceable: true };
  const overtureRed = { slot: 1, label: "1-2", feed: "ams", material: "ASA", colour: "#CC2222", name: "Overture ASA Red", filamentId: "GFB99", nameSource: "manual", profile: "/profiles/asa.json", sliceable: true };
  const polymakerClear = { slot: 2, label: "1-3", feed: "ams", material: "PETG", colour: "#FFFFFF80", name: "Polymaker PolyLite PETG Clear", filamentId: "GFG99", nameSource: "manual", profile: "/profiles/petg.json", sliceable: true };
  const polymakerBlue = { slot: 3, label: "1-4", feed: "ams", material: "PETG", colour: "#2266CC", name: "Polymaker PolyLite PETG Blue", filamentId: "GFG99", nameSource: "manual", profile: "/profiles/petg.json", sliceable: true };
  const sirayaTpu = { slot: 4, label: "2-1", feed: "ams", material: "TPU", colour: "#222222", name: "Siraya Tech TPU 85A Black", filamentId: "GFU99", nameSource: "manual", profile: "/profiles/tpu.json", sliceable: true };

  const singleReq = (single, extra = {}) =>
    proposeFilaments({ filaments: [], single, printerModel: "h3c", ...extra });

  // 1. Single-spool: requesting Overture ASA Black matches slot 0 when loaded
  const hitSingle = singleReq({ material: "Overture ASA Black" }, { trays: [overtureBlack, overtureRed] });
  assert.deepEqual(hitSingle.problems, []);
  assert.equal(hitSingle.single.selectedSlot, 0);

  // 2. Single-spool: when Overture ASA Black is NOT loaded, NEVER substitute Overture ASA Red
  const missSingle = singleReq({ material: "Overture ASA Black" }, { trays: [overtureRed, polymakerBlue] });
  assert.ok(missSingle.problems.some((p) => p.code === "material-not-loaded"), JSON.stringify(missSingle.problems));

  // 3. Opposite (generic family): requesting generic "ASA" DOES match loaded Overture ASA Red
  const genericSingle = singleReq({ material: "ASA" }, { trays: [overtureRed, polymakerBlue] });
  assert.deepEqual(genericSingle.problems, []);
  assert.equal(genericSingle.single.selectedSlot, 1);

  // 4. Multi-part proposeFilaments: Polymaker PolyLite PETG Clear + Siraya Tech TPU 85A Black match exact slots 2 & 4
  const multiHit = proposeFilaments({
    filaments: [
      { index: 1, name: "Shell", material: "Polymaker PolyLite PETG Clear", colour: "#FFFFFF80" },
      { index: 2, name: "Pad", material: "Siraya Tech TPU 85A Black", colour: "#222222" },
    ],
    trays: [polymakerBlue, polymakerClear, sirayaTpu],
  });
  assert.equal(multiHit.proposal[0]?.slot, 2);
  assert.equal(multiHit.proposal[0]?.materialMismatch, undefined);
  assert.equal(multiHit.proposal[1]?.slot, 4);
  assert.equal(multiHit.proposal[1]?.materialMismatch, undefined);

  // 5. Multi-part proposeFilaments: when Polymaker PolyLite PETG Clear is absent, Polymaker PolyLite PETG Blue is flagged materialMismatch (never clean-matched)
  const multiMiss = proposeFilaments({
    filaments: [
      { index: 1, name: "Shell", material: "Polymaker PolyLite PETG Clear", colour: "#FFFFFF80" },
      { index: 2, name: "Pad", material: "Siraya Tech TPU 85A Black", colour: "#222222" },
    ],
    trays: [polymakerBlue, sirayaTpu],
  });
  assert.equal(multiMiss.proposal[0]?.materialMismatch, true);
  assert.equal(multiMiss.proposal[1]?.slot, 4);
  assert.equal(multiMiss.proposal[1]?.materialMismatch, undefined);
});

test("negative cases: blends, foams, heavy fillers, unfamiliar suffixes, and opaque aliases are never downgraded or guessed", () => {
  for (const bad of [
    "PHA-B",
    "PE-CFnylon",
    "ColorFabb nGen Clear",
    "Taulman Alloy 910",
    "Mystery Fil 3000",
    "PLA/ABS",
    "EVA+PE",
    "PCTG?",
    "PEEK",
    "PEI",
  ]) {
    assert.equal(qualifiedFamily(bad), undefined, `qualifiedFamily(${bad})`);
    assert.equal(normalizeMaterial(bad), undefined, `normalizeMaterial(${bad})`);
    assert.throws(() => validateTemperature("nozzle", 230, "h3c", [bad]), /Unknown material/);
  }

  for (const heavy of ["Protopasta Stainless Steel PLA", "ColorFabb BronzeFill PLA", "Ceramic PETG"]) {
    assert.equal(qualifiedFamily(heavy), undefined, `heavy filler ${heavy} must not match qualifiedFamily()`);
  }

  assert.equal(compound("3D-Fuel PCTG-CF10"), "PCTG-CF");
  assert.equal(qualifiedFamily("3D-Fuel PCTG-CF10"), undefined);
  assert.equal(compound("Prusament PC Blend Carbon Fiber"), "PC-CF");
  assert.equal(qualifiedFamily("Prusament PC Blend Carbon Fiber"), undefined);

  assert.equal(expandedResin("ColorFabb LW-PLA Black"), "PLA-AERO");
  assert.equal(qualifiedFamily("ColorFabb LW-PLA Black"), undefined);
});
