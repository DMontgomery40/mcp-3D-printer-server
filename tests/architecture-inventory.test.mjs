import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {cadMaterials} from "../dist/cad/materials.js";

const loaded=[{slot:13,name:"Bambu PLA Basic",material:"PLA",filamentId:"GFA00",linked:true}];
const sparesOnHand=[
  {material:"PLA",name:"Bambu PLA Basic",alsoLoaded:13},
  {material:"TPU",name:"Bambu TPU 90A",filamentId:"GFU03"},
  {material:"TPU",name:"Bambu TPU 75A",filamentId:"GFU06",strandMm:2.85}
];
const choose=architecture=>cadMaterials({architecture});
const query={functions:["fold","index"],simultaneous_paths:2,loaded,sparesOnHand};

test("a linked spool never shifts the stock index of a later spare",async()=>{
  const r=await choose(query);
  assert.deepEqual(r.available.flexible.map(s=>s.index),[1,2]);
  assert.equal(r.available.other.length,1);
  for(const recipe of r.recipes)for(const a of recipe.assignments){
    const s=a.chosen;
    if(s?.location==="spare"){
      assert.ok(s.index>0);
      assert.equal(sparesOnHand[s.index].name,s.grade);
    }
  }
  assert.match(JSON.stringify(r.choices),/co-printed compliant/);
  assert.ok(r.recipes.length<=2);
  assert.ok(!r.recipes[0].slicer_knobs);
});

test("ordinary seams stay compact, relevant process details and exposure checks are retrievable",async()=>{
  const r=await choose({functions:["open","locate"]});
  assert.ok(r.choices.some(s=>s.route.includes("magnet")));
  assert.ok(!r.recipes&&!r.available);
  assert.doesNotMatch(JSON.stringify(r),/dishwash|wet service|beam_interlock|TPU 75|AMS-3H/);
  const body={...query,joint_kind:"beam_interlock_seam",constraints:["no-inserts"]};
  const actual=await choose({...body,service:"dishwasher"});
  assert.equal(actual.recipes.length,1);
  assert.ok(actual.recipes[0].sources.some(s=>s.kind==="official_bambu_3mf_verified"));
  assert.match(actual.recipes[0].slicer_knobs.join(" "),/interlocking_beam/);
  assert.ok(!actual.choices.some(c=>c.route.includes("magnet")));
  assert.match(JSON.stringify(actual),/wash.*temperature/i);
  assert.doesNotMatch(JSON.stringify(await choose({...body,service:"indoor"})),/dishwasher|outdoor UV/i);
  assert.match(JSON.stringify(await choose({...body,service:"outdoor_uv"})),/UV/);
});

test("the app uses actual tools and library even if supplied arguments assert another setup",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"materials-paths-")),file=join(dir,"pass-stock.json");
  const before=Object.fromEntries(["COUNTERPART_PASS_STOCK","COUNTERPART_DESIGN_PASS"].map(k=>[k,process.env[k]]));
  t.after(()=>{
    for(const [k,v] of Object.entries(before)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    rmSync(dir,{recursive:true,force:true});
  });
  process.env.COUNTERPART_PASS_STOCK=file;process.env.COUNTERPART_DESIGN_PASS="1";
  const attempt=async printer=>{
    writeFileSync(file,JSON.stringify({version:1,printer:{inventory:"reported",loaded,...printer},sparesOnHand,
      availableTools:[{label:"additional tip",availability:"spare",diameterMm:0.6}]}));
    return choose({...query,loaded:[{name:"phony filament",material:"PCTG"}],sparesOnHand:[],simultaneous_paths:9});
  };
  const feeds=Array.from({length:5},(_,id)=>({id,diameterMm:0.4}));
  for(const report of [{profileTools:{singleExtruderMultiMaterial:true},tools:feeds},{nozzleReport:{mmu:true},tools:feeds},{tools:[feeds[0]]}]){
    const single=await attempt(report);
    assert.equal(single.available.paths,1);
    assert.doesNotMatch(JSON.stringify(single),/co-printed compliant|phony filament|H3C|Maker Watch|interlocking_beam_width/);
  }
  const unknown=await attempt({inventory:"unknown",tools:feeds,nozzleReport:{toolIndex:0,diameterMm:0.4}});
  assert.equal(unknown.available.paths,undefined);
  const dock=await attempt({tools:[{slot:13,id:16,diameterMm:0.4,dock:1,flow:"standard"},
      {slot:19,id:17,diameterMm:0.6,dock:2,flow:"tpu285"}],slicing:{mixedNozzleDiameters:false}});
  assert.equal(dock.available.paths,2);
  assert.equal(dock.available.other[0].strandMm,1.75);
  assert.ok(dock.available.flexible.some(s=>s.strandMm===2.85));
  assert.match(dock.gaps.join(" "),/mixed diameters/i);
  assert.doesNotMatch(JSON.stringify(dock),/phony filament/);
});

