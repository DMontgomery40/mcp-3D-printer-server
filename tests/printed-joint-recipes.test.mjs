import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyRecipeStock,
  jointRecipes,
  parseShoreHardness,
  selectJointRecipes,
} from "../dist/cad/printed-joint-recipes.js";
import { architecture } from "../dist/cad/architecture.js";

test("catalog carries all 5 primary recipes with real URLs, accurate showcase attributions, and no 6.4 mm beam cutoff", () => {
  assert.deepEqual(jointRecipes.map((r) => r.id), [
    "sandwiched_flex_hinge",
    "strap_rigid_housing",
    "graded_hardness_elastomer",
    "ligament_ball_vertebra",
    "beam_interlock_seam",
  ]);
  for (const r of jointRecipes) {
    assert.ok(r.sources.length >= 1, r.id);
    for (const s of r.sources) assert.match(s.url, /^https:\/\//, s.label);
  }

  // Provenance corrections: Maker Watch credits @MakerWorld (not established Bambu Lab authorship); @riccky.svg spelling
  const strap = jointRecipes.find((r) => r.id === "strap_rigid_housing");
  assert.match(strap.sources[0].label, /@MakerWorld/);
  assert.equal(strap.sources[0].url, "https://bambulab.cn/zh-cn/h3c/showcase");
  assert.doesNotMatch(strap.device_transfer_note, /Bambu-authored/i);

  const graded = jointRecipes.find((r) => r.id === "graded_hardness_elastomer");
  assert.match(graded.sources[0].label, /@riccky\.svg/);

  // Verified H2D official 3MF sources remain intact
  const beam = jointRecipes.find((r) => r.id === "beam_interlock_seam");
  assert.equal(beam.provenance, "official_bambu_3mf_verified");
  assert.doesNotMatch(JSON.stringify(beam), /6\.4\s*mm/i);
  assert.match(beam.construction, /post-slice|voxel|embedding_wall_into_infill/i);
});

test("only direct project inspection counts as verified 3MF evidence", () => {
  const sources = jointRecipes.flatMap(r => r.sources);
  const files = sources.filter(s => s.kind === "official_bambu_3mf_verified");
  assert.ok(files.length);
  for (const row of files) assert.match(row.conditions, /\.3mf\b/i, row.label);
  assert.equal(sources.find(s => s.url.includes("/profiles/BBL/filament"))?.kind, "official_slicer_profiles");
  assert.equal(sources.find(s => s.url.endsWith("/InterlockingGenerator.cpp"))?.kind, "official_slicer_source");
  for (const s of sources.filter(s => s.url.includes("makerworld.com/"))) {
    assert.equal(s.kind, "official_showcase_architecture", s.label);
  }
});

test("a removable base strip trial follows the selected hinge materials and usable paths", () => {
  const pick = (body, flex, count = 2) => selectJointRecipes(
    { functions: ["bend", "index"], joint_kind: "sandwiched_flex_hinge" },
    { simultaneous_paths: count, printer: { tools: [{filamentDiameterMm: 1.75}, {filamentDiameterMm: 2.85}] },
      stock: [body, flex].map((grade, index) => ({grade, location: "loaded", index, slot: index})) },
  )[0];
  const pla = "Bambu PLA Matte", soft = "Bambu TPU 75A(2.85mm)";
  const match = pick(pla, soft);
  assert.match(match.slicer_knobs.join(" "), /removable PLA strip/);
  assert.match(match.verify.join(" "), /perpendicular lever arm/);
  assert.ok(match.sources.some(s => s.kind === "documented_practitioner_build"));
  for (const other of [pick("Bambu ASA", soft), pick(pla, "Bambu TPU 90A"), pick(pla, soft, 1)]) {
    assert.doesNotMatch(other.slicer_knobs.join(" "), /removable PLA strip/);
  }
});

test("classifyRecipeStock and parseShoreHardness separate Shore A/D, ungraded elastomers, supports, foams, and unknown grades", () => {
  assert.deepEqual(parseShoreHardness("Bambu TPU 90A"), { scale: "A", value: 90 });
  assert.deepEqual(parseShoreHardness("TPEE 45D"), { scale: "D", value: 45 });
  assert.deepEqual(parseShoreHardness("Bambu TPU for AMS"), { scale: "D", value: 68 });
  assert.equal(parseShoreHardness("Generic TPU"), undefined);

  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "Generic TPU", family: "TPU" }).kind, "ungraded_elastomer");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "TPEE 35D" }).kind, "soft_elastomer");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "TPEE 45D" }).kind, "medium_elastomer");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "Bambu TPU for AMS" }).kind, "firm_elastomer");

  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "Mystery Fil 3000" }).kind, "unknown");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "ColorFabb nGen Clear" }).kind, "unknown");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "unresolved" }).kind, "unknown");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "Bambu Support for PLA" }).kind, "support");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "Bambu PLA Aero" }).kind, "foam");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "Inland PETG Translucent Clear" }).kind, "rigid");
  assert.equal(classifyRecipeStock({ location: "loaded", index: 0, grade: "Polymaker PolyLite ASA Black" }).kind, "rigid");
});

