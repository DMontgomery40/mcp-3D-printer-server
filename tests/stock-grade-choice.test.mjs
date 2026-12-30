import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ROOT = process.env.STOCK_MATCH_TEST_DIST ?? path.join(REPO_ROOT, "dist");
const { matchesDesign } = await import(pathToFileURL(path.join(DIST_ROOT, "counterpart", "stock-match.js")).href);
const { proposeFilaments } = await import(pathToFileURL(path.join(DIST_ROOT, "counterpart", "filaments.js")).href);

test("feed-class aliases work without assigning a generic spool a catalog hardness", () => {
  const plain={material:"TPU-AMS",name:"TPU-AMS"};
  const generic={...plain,filamentId:"GFU98",name:"Generic TPU for AMS"};
  const known={...plain,filamentId:"GFU02",name:"Gray TPU for AMS",profileSource:"rfid"};
  for(const feed of [plain,generic,known]) {
    assert.equal(matchesDesign("TPU for AMS",feed),true,feed.name);
    assert.equal(matchesDesign("TPU 90A",feed),false,feed.name);
  }
  assert.equal(matchesDesign("TPU 68D",generic),false);
  assert.equal(matchesDesign("TPU 68D",plain),false);
  assert.equal(matchesDesign("TPU 68D",known),true);
  assert.equal(matchesDesign("Bambu TPU for AMS",generic),false);
  assert.equal(matchesDesign("TPU 90A",{material:"TPU",name:"TPU 90A",filamentId:"GFU03",nozzle:{flow:"tpu285"}}),false);
  assert.equal(matchesDesign("TPU 75A",{material:"TPU",name:"Bambu TPU 75A(2.85mm)",filamentId:"GFU06",nozzle:{flow:"standard"}}),false);
});

test("a clear finish can qualify either end of the polymer name", () => {
  for(const wanted of ["PETG Clear", "Clear PETG", "Transparent PETG", "PETG Translucent"]) {
    const roll={material:"PETG",name:"Translucent Teal PETG",filamentId:"GFG01"};
    assert.equal(matchesDesign(wanted,{...roll,opacity:"translucent"}),true,wanted);
    assert.equal(matchesDesign(wanted,{...roll,opacity:"opaque"}),false,wanted);
  }
  assert.equal(matchesDesign("PETG Clear",{material:"PCTG",opacity:"clear"}),false);
});

test("TPU hardness & diameter matrix: exact TPU requests reject conflicting hardness/diameter/generic IDs while accepting exact preset/RFID/manual matches", () => {
  // Exact regression from prompt: TPU 90A vs GFU02, GFU01, GFU00, GFU04, GFU06, GFU99, GFU03
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "TPU", filamentId: "GFU02" }), false); // TPU for AMS (68D)
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "TPU", filamentId: "GFU01" }), false); // unknown/unverified ID
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "TPU", filamentId: "GFU00" }), false); // TPU 95A HF
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "TPU", filamentId: "GFU04" }), false); // TPU 85A
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "TPU", filamentId: "GFU06" }), false); // TPU 75A (2.85mm)
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "TPU", filamentId: "GFU99" }), false); // Generic TPU (unknown hardness)
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "TPU", filamentId: "GFU03" }), true);  // Exact selected preset GFU03 (H3C 7-Ext)

  // Contradicting explicit tray name overrides borrowed preset ID
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "Overture TPU 95A", filamentId: "GFU03" }), false);
  // Explicit third-party manual label with matching Shore hardness succeeds
  assert.equal(matchesDesign("TPU 90A", { material: "TPU", name: "Overture TPU 90A", filamentId: "GFU99" }), true);

  // 75A (2.85 mm) vs 90A (1.75 mm)
  assert.equal(matchesDesign("TPU 75A", { material: "TPU", name: "TPU", filamentId: "GFU06", nozzle: { flow: "tpu285" } }), true);
  assert.equal(matchesDesign("TPU 75A", { material: "TPU", name: "TPU", filamentId: "GFU03", nozzle: { flow: "standard" } }), false);
  assert.equal(matchesDesign("TPU 75A", { material: "TPU", name: "TPU", filamentId: "GFU97", nozzle: { flow: "tpu285" } }), false); // Generic 2.85mm doesn't prove 75A

  // Non-catalog "TPU 95A" matches 95A HF (GFU00) and manual 95A, rejects 90A / 68D / generic
  assert.equal(matchesDesign("TPU 95A", { material: "TPU", name: "TPU", filamentId: "GFU00" }), true);
  assert.equal(matchesDesign("TPU 95A", { material: "TPU", name: "SainSmart TPU 95A", filamentId: "GFU99" }), true);
  assert.equal(matchesDesign("TPU 95A", { material: "TPU", name: "TPU", filamentId: "GFU03" }), false);
  assert.equal(matchesDesign("TPU 95A", { material: "TPU", name: "TPU", filamentId: "GFU02" }), false);
  assert.equal(matchesDesign("TPU 95A", { material: "TPU", name: "TPU", filamentId: "GFU99" }), false);

  // TPU for AMS (68D)
  assert.equal(matchesDesign("TPU for AMS", { material: "TPU-AMS", name: "Gray TPU for AMS", filamentId: "GFU02", nameSource: "rfid" }), true);
  assert.equal(matchesDesign("TPU for AMS", { material: "TPU", name: "TPU", filamentId: "GFU03" }), false);

  // Generic "TPU" matches standard flexible TPU (GFU99, GFU03) but NOT rigid-ish TPU-AMS (GFU02)
  assert.equal(matchesDesign("TPU", { material: "TPU", name: "TPU", filamentId: "GFU99" }), true);
  assert.equal(matchesDesign("TPU", { material: "TPU", name: "TPU", filamentId: "GFU03" }), true);
  assert.equal(matchesDesign("TPU", { material: "TPU", name: "TPU", filamentId: "GFU02" }), false);
});