test("an unidentified polymer and removable support cannot stand in for a rigid structure",async()=>{
  const r=await choose({functions:["conform"],simultaneous_paths:3,
    loaded:[{material:"PVA"},{material:"unknown",name:"unidentified sample"},{name:"Generic TPU",material:"TPU"}]});
  assert.equal(r.available.other.length,0);
  assert.equal(r.available.flexible.length,1);
  assert.match(r.gaps.join(" "),/hardness is unknown/i);
  assert.ok(!r.recipes?.some(q=>q.assignments.some(a=>a.required_class==="rigid" && a.chosen)));
});

test("a shared nozzle can grade one spool but cannot supply two independent materials", async t => {
  const dir = mkdtempSync(join(tmpdir(), "joint-paths-")), file = join(dir, "pass-stock.json");
  const before = { COUNTERPART_DESIGN_PASS: process.env.COUNTERPART_DESIGN_PASS, COUNTERPART_PASS_STOCK: process.env.COUNTERPART_PASS_STOCK };
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, {recursive:true, force:true});
  });
  process.env.COUNTERPART_PASS_STOCK = file;
  process.env.COUNTERPART_DESIGN_PASS = "1";
  writeFileSync(file, JSON.stringify({version:1, printer:{
    inventory:"reported", loaded, tools:[{strandMm:1.75}, {strandMm:1.75}, {strandMm:1.75}],
    profileTools:{singleExtruderMultiMaterial:true},
  }, sparesOnHand:[{material:"TPU", name:"Generic TPU 85A", strandMm:1.75},
                   {material:"TPU", name:"Generic TPU 95A", strandMm:1.75}]}));
  const ask = joint_kind => choose({joint_kind, functions:["conform"], constraints:["one-build"], simultaneous_paths:9});
  const single = await ask("graded_hardness_elastomer");
  assert.equal(single.available.paths, 1);
  assert.equal(single.recipes[0].stock_status, "on_hand_substitution");
  const [soft, firm] = single.recipes[0].assignments;
  assert.deepEqual(soft.chosen, firm.chosen);
  assert.equal(soft.chosen.location, "spare");
  assert.ok([soft, firm].some(a => a.status === "geometry_graded"));
  const combined = await ask("beam_interlock_seam");
  assert.equal(combined.recipes[0].stock_status, "unmet_constraint");
});

test("having inserts in stock never overrides restrictions on a child's part or a sensitive enclosure", async () => {
  for (const constraint of ["child-accessible", "field-sensitive", "no-inserts", "no-magnets"]) {
    const assumptions = {hardware: "on-hand", constraints: [constraint]};
    const cover = await choose({...assumptions, functions: ["open", "locate"]});
    assert.ok(cover.choices.some(c => /removable seam/.test(c.route)), constraint);
    assert.ok(!cover.choices.some(c => /magnet/.test(c.route)), constraint);
    const sealed = await choose({...assumptions, functions: ["transmit"], constraints: [constraint, "barrier"]});
    assert.ok(!sealed.choices.some(c => /magnet/.test(c.route)), constraint);
    assert.match(sealed.gaps.join(" "), /diaphragm.*rotat/i, constraint);
  }
});

test("joint advice uses the requested removal, surface, life and shear constraints", async () => {
  const result = await choose({functions: ["open", "swap"], constraints: ["no-tools", "flush", "high-cycle", "shear"]});
  assert.match(result.actions.join(" "), /without tools/);
  assert.match(result.actions.join(" "), /flush.*clearance/i);
  assert.match(result.actions.join(" "), /cycle count.*amplitude/i);
  assert.match(result.actions.join(" "), /shear.*bearing/i);
  assert.doesNotMatch(JSON.stringify(result.choices), /peel tab/i);
  const continuous = await choose({functions:["open"], constraints:["barrier","no-inserts"]});
  assert.match(continuous.gaps.join(" "), /separate.*boundary/i);
});