test("non-greedy assignment preserves exact elastomer matches, flags ungraded TPU, and never treats unknown grades as rigid", () => {
  // 1. Non-greedy: soft_elastomer comes before medium_elastomer in ligament_ball_vertebra.
  //    Stock has loaded TPU 90A (medium) + spare TPU 95A (firm). Optimal assignment MUST keep TPU 90A exact for medium_ball_damper!
  const spine = selectJointRecipes(
    { functions: ["bend", "dampen", "locate"], joint_kind: "ligament_ball_vertebra" },
    {
      simultaneous_paths: 3,
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Inland PETG Translucent Clear", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 1, grade: "Bambu TPU 90A", family: "TPU", strandMm: 1.75 },
        { location: "spare", index: 0, grade: "Generic TPU 95A", family: "TPU", strandMm: 1.75 },
      ],
    },
  )[0];
  const ball = spine.assignments.find((a) => a.role === "medium_ball_damper");
  const lig = spine.assignments.find((a) => a.role === "soft_ligament");
  assert.equal(ball.status, "exact");
  assert.equal(ball.chosen.grade, "Bambu TPU 90A");
  assert.equal(lig.status, "substituted");
  assert.equal(lig.chosen.grade, "Generic TPU 95A");

  // 2. Unidentified "Generic TPU" is substituted with unverified-hardness warning (NEVER exact medium!)
  const ungraded = selectJointRecipes(
    { functions: ["bend", "dampen", "locate"], joint_kind: "ligament_ball_vertebra" },
    {
      simultaneous_paths: 2,
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Generic ASA", family: "ASA", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 1, grade: "Generic TPU", family: "TPU", strandMm: 1.75 },
      ],
    },
  )[0];
  assert.equal(ungraded.stock_status, "on_hand_substitution");
  assert.ok(ungraded.assignments.filter((a) => a.required_class !== "rigid").every((a) => a.status !== "exact"));
  assert.ok(ungraded.warnings.some((w) => /no stated Shore A\/D hardness|unverified/i.test(w)));

  // 3. Unknown opaque grade is NEVER accepted as exact rigid
  const unknownOnly = selectJointRecipes(
    { functions: ["bend", "permanent"], joint_kind: "strap_rigid_housing" },
    {
      simultaneous_paths: 2,
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Mystery Fil 3000", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 1, grade: "Bambu TPU 85A", family: "TPU", strandMm: 1.75 },
      ],
    },
  )[0];
  assert.equal(unknownOnly.stock_status, "supported_not_on_hand");
  assert.deepEqual(unknownOnly.missing_roles, ["rigid_housing"]);
});

