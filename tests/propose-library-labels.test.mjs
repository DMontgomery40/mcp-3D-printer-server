import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ROOT = process.env.PROPOSE_TEST_DIST ?? path.join(REPO_ROOT, "dist");
const { proposeFilaments, applyLibraryDisplayAliases, PROPOSE_FILAMENTS_INPUT_PROPERTIES } = await import(
  pathToFileURL(path.join(DIST_ROOT, "counterpart", "filaments.js")).href
);

function makeH3cTrays() {
  return [
    {
      slot: 28, label: "AMS-3H 1", name: "PETG", colour: "#FFFFFF80", opacity: "translucent",
      material: "PETG", filamentId: "GFG99", feed: "ams", sliceable: true,
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Generic PETG @BBL H3C.json",
    },
    {
      slot: 29, label: "AMS-3H 2", name: "Apple Green PLA Matte", colour: "#C2E189",
      material: "PLA", filamentId: "GFA01", feed: "ams", sliceable: true,
      nameSource: "rfid", profileSource: "rfid",
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Bambu PLA Matte @BBL H3C.json",
    },
    {
      slot: 36, label: "AMS-3H 9", name: "PLA", colour: "#F26C95",
      material: "PLA", filamentId: "GFL96", feed: "ams", sliceable: true,
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Generic PLA Silk @BBL H3C.json",
    },
    {
      slot: 249, label: "7-Ext", name: "TPU", colour: "#56B7E6",
      material: "TPU", filamentId: "GFU03", feed: "external", sliceable: true,
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Bambu TPU 90A @BBL H3C.json",
    },
  ];
}

const INLAND_CLEAR = {
  material: "PETG",
  name: "Inland PETG Translucent Clear",
  vendor: "Inland",
  finish: "Translucent",
  opacity: "translucent",
  filamentId: "GFG99",
  colour: "#FFFFFF80",
};

test("library_labels wire schema is narrow, capped at 256, and rejects IDs/slots/observations", () => {
  const schema = PROPOSE_FILAMENTS_INPUT_PROPERTIES.library_labels;
  assert.equal(schema.type, "array");
  assert.equal(schema.maxItems, 256);
  assert.equal(schema.items.additionalProperties, false);
  const props = Object.keys(schema.items.properties);
  assert.equal(schema.items.properties.basePreset.maxLength,200);
  for (const field of ["nozzleTemp","softeningTemp","toolFlow","colours"]) assert.ok(!props.includes(field));
  for (const forbidden of ["slot", "label", "feed", "spoolTag", "observations", "linked", "alsoLoaded", "id", "recordId", "nameSource", "profileSource"]) {
    assert.ok(!props.includes(forbidden), `library_labels schema must not include ${forbidden}`);
  }
});

test("Frozen H3C pattern: unique library_labels match clears materialMismatch without altering identity or claiming nameSource", () => {
  const filaments = [
    { index: 1, name: "Shell", colour: "#FFFFFF80", material: "Inland PETG Translucent Clear" },
    { index: 2, name: "Pads", colour: "#56B7E6", material: "TPU 90A" },
  ];

  // Older client (omits library_labels): prior behavior preserved
  const withoutLabels = proposeFilaments({
    trays: makeH3cTrays(),
    filaments,
    printerModel: "h3c",
  });
  assert.equal(withoutLabels.proposal[0].slot, 28);
  assert.equal(withoutLabels.proposal[0].materialMismatch, true);
  assert.equal(withoutLabels.proposal[1].slot, 249);
  assert.equal(withoutLabels.proposal[1].materialMismatch, undefined);
  assert.equal(withoutLabels.trays.find((t) => t.slot === 28).name, "PETG");

  // With library_labels: slot 28 uniquely resolves display alias; identity/source/dispatch fields untouched
  const withLabels = proposeFilaments({
    trays: makeH3cTrays(),
    filaments,
    printerModel: "h3c",
    libraryLabels: [INLAND_CLEAR],
  });
  assert.equal(withLabels.proposal[0].slot, 28);
  assert.equal(withLabels.proposal[0].materialMismatch, undefined);
  assert.equal(withLabels.proposal[1].slot, 249);
  assert.equal(withLabels.proposal[1].materialMismatch, undefined);
  assert.deepEqual(withLabels.problems, []);
  assert.deepEqual(withLabels.mapping, [
    { index: 1, slot: 28 },
    { index: 2, slot: 249 },
  ]);

  const tray28 = withLabels.trays.find((t) => t.slot === 28);
  assert.equal(tray28.name, "Inland PETG Translucent Clear");
  assert.equal(tray28.material, "PETG");
  assert.equal(tray28.filamentId, "GFG99");
  assert.equal(tray28.colour, "#FFFFFF80");
  assert.equal(tray28.nameSource, undefined);
  assert.equal(tray28.profileSource, undefined);

  // Explicit chosen recheck (#choice) still validates against raw live identity
  const chosenOk = proposeFilaments({
    trays: makeH3cTrays(),
    filaments,
    printerModel: "h3c",
    libraryLabels: [INLAND_CLEAR],
    chosen: [
      { index: 1, slot: 28, colour: "#FFFFFF80", material: "PETG", filamentId: "GFG99" },
      { index: 2, slot: 249, colour: "#56B7E6", material: "TPU", filamentId: "GFU03" },
    ],
  });
  assert.deepEqual(chosenOk.problems, []);
  assert.deepEqual(chosenOk.mapping, [
    { index: 1, slot: 28 },
    { index: 2, slot: 249 },
  ]);
});

