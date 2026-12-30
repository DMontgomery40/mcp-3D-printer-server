import {test} from "node:test";
import {mkdtemp, mkdir,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
import {flattenOrcaProcess} from "../dist/slicer/filament-profiles.js";
import {mergeProcessKeys} from "../dist/slicer/print-quality.js";
test("Orca processes honor inherited floors and cap fast shells before slicing",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cp-flatten-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const ctx={roots:{system:[join(dir,"profiles")],user:[]},slicerPath:"unused"};
  const folder=join(ctx.roots.system[0],"Sample","process");
  await mkdir(folder,{recursive:true});
  await writeFile(join(folder,"base.json"),JSON.stringify({name:"Heavy",type:"process",wall_loops:"6",sparse_infill_density:"50%",
    outer_wall_speed:"185",internal_solid_infill_speed:"20"}));
  await writeFile(join(dir,"fast.json"),JSON.stringify({name:"Fast",type:"process",inherits:"Heavy",inner_wall_speed:"141"}));
  const file=join(dir,"child.json");
  const leaf={name:"Child",type:"process",inherits:"Fast",top_surface_speed:"40"};
  const input=await flattenOrcaProcess(file,leaf,ctx);
  const out=mergeProcessKeys(input,{process_intent:JSON.stringify({goals:["shell-strength","even-sheen"]}),
    wall_loops_floor:"4",sparse_infill_density_floor:"25%"},"orcaslicer");
  assert.equal(out.wall_loops,"6");
  assert.equal(out.sparse_infill_density,"50%");
  assert.equal(out.outer_wall_speed,"45");
  assert.equal(out.inner_wall_speed,"80");
  assert.equal(out.top_surface_speed,"40");
  assert.equal(out.internal_solid_infill_speed,"20");
  assert.equal(out.inherits,"");
  assert.equal(leaf.inherits,"Fast");
  await assert.rejects(flattenOrcaProcess(file,{...leaf,inherits:"Missing"},ctx),/Missing inherited/);
  await writeFile(join(dir,"bad.json"),JSON.stringify({name:"Circular",type:"process",inherits:"Circular"}));
  await assert.rejects(flattenOrcaProcess(file,{...leaf,inherits:"Circular"},ctx),/inheritance/);
});

