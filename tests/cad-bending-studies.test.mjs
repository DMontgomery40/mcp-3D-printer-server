import assert from "node:assert/strict";
import test from "node:test";
import {bendingStudies} from "./support/bending-studies.mjs";
import {cadMaterials} from "../dist/cad/materials.js";

test("compare gross stiffness across independent builds and keep the misses visible",async()=>{
  const {groups,rows,short}=await bendingStudies();
  assert.equal(new Set(rows.map(r=>r.study)).size,4);
  assert.equal(rows.length,58);
  assert.equal(rows.filter(r=>r.fraction!==null).length,12);
  assert.equal(short.length,36);
  for(const run of short){
    assert.ok(run.span_over_depth<16);
    if(run.span_over_depth<4){
      assert.equal(run.status,"unknown",run.id);
      assert.match(run.next,/local|indentation/i,run.id);
    }else{
      assert.equal(run.status,"estimate",run.id);
      assert.ok(run.shear_mm[0]>0 && run.shear_mm[1]>run.shear_mm[0],run.id);
      assert.match(run.limits,/indentation/i,run.id);
    }
  }
  // Frozen implementation baseline, not accuracy guarantees. If the
  // mechanics change, review the full signed-error report before updating.
  const close=(a,b)=>assert.ok(Math.abs(a-b)<.01, a+" vs "+b);
  close(groups.original_slender.nominal.median_ape,6.36);
  close(groups.original_slender.nominal.max_ape,82.56);
  assert.equal(groups.original_slender.inside,13);
  close(groups.R2_S5.nominal.max_ape,50.93);
  close(groups.R2_S5.by_core.max_ape,15.89);
  close(groups.R2_S5.by_core.median_ape,9.12);
  assert.ok(groups.R2_S5.by_core.median_ape>groups.R2_S5.nominal.median_ape);
  assert.equal(rows.filter(r=>r.study!=="Fig7" && r.span_over_depth>=16 && r.old_threshold_exceeded).length,5);
  assert.equal(groups.short.nominal.n,4);
  // Fourth study withheld until after choosing the shell/core model.
  // Keep these group means separate. Dense controls repeat at the two
  // sparse fractions, so these are not 36 independent validation runs.
  const extension=rows.filter(r=>r.study==="Fig7");
  assert.deepEqual([...new Set(extension.map(r=>r.grade))].sort(),["ABS","PETG","PLA"]);
  assert.equal(new Set(extension.map(r=>r.pattern)).size,6);
  assert.equal(new Set(extension.map(r=>r.id)).size,36);
  assert.equal(extension.filter(r=>r.old_threshold_exceeded).length,9);
  assert.equal(groups.Fig7.inside_total,24);
  close(groups.Fig7.solid.median_ape,14.15);
  close(groups.Fig7.nominal.median_ape,3.85);
  close(groups.Fig7.nominal.max_ape,16.06);
  assert.equal(groups.pooled.inside_total,43);
  assert.equal(groups.pooled.below_shell,18);
  assert.equal(groups.pooled.above_linear,11);
  close(groups.pooled.nominal.median_ape,5.66);
  close(groups.pooled.nominal.max_ape,82.56);
  for(const row of rows){
    assert.notEqual(row.relation,"within_inputs",row.id);
    assert.equal(row.test,"section",row.id);
    assert.ok(row.envelope_mpa[0]<=row.predicted.shell+1e-6,row.id);
    const {solid,shell,nominal,linear}=row.predicted;
    assert.ok(shell<=nominal && nominal<=linear && linear<=solid,row.id);
    assert.equal(Number.isFinite(row.predicted.by_core),row.fraction!==null);
  }
});

test("changing measured core volume preserves the setpoint and the origin of the observation",async()=>{
  const load={grade:"ABS",axis:"xy",force_n:.05,width_mm:14,thickness_mm:3,span_mm:60};
  const measured_core={fraction:.16,conditions:"matched shell, 1.2 g/cm³, dry",source:"balance test 2"};
  const run=extras=>cadMaterials({beam:{...load,printed:{infill_percent:40,wall_mm:.4,top_mm:.2,bottom_mm:.2,...extras}}});
  const a=await run({});
  const b=await run({measured_core});
  const c=await run({infill_percent:16});
  assert.equal(b.printed.infill_percent,40);
  assert.deepEqual(b.printed.measured_core, measured_core);
  assert.equal(b.printed.nominal_relative_ei,a.printed.relative_ei);
  assert.ok(b.bending_only_mm>a.bending_only_mm);
  assert.equal(b.bending_only_mm,c.bending_only_mm);
  for(const extras of [{top_mm:3},{infill_percent:100},{infill_percent:0}]){
    await assert.rejects(run({...extras,measured_core}),/sparse region/);
  }
  for(const fraction of [-.1,0,1,2])await assert.rejects(run({measured_core:{...measured_core,fraction}}));
  await assert.rejects(run({measured_core:{fraction:.25}}));
  const unbraced=await run({wall_mm:0});
  assert.equal(unbraced.core_sensitivity_mm[1],null);
  assert.match(unbraced.open_end,/disconnected/);
});