test("Other brand matches uniquely with filamentId, but bare colour+polymer never blindly relabels PLA", () => {
  const trays = [
    {
      slot: 1, label: "A2", name: "PLA", colour: "#F26C95",
      material: "PLA", filamentId: "GFL96", feed: "ams", sliceable: true,
      profile: "/profiles/Generic PLA Silk.json",
    },
    {
      slot: 2, label: "A3", name: "PETG", colour: "#1A1A1A",
      material: "PETG", filamentId: "GFG99", feed: "ams", sliceable: true,
      profile: "/profiles/Generic PETG.json",
    },
  ];
  const res = proposeFilaments({
    trays,
    filaments: [
      { index: 1, name: "Pink part", colour: "#F26C95", material: "Acme Silk Pink PLA" },
      { index: 2, name: "Black frame", colour: "#1A1A1A", material: "Polymaker PolyLite PETG Black" },
    ],
    libraryLabels: [
      // Missing filamentId -> colour + polymer alone MUST NOT relabel PLA!
      { material: "PLA", name: "Acme Silk Pink PLA", vendor: "Acme", colour: "#F26C95" },
      // Matching filamentId + colour + material -> unique match succeeds
      { material: "PETG", name: "Polymaker PolyLite PETG Black", vendor: "Polymaker", filamentId: "GFG99", colour: "#1A1A1A" },
    ],
  });
  assert.equal(res.trays.find((t) => t.slot === 1).name, "PLA");
  assert.equal(res.proposal[0].materialMismatch, true);
  assert.equal(res.trays.find((t) => t.slot === 2).name, "Polymaker PolyLite PETG Black");
  assert.equal(res.proposal[1].materialMismatch, undefined);
});

test("Duplicate loaded spools, duplicate library labels, RFID/manual contradictions, and absent/malformed labels stay safe", () => {
  // 1. Two loaded slots with identical GFG99 + PETG + #FFFFFF80 -> ambiguous, neither relabeled
  const dupLoaded = [
    ...makeH3cTrays(),
    {
      slot: 31, label: "AMS-3H 4", name: "PETG", colour: "#FFFFFF80", opacity: "translucent",
      material: "PETG", filamentId: "GFG99", feed: "ams", sliceable: true,
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Generic PETG @BBL H3C.json",
    },
  ];
  const resDupLoaded = applyLibraryDisplayAliases(dupLoaded, undefined, [INLAND_CLEAR]);
  assert.equal(resDupLoaded.find((t) => t.slot === 28).name, "PETG");
  assert.equal(resDupLoaded.find((t) => t.slot === 31).name, "PETG");

  // 2. Two library labels both matching slot 28 -> ambiguous, neither applied
  const resDupLabels = applyLibraryDisplayAliases(makeH3cTrays(), undefined, [
    INLAND_CLEAR,
    { ...INLAND_CLEAR, name: "Other PETG Translucent Clear", vendor: "Other" },
  ]);
  assert.equal(resDupLabels.find((t) => t.slot === 28).name, "PETG");

  // 3. RFID contradiction -> RFID name and nameSource preserved
  const resRfid = applyLibraryDisplayAliases(makeH3cTrays(), undefined, [
    { material: "PLA", name: "Inland Apple Green PLA", vendor: "Inland", filamentId: "GFA01", colour: "#C2E189" },
  ]);
  const rfidTray = resRfid.find((t) => t.slot === 29);
  assert.equal(rfidTray.name, "Apple Green PLA Matte");
  assert.equal(rfidTray.nameSource, "rfid");
  assert.equal(rfidTray.profileSource, "rfid");

  // 4. Manual label preserved (never overwritten)
  const manualTrays = [{
    slot: 28, label: "AMS-3H 1", name: "Shop Custom PETG", nameSource: "manual",
    colour: "#FFFFFF80", opacity: "translucent", material: "PETG", filamentId: "GFG99",
    feed: "ams", sliceable: true, profile: "/profiles/Generic PETG @BBL H3C.json",
  }];
  const resManual = applyLibraryDisplayAliases(manualTrays, undefined, [INLAND_CLEAR]);
  assert.equal(resManual[0].name, "Shop Custom PETG");
  assert.equal(resManual[0].nameSource, "manual");

  // 5. Absent / empty / malformed labels -> prior behavior untouched
  assert.equal(applyLibraryDisplayAliases(makeH3cTrays(), undefined, []).find((t) => t.slot === 28).name, "PETG");
  assert.equal(applyLibraryDisplayAliases(makeH3cTrays(), undefined, [null, 42, {}]).find((t) => t.slot === 28).name, "PETG");
});