test("duplicate identical elastomer rolls fall back to geometry_graded instead of faking multi-hardness, and 1-path single-stock succeeds with one-build", () => {
  // Duplicate rolls of the exact same grade (TPU 90A loaded + TPU 90A spare) on graded_hardness_elastomer:
  const dup = selectJointRecipes(
    { functions: ["conform", "dampen"], constraints: ["one-build"], joint_kind: "graded_hardness_elastomer" },
    {
      simultaneous_paths: 1,
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Generic TPU 90A", family: "TPU", strandMm: 1.75 },
        { location: "spare", index: 0, grade: "Generic TPU 90A", family: "TPU", strandMm: 1.75 },
      ],
    },
  )[0];
  // 1-path printer + single-stock geometry fallback -> succeeds as on_hand_substitution (NOT unmet_constraint!)
  assert.equal(dup.stock_status, "on_hand_substitution");
  assert.ok(dup.assignments.some((a) => a.status === "geometry_graded"));

  // True 2-material recipe (PETG + TPU 95A) on 1-path printer with one-build -> unmet_constraint
  const twoMatOnOnePath = selectJointRecipes(
    { functions: ["permanent", "bend"], constraints: ["one-build"], joint_kind: "beam_interlock_seam" },
    {
      simultaneous_paths: 1,
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Generic PETG", family: "PETG", strandMm: 1.75 },
        { location: "spare", index: 0, grade: "Generic TPU 95A", family: "TPU", strandMm: 1.75 },
      ],
    },
  )[0];
  assert.equal(twoMatOnOnePath.stock_status, "unmet_constraint");
  assert.ok(twoMatOnOnePath.warnings.some((w) => /1 simultaneous path/i.test(w)));
});

test("distinguishes known incompatible 2.85 mm toolhead from unknown toolhead and unknown feed path", () => {
  // 1. Known 1.75 mm-only printer with ONLY 2.85 mm TPU 75A -> unmet_constraint (incompatible toolhead)
  const incompat = selectJointRecipes(
    { functions: ["bend", "index"], joint_kind: "sandwiched_flex_hinge" },
    {
      printer: { tools: [{ filamentDiameterMm: 1.75 }, { filamentDiameterMm: 1.75 }] },
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Bambu PLA Matte", family: "PLA", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 7, grade: "Bambu TPU 75A(2.85mm)", family: "TPU", strandMm: 2.85 },
      ],
    },
  )[0];
  assert.equal(incompat.stock_status, "unmet_constraint");
  assert.ok(incompat.warnings.some((w) => /incompatible with the printer's reported toolhead strand diameter/i.test(w)));

  // 2. Same 1.75 mm-only printer also has 1.75 mm TPU 90A -> skips incompatible 2.85 mm and uses 1.75 mm TPU 90A
  const fallback175 = selectJointRecipes(
    { functions: ["bend", "index"], joint_kind: "sandwiched_flex_hinge" },
    {
      printer: { tools: [{ filamentDiameterMm: 1.75 }, { filamentDiameterMm: 1.75 }] },
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Bambu PLA Matte", family: "PLA", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 7, grade: "Bambu TPU 75A(2.85mm)", family: "TPU", strandMm: 2.85 },
        { location: "spare", index: 0, grade: "Bambu TPU 90A", family: "TPU", strandMm: 1.75 },
      ],
    },
  )[0];
  assert.equal(fallback175.stock_status, "on_hand_substitution");
  assert.equal(fallback175.assignments.find((a) => a.role === "compliant_damper_web").chosen.grade, "Bambu TPU 90A");

  // 3. Unknown feed path & unknown toolhead diameter -> NOT blanket-rejected; emits explicit verification warnings
  const unknownPath = selectJointRecipes(
    { functions: ["bend", "index"], joint_kind: "sandwiched_flex_hinge" },
    {
      printer: { inventory: "unknown" },
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Bambu PLA Matte", family: "PLA", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 7, grade: "Bambu TPU 75A(2.85mm)", family: "TPU", strandMm: 2.85 },
      ],
    },
  )[0];
  assert.equal(unknownPath.stock_status, "original_matched");
  assert.ok(unknownPath.warnings.some((w) => /Simultaneous material-path count is unknown/i.test(w)));
  assert.ok(unknownPath.warnings.some((w) => /2\.85 mm.*unverified/i.test(w)));
});

