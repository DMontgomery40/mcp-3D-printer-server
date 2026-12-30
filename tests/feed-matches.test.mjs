import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { feedClasses } from "../dist/cad/stock-identity.js";

const all = JSON.parse(readFileSync(new URL("../src/cad/materials.json", import.meta.url), "utf8"));

test("omits matches completely when no inputs carry colours (preserves deepEqual compatibility)", () => {
  const res = feedClasses({
    loaded: [{ material: "PLA", filamentId: "GFA01", profileSource: "rfid" }],
    sparesOnHand: [{ material: "PLA", name: "PLA Matte", vendor: "Bambu Lab", filamentId: "GFA01" }],
  }, all);
  assert.deepEqual(res, { status: "feed_classes", indices: [[0]] });
  assert.equal("matches" in res, false);
});

test("matches real loaded slots 28, 29, 31, 33, 36 and rejects near-colour slot 249", () => {
  const sparesOnHand = [
    { name: "Inland PETG Translucent Clear", vendor: "Inland", material: "PETG", filamentId: "GFG99", colour: "#FFFFFF80", opacity: "translucent" },
    { name: "Bambu PLA Matte Apple Green", vendor: "Bambu Lab", material: "PLA", filamentId: "GFA01", colour: "#C2E189" },
    { name: "Bambu PLA Matte Desert Tan", vendor: "Bambu Lab", material: "PLA", filamentId: "GFA01", colour: "#E8DBB7" },
    { name: "Bambu Lab TPU for AMS Gray (53102)", vendor: "Bambu Lab", material: "TPU-AMS", filamentId: "GFU02", colour: "#939393" },
    { name: "Inland Silk Pink", vendor: "Inland", material: "PLA", filamentId: "GFL96", colour: "#F26C95" },
    { name: "Bambu TPU 90A Sky Blue", vendor: "Bambu Lab", material: "TPU 90A", filamentId: "GFU03", colour: "#66C7FF" },
  ];

  // Slot 28 unnamed manual translucent PETG
  const loaded = [
    { material: "PETG", filamentId: "GFG99", colour: "#FFFFFF80", opacity: "translucent", nameSource: "manual" },
    { material: "PLA", name: "Apple Green PLA Matte", filamentId: "GFA01", colour: "#C2E189", nameSource: "rfid", profileSource: "rfid" },
    { material: "PLA", name: "Desert Tan PLA Matte", filamentId: "GFA01", colour: "#E8DBB7", nameSource: "rfid", profileSource: "rfid" },
    { material: "TPU", name: "Gray TPU for AMS", filamentId: "GFU02", colour: "#939393FF", nameSource: "rfid", profileSource: "rfid" },
    { material: "PLA", name: "Inland Silk Pink", filamentId: "GFL96", colour: "#F26C95", nameSource: "manual" },
    { material: "TPU", filamentId: "GFU03", colour: "#56B7E6", profileSource: "rfid" },
  ];

  const res = feedClasses({ loaded, sparesOnHand }, all);
  assert.equal(res.status, "feed_classes");
  assert.deepEqual(res.matches, [0, 1, 2, 3, 4, null]);

  // Slot 28 also matches when explicitly named "Inland PETG Translucent Clear"
  const named28 = feedClasses({
    loaded: [{ material: "PETG", name: "Inland PETG Translucent Clear", filamentId: "GFG99", colour: "#FFFFFF80", opacity: "translucent", nameSource: "manual" }],
    sparesOnHand,
  }, all);
  assert.deepEqual(named28.matches, [0]);
});

test("rejects duplicate spares and duplicate loaded rolls to preserve unique stable 1-to-1 pairing", () => {
  const spare = { name: "Inland Silk Pink", vendor: "Inland", material: "PLA", filamentId: "GFL96", colour: "#F26C95" };
  const loaded = { material: "PLA", name: "Inland Silk Pink", filamentId: "GFL96", colour: "#F26C95", nameSource: "manual" };

  // Two identical saved rolls -> ambiguous -> null
  assert.deepEqual(feedClasses({ loaded: [loaded], sparesOnHand: [spare, { ...spare }] }, all).matches, [null]);

  // Two identical loaded rolls competing for one saved roll -> both null
  assert.deepEqual(feedClasses({ loaded: [loaded, { ...loaded }], sparesOnHand: [spare] }, all).matches, [null, null]);
});

test("rejects mismatched vendor, conflicting identity, opacity/alpha mismatch, incompatible diameters, and bare class/preset", () => {
  // Mismatched vendor (manual)
  assert.deepEqual(feedClasses({
    loaded: [{ material: "PLA", vendor: "Inland", name: "Silk Pink", filamentId: "GFL96", colour: "#F26C95" }],
    sparesOnHand: [{ material: "PLA", vendor: "Polymaker", name: "Silk Pink", filamentId: "GFL96", colour: "#F26C95" }],
  }, all).matches, [null]);

  // Mismatched vendor (RFID Bambu vs third-party spare)
  assert.deepEqual(feedClasses({
    loaded: [{ material: "TPU", name: "Gray TPU for AMS", filamentId: "GFU02", colour: "#939393", profileSource: "rfid" }],
    sparesOnHand: [{ material: "TPU-AMS", vendor: "Inland", name: "Gray TPU for AMS", filamentId: "GFU02", colour: "#939393" }],
  }, all).matches, [null]);

  // Incompatible strand diameters (1.75 mm vs 2.85 mm)
  assert.deepEqual(feedClasses({
    loaded: [{ material: "TPU", filamentId: "GFU03", colour: "#56B7E6", strandMm: 1.75 }],
    sparesOnHand: [{ material: "TPU", filamentId: "GFU03", colour: "#56B7E6", strandMm: 2.85 }],
  }, all).matches, [null]);

  // Translucent alpha #FFFFFF80 must NOT match opaque #FFFFFF, nor opacity translucent vs opaque
  assert.deepEqual(feedClasses({
    loaded: [{ material: "PETG", filamentId: "GFG99", colour: "#FFFFFF80", opacity: "translucent" }],
    sparesOnHand: [{ material: "PETG", filamentId: "GFG99", colour: "#FFFFFF", opacity: "opaque" }],
  }, all).matches, [null]);

  // Conflicting identity (PLA claiming ASA)
  assert.deepEqual(feedClasses({
    loaded: [{ material: "PLA", name: "Bambu ASA", filamentId: "GFA00", colour: "#112233" }],
    sparesOnHand: [{ material: "PLA", name: "Bambu PLA Basic", filamentId: "GFA00", colour: "#112233" }],
  }, all).matches, [null]);

  // Neither material class + colour alone (no filamentId, unnamed) nor preset alone (no colour) imply physical roll
  assert.deepEqual(feedClasses({
    loaded: [
      { material: "PLA", colour: "#FF0000" },
      { material: "PETG", filamentId: "GFG99" },
    ],
    sparesOnHand: [
      { material: "PLA", name: "Generic Red PLA", colour: "#FF0000" },
      { material: "PETG", filamentId: "GFG99", name: "Some PETG" },
    ],
  }, all).matches, [null, null]);
});