test("ambiguous or incomplete labels never become authoritative by trimming, slot collision or RFID", () => {
  const trays = makeH3cTrays();
  const target = trays.find(t=>t.slot===28);
  const read = (rows, labels, incomplete) => applyLibraryDisplayAliases(rows, incomplete, labels).find(t=>t.slot===28).name;
  assert.equal(read(trays, [{...INLAND_CLEAR,basePreset:"p".repeat(200)}]), INLAND_CLEAR.name);
  assert.equal(read(trays,[INLAND_CLEAR,{...INLAND_CLEAR,name:"p".repeat(129)}]), "PETG");
  assert.equal(read(trays,[INLAND_CLEAR],[{slot:28,label:"same physical slot"}]), "PETG");
  assert.equal(read([{...target,profileSource:"rfid"}],[INLAND_CLEAR]), "PETG");
  assert.equal(read([target,target],[INLAND_CLEAR]), "PETG");
  assert.equal(read(trays, [INLAND_CLEAR,...Array(255).fill({}),INLAND_CLEAR]), "PETG");
});

test("Pre-sliced plates ignore library_labels, and hints never bypass nozzle/external soft-feed restrictions", () => {
  // 1. Pre-sliced: library_labels never applied or widened
  const slicedRes = proposeFilaments({
    trays: makeH3cTrays(),
    filaments: [{ index: 1, name: "Shell", colour: "#FFFFFF80", material: "Inland PETG Translucent Clear" }],
    printerModel: "h3c",
    sliced: true,
    libraryLabels: [INLAND_CLEAR],
  });
  assert.equal(slicedRes.trays.find((t) => t.slot === 28).name, "PETG");
  assert.equal(slicedRes.proposal[0].verdict, "none");

  // 2. External TPU285 (2.85 mm) with nozzleIssue + manualFeedNote cannot be bypassed by 1.75 mm label
  const restrictedTrays = [
    {
      slot: 248, label: "8-Ext", name: "TPU", colour: "#1C1C1C",
      material: "TPU", filamentId: "GFU06", feed: "external", sliceable: false,
      nozzleIssue: "Dock 8 needs a TPU285 hotend",
      manualFeedNote: "Load 2.85 mm TPU by hand",
      nozzle: { diameter: 0.4, flow: "tpu285", type: "hardened_steel" },
    },
  ];
  const resBlocked = proposeFilaments({
    trays: restrictedTrays,
    filaments: [{ index: 1, name: "Cushion", colour: "#1C1C1C", material: "Custom Soft TPU" }],
    printerModel: "h3c",
    libraryLabels: [
      { material: "TPU", name: "Custom Soft TPU", filamentId: "GFU06", colour: "#1C1C1C", strandMm: 1.75 },
    ],
  });
  assert.equal(resBlocked.trays.length, 0);
  assert.equal(resBlocked.unavailable.length, 1);
  assert.equal(resBlocked.unavailable[0].name, "TPU");
  assert.match(resBlocked.unavailable[0].reason, /TPU285/);
});

test("Slot swap follows live slot automatically and colour swap invalidates alias", () => {
  // 1. Slot swap: spool moved from slot 28 to slot 31 (no slot in library_labels!)
  const swappedSlot = makeH3cTrays().map((t) => (t.slot === 28 ? { ...t, slot: 31, label: "AMS-3H 4" } : t));
  const resMoved = proposeFilaments({
    trays: swappedSlot,
    filaments: [{ index: 1, name: "Shell", colour: "#FFFFFF80", material: "Inland PETG Translucent Clear" }],
    printerModel: "h3c",
    libraryLabels: [INLAND_CLEAR],
  });
  assert.equal(resMoved.proposal[0].slot, 31);
  assert.equal(resMoved.proposal[0].materialMismatch, undefined);
  assert.equal(resMoved.trays.find((t) => t.slot === 31).name, "Inland PETG Translucent Clear");

  // 2. Colour swap on slot 28 (#FFFFFF80 -> #111111): alias no longer matches
  const swappedColour = makeH3cTrays().map((t) => (t.slot === 28 ? { ...t, colour: "#111111", opacity: "opaque" } : t));
  const resColour = proposeFilaments({
    trays: swappedColour,
    filaments: [{ index: 1, name: "Shell", colour: "#FFFFFF80", material: "Inland PETG Translucent Clear" }],
    printerModel: "h3c",
    libraryLabels: [INLAND_CLEAR],
  });
  assert.equal(resColour.trays.find((t) => t.slot === 28).name, "PETG");
  assert.equal(resColour.proposal[0].materialMismatch, true);
});