test("architecture() surfaces compact recipes for compliant motion and omits them for pure magnetic/rigid splits", () => {
  const compliant = architecture(
    { functions: ["fold", "index"], constraints: ["no-inserts"] },
    {
      printer: { tools: [{}, {}] },
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Bambu ASA", family: "ASA", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 1, grade: "Bambu TPU 90A", family: "TPU", strandMm: 1.75 },
      ],
    },
    true,
  );
  assert.ok(Array.isArray(compliant.recipes) && compliant.recipes.length >= 1);
  assert.ok(compliant.recipes.some((r) => r.id === "sandwiched_flex_hinge"));

  const rigidOnly = architecture({ functions: ["open", "locate"] });
  assert.equal(rigidOnly.recipes, undefined);
});

test("320-spool library (64 loaded + 256 spares) assigns in <25 ms while preserving exact elastomer matches", () => {
  const stock = [];
  for (let i = 0; i < 64; i++) {
    stock.push({
      location: "loaded",
      index: i,
      slot: i,
      grade: i % 3 === 0 ? `Maker${i} PETG Black` : i % 3 === 1 ? `Maker${i} TPU 90A Color${i}` : `Maker${i} TPU`,
      strandMm: 1.75,
    });
  }
  for (let i = 0; i < 254; i++) {
    stock.push({
      location: "spare",
      index: i,
      grade: i % 2 === 0 ? `Brand${i} ASA Matte` : `Brand${i} TPU 95A Color${i}`,
      strandMm: 1.75,
    });
  }
  // Exact soft elastomer buried at the very end of 256 spares:
  stock.push({ location: "spare", index: 254, grade: "Bambu TPU 75A(2.85mm)", family: "TPU", strandMm: 2.85 });
  stock.push({ location: "spare", index: 255, grade: "Bambu TPU 85A", family: "TPU", strandMm: 1.75 });

  const req = { functions: ["bend", "dampen", "locate"], joint_kind: "ligament_ball_vertebra" };
  const ctx = {
    simultaneous_paths: 3,
    printer: {
      tools: [
        { dock: 1, flow: "standard", diameterMm: 0.4, slot: 0 },
        { dock: 2, flow: "highflow", diameterMm: 0.4, slot: 1 },
        { dock: 3, flow: "tpu285", diameterMm: 0.4, slot: 7 },
      ],
    },
    stock,
  };
  // Warm up JIT and take the best of 5 runs so shared CI runner preemption jitter doesn't flake steady-state timing.
  selectJointRecipes(req, ctx);
  let rec;
  let elapsedMs = Infinity;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    rec = selectJointRecipes(req, ctx)[0];
    elapsedMs = Math.min(elapsedMs, performance.now() - t0);
  }

  assert.ok(elapsedMs < 25, `320-spool assignment took ${elapsedMs.toFixed(2)} ms (expected <25 ms)`);
  assert.equal(rec.assignments.find((a) => a.role === "rigid_vertebra").status, "exact");
  assert.equal(rec.assignments.find((a) => a.role === "soft_ligament").status, "exact");
  assert.equal(rec.assignments.find((a) => a.role === "soft_ligament").chosen.grade, "Bambu TPU 75A(2.85mm)");
  assert.equal(rec.assignments.find((a) => a.role === "medium_ball_damper").status, "exact");
  assert.match(rec.assignments.find((a) => a.role === "soft_ligament").note, /heuristic|not a reference-grade certification/i);
});