test("Rigid finish, filled (CF/GF), support, foam, and optical (clear/translucent vs opaque) matrix", () => {
  // Basic vs Matte vs Generic PLA
  assert.equal(matchesDesign("PLA Matte", { material: "PLA", name: "PLA", filamentId: "GFA00" }), false); // PLA Basic preset
  assert.equal(matchesDesign("PLA Matte", { material: "PLA", name: "Sunflower Yellow PLA Basic", filamentId: "GFA00", nameSource: "rfid" }), false);
  assert.equal(matchesDesign("PLA Matte", { material: "PLA", name: "PLA", filamentId: "GFL99" }), false); // Generic PLA
  assert.equal(matchesDesign("PLA Matte", { material: "PLA", name: "Apple Green PLA Matte", filamentId: "GFA01", nameSource: "rfid" }), true);
  assert.equal(matchesDesign("PLA Matte", { material: "PLA", name: "PLA", filamentId: "GFA01" }), true);
  assert.equal(matchesDesign("PLA Basic", { material: "PLA", name: "Apple Green PLA Matte", filamentId: "GFA01", nameSource: "rfid" }), false);
  assert.equal(matchesDesign("PLA Basic", { material: "PLA", name: "PLA", filamentId: "GFA00" }), true);

  // Generic "PLA" accepts standard PLA Basic/Matte/Generic, rejects CF/GF, Support, Foam
  assert.equal(matchesDesign("PLA", { material: "PLA", name: "Apple Green PLA Matte", filamentId: "GFA01", nameSource: "rfid" }), true);
  assert.equal(matchesDesign("PLA", { material: "PLA", name: "PLA", filamentId: "GFL99" }), true);
  assert.equal(matchesDesign("PLA", { material: "PLA", name: "PLA", filamentId: "GFA50" }), false); // PLA-CF
  assert.equal(matchesDesign("PLA", { material: "PLA", name: "PLA", filamentId: "GFS02" }), false); // Support For PLA
  assert.equal(matchesDesign("PLA", { material: "PLA", name: "PLA", filamentId: "GFA11" }), false); // PLA Aero

  // Filled CF/GF requests
  assert.equal(matchesDesign("PLA-CF", { material: "PLA-CF", name: "PLA-CF", filamentId: "GFA50" }), true);
  assert.equal(matchesDesign("PLA-CF", { material: "PLA", name: "PLA", filamentId: "GFA00" }), false);
  assert.equal(matchesDesign("PETG-CF", { material: "PETG", name: "PETG", filamentId: "GFG99" }), false);
  assert.equal(matchesDesign("ABS-GF", { material: "ABS", name: "ABS", filamentId: "GFB00" }), false);

  // Clear / Translucent vs Opaque
  assert.equal(matchesDesign("PETG Translucent", { material: "PETG", name: "PETG", filamentId: "GFG00", opacity: "opaque" }), false);
  assert.equal(matchesDesign("PETG Translucent", { material: "PETG", name: "PETG", filamentId: "GFG99", opacity: "opaque", colour: "#FFFFFF" }), false);
  assert.equal(matchesDesign("PETG Translucent", { material: "PETG", name: "Translucent Teal PETG", filamentId: "GFG01", opacity: "translucent", nameSource: "rfid" }), true);
  assert.equal(matchesDesign("Clear PETG", { material: "PETG", name: "PETG", filamentId: "GFG99", opacity: "opaque", colour: "#FFFFFF" }), false);
  assert.equal(matchesDesign("Clear PETG", { material: "PETG", name: "PETG", filamentId: "GFG99", opacity: "translucent", colour: "#FFFFFF80" }), true);

  // Support vs regular
  assert.equal(matchesDesign("Support For PLA", { material: "PLA", name: "PLA", filamentId: "GFA00" }), false);
  assert.equal(matchesDesign("Support For PLA", { material: "PLA", name: "Support For PLA", filamentId: "GFS02" }), true);
});