test("all candidate joints share the current inventory and reclassify it after a slot change", () => {
  const needed = { functions: ["bend", "dampen", "locate"] };
  const context = {
    simultaneous_paths: 3,
    stock: [
      {location: "loaded", index: 0, slot: 0, grade: "Bambu PETG HF", strandMm: 1.75},
      {location: "loaded", index: 1, slot: 1, grade: "Generic TPU 90A", strandMm: 1.75},
      {location: "spare", index: 0, grade: "Bambu TPU 85A", strandMm: 1.75},
    ],
  };
  function allChoices() {
    const all = selectJointRecipes(needed, context);
    assert.ok(all.length > 1);
    for (const recipe of all) {
      const [only] = selectJointRecipes({...needed, joint_kind: recipe.id}, context);
      assert.deepEqual(recipe.assignments, only.assignments, recipe.id);
    }
    return all.flatMap(r => r.assignments.flatMap(a => a.chosen ? [a.chosen.grade] : []));
  }
  assert.ok(allChoices().includes("Generic TPU 90A"));
  // Refresh the same stock array in place. Location and slot are unchanged.
  context.stock[1].grade = "Generic TPU 95A";
  const updated = allChoices();
  assert.ok(!updated.includes("Generic TPU 90A"));
  assert.ok(updated.includes("Generic TPU 95A"));
});

test("same rated hardness across two colourways or two ungraded TPUs never fakes multi-hardness", () => {
  const sameShore = selectJointRecipes(
    { functions: ["conform", "dampen"], joint_kind: "graded_hardness_elastomer" },
    {
      simultaneous_paths: 2,
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Inland TPU 90A Black", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 1, grade: "Overture TPU 90A Red", strandMm: 1.75 },
      ],
    },
  )[0];
  assert.equal(sameShore.stock_status, "on_hand_substitution");
  assert.ok(sameShore.assignments.some((a) => a.status === "geometry_graded"), "two 90A colourways must collapse to geometry_graded");

  const twoUngraded = selectJointRecipes(
    { functions: ["conform", "dampen"], joint_kind: "graded_hardness_elastomer" },
    {
      simultaneous_paths: 2,
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Generic TPU Black", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 1, grade: "Generic TPU Red", strandMm: 1.75 },
      ],
    },
  )[0];
  assert.equal(twoUngraded.stock_status, "on_hand_substitution");
  assert.ok(twoUngraded.assignments.some((a) => a.status === "geometry_graded"), "two ungraded TPUs must collapse to geometry_graded");
});

test("live H3C tool metadata enforces distinct 2.85 mm feed count, preserves partial-unknown tools, and avoids dubious service-cycle claims", () => {
  // 1. 1x tpu285 + 1x standard with 2 distinct 2.85 mm grades -> cannot mount both 2.85 mm grades simultaneously;
  //    falls back to single-grade geometry_graded on the 1 available tpu285 feed!
  const oneSpecialFeed = selectJointRecipes(
    { functions: ["conform", "dampen"], joint_kind: "graded_hardness_elastomer" },
    {
      printer: {
        tools: [
          { dock: 1, flow: "standard", diameterMm: 0.4, slot: 0 },
          { dock: 2, flow: "tpu285", diameterMm: 0.4, slot: 7 },
        ],
      },
      stock: [
        { location: "loaded", index: 0, slot: 7, grade: "Bambu TPU 75A(2.85mm)", strandMm: 2.85 },
        { location: "spare", index: 0, grade: "Custom TPU 95A 2.85mm", strandMm: 2.85 },
      ],
    },
  )[0];
  assert.equal(oneSpecialFeed.stock_status, "on_hand_substitution");
  assert.ok(oneSpecialFeed.assignments.some((a) => a.status === "geometry_graded"));
  const chosen285 = new Set(oneSpecialFeed.assignments.filter((a) => a.chosen?.strandMm === 2.85).map((a) => a.chosen.grade));
  assert.equal(chosen285.size, 1, "cannot mount two distinct 2.85 mm spools on 1 tpu285 toolhead");

  // 2. Mixed reported .flow + unknown tool preserves unknown for 2.85 mm (no false incompatibility) and reads live diameterMm=0.2
  const mixedTools = selectJointRecipes(
    { functions: ["bend", "index"], joint_kind: "sandwiched_flex_hinge" },
    {
      printer: {
        tools: [
          { dock: 1, flow: "standard", diameterMm: 0.2, slot: 0 },
          { dock: 2 },
        ],
      },
      stock: [
        { location: "loaded", index: 0, slot: 0, grade: "Bambu PLA Matte", strandMm: 1.75 },
        { location: "loaded", index: 1, slot: 7, grade: "Bambu TPU 75A(2.85mm)", strandMm: 2.85 },
      ],
    },
  )[0];
  assert.equal(mixedTools.stock_status, "original_matched");
  assert.ok(mixedTools.warnings.some((w) => /unverified/i.test(w)));
  assert.ok(!mixedTools.warnings.some((w) => /0\.2 mm nozzle/i.test(w)), "live diameterMm=0.2 should satisfy 0.2 mm preference");

  // 3. Dishwasher & UV warnings state actual risks without NSF sanitize-cycle/pH assumptions or unstocked recommendations
  const dish = selectJointRecipes(
    { functions: ["bend", "permanent"], joint_kind: "strap_rigid_housing", service: "dishwasher" },
    { simultaneous_paths: 2 },
  )[0];
  assert.ok(dish.warnings.some((w) => /HDT|hydrolyze|differential thermal expansion/i.test(w)));
  assert.doesNotMatch(dish.warnings.join(" "), /NSF\/ANSI|IEC 60436|pH 10\.5/i);

  const uv = selectJointRecipes(
    { functions: ["bend", "permanent"], joint_kind: "strap_rigid_housing", service: "outdoor_uv" },
    { simultaneous_paths: 2 },
  )[0];
  assert.ok(uv.warnings.some((w) => /weathering|crazing|embrittle/i.test(w)));
  assert.doesNotMatch(uv.warnings.join(" "), /ASTM G154|ISO 4892/i);
});

test("resolve nominal hardness and strand from the selected stock only, including profile IDs", () => {
  const spool = (grade) => classifyRecipeStock({location:"loaded",index:0,grade});
  for (const [id,scale,value,mm] of [
    ["GFU06","A",75,2.85], ["GFU04","A",85,1.75], ["GFU03","A",90,1.75],
    ["GFU00","A",95,1.75], ["GFU02","D",68,1.75], ["Bambu Lab TPU for AMS Gray","D",68,1.75],
  ]) {
    assert.deepEqual(spool(id).shore,{scale,value},id);
    assert.equal(spool(id).strandMm,mm,id);
  }
  for (const name of ["GFU98","TPU-AMS","Generic TPU for AMS","Other TPU for AMS","TPU 2.85 mm","TPU 80A / 95A"]) {
    assert.equal(spool(name).shore,undefined,name);
    assert.equal(spool(name).kind,"ungraded_elastomer",name);
  }
  for(const [name,scale,value] of [
    ["TPU 88A for AMS","A",88],["EVA Shore D 38","D",38],["TPE A65","A",65],["TPU 95A Shore 95A","A",95],
  ]) assert.deepEqual(spool(name).shore,{scale,value},name);
});

test("adding a spool never hides a feasible one-path or two-path geometry fallback", () => {
  const stock = [
    { location: "loaded", index: 0, grade: "Bambu TPU 75A", strandMm: 2.85 },
    { location: "spare", index: 0, grade: "Generic TPU 95A", strandMm: 1.75 },
    { location: "loaded", index: 1, grade: "Generic PETG", strandMm: 1.75 },
  ];
  for (const [joint_kind, minimum] of [["graded_hardness_elastomer", 1], ["ligament_ball_vertebra", 2]]) {
    const pick = (items, count) => selectJointRecipes(
      { functions: ["conform"], joint_kind, constraints: ["one-build"] },
      { simultaneous_paths: count, stock: items },
    )[0];
    for (const order of [stock.filter(s => s.location === "loaded"), stock, [...stock].reverse()]) {
      const recipe = pick(order, minimum);
      assert.equal(recipe.stock_status, "on_hand_substitution", joint_kind);
      assert.ok(recipe.assignments.some(a => a.status === "geometry_graded"));
      const keys = recipe.assignments.map(a => [a.chosen.location, a.chosen.index].join(":"));
      assert.equal(new Set(keys).size, minimum);
      assert.equal(keys.at(-1), keys.at(-2));
      assert.ok(!recipe.warnings.some(w => /below .*needed/.test(w)));
    }
    const full = pick(stock, minimum + 1);
    assert.ok(full.assignments.every(a => a.chosen && a.status !== "geometry_graded"));
    if (minimum > 1) assert.equal(pick(stock, 1).stock_status, "unmet_constraint");
  }
});