test("Multi-spool and single-spool proposals: wrong grade falls back with materialMismatch, colour change on matching grade works, and library_labels interplay stays intact", () => {
  const h3cTrays = [
    {
      slot: 28, label: "AMS-3H 1", name: "PETG", colour: "#FFFFFF80", opacity: "translucent",
      material: "PETG", filamentId: "GFG99", feed: "ams", sliceable: true,
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Generic PETG @BBL H3C.json",
    },
    {
      slot: 29, label: "AMS-3H 2", name: "Sunflower Yellow PLA Basic", colour: "#FEC600",
      material: "PLA", filamentId: "GFA00", feed: "ams", sliceable: true,
      nameSource: "rfid", profileSource: "rfid",
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Bambu PLA Basic @BBL H3C.json",
    },
    {
      slot: 30, label: "AMS-3H 3", name: "Apple Green PLA Matte", colour: "#C2E189",
      material: "PLA", filamentId: "GFA01", feed: "ams", sliceable: true,
      nameSource: "rfid", profileSource: "rfid",
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Bambu PLA Matte @BBL H3C.json",
    },
    {
      slot: 33, label: "AMS-3H 6", name: "Gray TPU for AMS", colour: "#56B7E6",
      material: "TPU", filamentId: "GFU02", feed: "ams", sliceable: true,
      nameSource: "rfid", profileSource: "rfid",
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Bambu TPU for AMS @BBL H3C.json",
    },
    {
      slot: 249, label: "7-Ext", name: "TPU", colour: "#112233",
      material: "TPU", filamentId: "GFU03", feed: "external", sliceable: true,
      nozzle: { diameter: 0.4, flow: "standard", type: "hardened_steel" },
      profile: "/profiles/Bambu TPU 90A @BBL H3C.json",
    },
  ];

  // 1. Multi-spool: TPU 90A + Inland PETG Translucent Clear (via library_labels)
  const multiRes = proposeFilaments({
    trays: h3cTrays,
    printerModel: "h3c",
    filaments: [
      { index: 1, name: "Shell", colour: "#FFFFFF80", material: "Inland PETG Translucent Clear" },
      { index: 2, name: "Soft pad", colour: "#112233", material: "TPU 90A" },
    ],
    libraryLabels: [{
      material: "PETG", name: "Inland PETG Translucent Clear", vendor: "Inland",
      finish: "Translucent", opacity: "translucent", filamentId: "GFG99", colour: "#FFFFFF80",
    }],
  });
  assert.equal(multiRes.proposal[0].slot, 28);
  assert.equal(multiRes.proposal[0].materialMismatch, undefined);
  assert.equal(multiRes.proposal[1].slot, 249);
  assert.equal(multiRes.proposal[1].materialMismatch, undefined);

  // 2. When NO TPU 90A is loaded, slot 33 (GFU02) is suggested only with materialMismatch=true (never silent match!)
  const fallbackRes = proposeFilaments({
    trays: h3cTrays.filter((t) => t.slot !== 249),
    printerModel: "h3c",
    filaments: [{ index: 1, name: "Soft pad", colour: "#56B7E6", material: "TPU 90A" }],
  });
  assert.equal(fallbackRes.proposal[0].slot, 33);
  assert.equal(fallbackRes.proposal[0].materialMismatch, true);

  // 3. Colour change on matching grade (green-ish PLA Matte picks Apple Green PLA Matte with verdict="closest" and NO mismatch)
  const matteColourChange = proposeFilaments({
    trays: h3cTrays,
    printerModel: "h3c",
    filaments: [{ index: 1, name: "Cap", colour: "#226622", material: "PLA Matte" }],
  });
  assert.equal(matteColourChange.proposal[0].slot, 30);
  assert.equal(matteColourChange.proposal[0].verdict, "closest");
  assert.equal(matteColourChange.proposal[0].materialMismatch, undefined);

  // 4. Single-spool proposal with library_labels preserves display alias cleanly
  const singleRes = proposeFilaments({
    trays: h3cTrays,
    printerModel: "h3c",
    filaments: [],
    single: { preferredMaterial: "PETG" },
    libraryLabels: [{
      material: "PETG", name: "Inland PETG Translucent Clear", vendor: "Inland",
      finish: "Translucent", opacity: "translucent", filamentId: "GFG99", colour: "#FFFFFF80",
    }],
  });
  assert.equal(singleRes.trays.find((t) => t.slot === 28).name, "Inland PETG Translucent Clear");
});

test("An ungraded Studio colour can use either TPU feed. A design's mechanical grade still controls.",async()=>{
  const {matchesColourSlot}=await import('../dist/counterpart/stock-match.js');
  const loaded={material:"TPU",name:"Gray TPU for AMS",filamentId:"GFU02",profileSource:"rfid",nozzle:{flow:"standard"}};
  assert.equal(matchesColourSlot("TPU",loaded),true);
  assert.equal(matchesDesign("TPU",loaded),false);
  assert.equal(matchesColourSlot("TPU 90A",loaded),false);
  assert.equal(matchesColourSlot("TPU 75A (2.85mm)",loaded),false);
  assert.equal(matchesColourSlot("TPU clear",loaded),false);
  assert.equal(matchesColourSlot("TPU",{...loaded,nozzle:{flow:"tpu285"}}),false);
  assert.equal(matchesColourSlot("TPU",{...loaded,material:"PLA"}),false);
});