test("a dual-size tool counts once when the other tool has no strand data", () => {
  const [recipe] = selectJointRecipes(
    { functions: ["bend"], joint_kind: "sandwiched_flex_hinge" },
    { printer: { tools: [{ supportedDiametersMm: [1.75, 2.85] }, { diameterMm: 0.4 }] },
      stock: [{ location: "loaded", index: 0, grade: "Bambu PLA Basic", strandMm: 1.75 },
              { location: "loaded", index: 1, grade: "Bambu TPU 75A", strandMm: 2.85 }] },
  );
  assert.equal(recipe.stock_status, "original_matched");
  assert.match(recipe.warnings.join(" "), /independent.*unverified/i);
});

test("a missing standard feed is reported as a feed constraint when the spool is on hand", () => {
  const [recipe] = selectJointRecipes(
    { functions: ["bend"], joint_kind: "beam_interlock_seam" },
    { printer: { tools: [{ strandMm: 1.75 }, { strandMm: 2.85 }] },
      stock: [{ location: "loaded", index: 0, grade: "Generic PLA", strandMm: 1.75 },
              { location: "spare", index: 0, grade: "Generic TPU 95A", strandMm: 1.75 }] },
  );
  assert.equal(recipe.stock_status, "unmet_constraint");
  assert.match(recipe.warnings.join(" "), /additional independent 1\.75 mm feed/);
  assert.doesNotMatch(JSON.stringify(recipe.assignments), /Not in on-hand inventory/);
});

test("recipe feasibility agrees with direct tool assignments for every subset of six spools", () => {
  const library = ["PLA", "PETG", "TPU 75A", "TPU 85A", "TPU 90A", "TPU 95A"].map((grade, index) =>
    ({ grade: "Generic " + grade, location: index < 3 ? "loaded" : "spare", index, strandMm: index % 2 ? 2.85 : 1.75 }));
  const types = [[1.75], [2.85], [1.75, 2.85], []];
  // Try all injective spool-to-tool mappings. An unknown tool is possible but unverified.
  const fits = (spools, tools) => !spools.length || tools.some((sizes, i) =>
    (!sizes.length || sizes.includes(spools[0].strandMm)) && fits(spools.slice(1), tools.filter((_, j) => i !== j)));
  const racks = [[]];
  for (const type of types) for (const rack of racks) if (rack.length < 3) racks.push([...rack, type]);
  for (const rack of racks) {
    const printer = { tools: rack.map(supportedDiametersMm => ({ supportedDiametersMm })) };
    for (let paths = 1; paths <= rack.length; paths++) for (let mask = 1; mask < 64; mask++) {
      const stock = library.filter(s => mask & (1 << s.index));
      const rigid = stock.filter(s => s.index < 2), soft = stock.filter(s => s.index >= 2);
      for (const {id} of jointRecipes) {
        // These reference joints need a rigid member and an elastomer. Only
        // the graded elastomer uses no rigid member. Two soft zones may share.
        const possible = soft.some(a => id === "graded_hardness_elastomer"
          ? fits([a], rack) : paths >= 2 && rigid.some(b => fits([a, b], rack)));
        const [plan] = selectJointRecipes({functions: ["conform"], joint_kind: id, constraints: ["one-build"]},
          {stock, printer, simultaneous_paths: paths});
        const match = ["original_matched", "on_hand_substitution"].includes(plan.stock_status);
        if (match !== possible) assert.fail(JSON.stringify({rack, paths, mask, id, possible, actual: plan.stock_status}));
        if (!match) continue;
        const selected = [...new Set(plan.assignments.map(a => library[a.chosen.index]))];
        assert.ok(selected.length <= paths && fits(selected, rack));
      }
    }
  }
});
