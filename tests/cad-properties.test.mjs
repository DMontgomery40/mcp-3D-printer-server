import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {cadMaterials as run} from "../dist/cad/materials.js";
import {planning,methods} from "../dist/cad/estimate.js";

const get=(grade,property,rest)=>run({estimate:{grade,property,...rest}});
const reference=JSON.parse(readFileSync(new URL("../src/cad/materials.json",import.meta.url)));
const other=JSON.parse(readFileSync(new URL("../src/cad/comparators.json",import.meta.url)));

test("Separate strength endpoints, directions and missing directions across printed third party grades",async()=>{
  const v=await get("Prusament ASA","tensile_yield_mpa");
  assert.deepEqual(v.range,[41,43]);
  assert.equal(v.basis,"grade");
  assert.notEqual((await get("Prusament ASA","tensile_strength_mpa")).basis,"grade");
  const grade="Ultimaker Nylon";
  assert.deepEqual((await get(grade,"tensile_yield_mpa")).range,[62,64.2]);
  assert.deepEqual((await get(grade,"tensile_break_mpa")).range,[38.2,42.6]);
  assert.deepEqual((await get(grade,"tensile_break_mpa",{axis:"z"})).range,[20.7,25.3]);
  assert.equal((await get(grade,"tensile_yield_mpa",{axis:"z"})).representative,undefined);
  const p="Ultrafuse Z PCTG";
  assert.equal((await get(p,"flexural_at_5pct_mpa")).representative,55.5);
  assert.equal((await get(p,"flexural_break_mpa",{axis:"z"})).representative,20.2);
  assert.equal((await get(p,"flexural_strength_mpa")).representative,undefined);
  const pha=await get("colorFabb allPHA","tensile_strength_mpa");
  assert.equal(pha.representative,undefined);
  assert.equal(pha.extra_data[0].properties.tensile_strength_mpa.as_tested.axis,"unreported");
});
test("Default estimators separate treatments, wet states, matrix and Shore grades",async()=>{
  const m="tensile_modulus_mpa";
  for (const grade of ["Generic TPU","TPU 75A","PA-CF"]) {
    const estimate=await get(grade,m);
    assert.equal(estimate.representative,undefined);
    assert.ok(estimate.comparison_only.length>=2);
    assert.ok(estimate.comparison_only.every(o=>o.grade!==grade));
  }
  const t=await get("Ultrafuse TPU 85A",m);
  assert.equal(t.representative,20);
  assert.equal(t.witnesses[0].treatment,"annealed");
  assert.ok(t.extra_data[0].stress_at_elongation_mpa.XY);
  assert.equal((await get("Ultrafuse TPU 95 A",m)).representative,48.4);
  assert.equal((await get("BASF Ultrafuse TPU 85A",m,{treatment:"as_printed"})).representative,undefined);
  assert.doesNotMatch((await get("Ultrafuse TPU 85A","flexural_modulus_mpa",{treatment:"as_printed"})).summary,/20 MPa/);
  assert.equal((await get("Braskem FL600EVA-BIO","tensile_break_mpa")).representative,9.6);
  const g="Raise3D Hyper Core PPA GF25";
  const k="notched_impact_kj_m2";
  assert.deepEqual((await get(g,k)).range,[11.69,13.41]);
  assert.deepEqual((await get(g,k,{treatment:"annealed"})).range,[6.79,8.39]);
  const hot=await get("Polymaker Fiberon PA6-GF25","hdt_0_45_mpa_c");
  assert.equal(hot.witnesses[0].treatment,undefined);
  assert.match(hot.witnesses[0].conditioning,/not stated/i);
  const wet=await get("Ultrafuse PP",m,{exposure:"wet"});
  assert.equal(wet.representative,undefined);
  assert.match(wet.comparison_only[0].method,/527/);
});
test("References keep units and provenance and empty inventories cannot recurse",()=>{
  for(const row of other) {
    for(const [k,entry] of Object.entries(row.properties??{})){
      assert.ok(k in methods,k);
      for(const [axis,data] of Object.entries(entry)){
        if(axis==="method")continue;
        assert.ok(["xy","edge","z","as_tested"].includes(axis),axis);
        const [low,high]=data.range;
        assert.ok(low>0 && low<=high && Number.isFinite(high),row.grade);
      }
    }
  }
  for (const g of ["Generic TPU","TPU 75A","Bambu TPU 85A","PA-CF"]) {
    assert.equal(planning(g,"z",[],undefined,"wet","tensile_modulus_mpa").representative,undefined);
  }
  for (const {grade} of [...other,...reference]) {
    for(const axis of ["xy","edge","z"]) {
      const v=planning(grade,axis,reference);
      if(!v.range)continue;
      assert.ok(v.witnesses.every(w=>(w.moisture!=="wet" || /^P(?:PA|A)/.test(w.polymer)) && /^https?:/.test(w.url)&& /^[a-f0-9]{64}$/.test(w.sha256)));
      assert.ok(v.range[0]<=v.representative && v.representative<=v.range[1]);
    }
  }
});


test("User-specified axes, treatments and exposure match their actual reference specimens",async()=>{
  const bend="flexural_modulus_mpa";
  for(const [name,v] of [["PA12",1260],["Stratasys FDM Nylon 6",2196],["Ultimaker PP",250],["Prusament ASA",1900]]){
    const r=await get(name,bend,{axis:"edge"});
    assert.equal(r.representative,v);
    assert.match(r.witnesses[0].axis,/xz|yz/i);
  }
  assert.equal((await get("Stratasys FDM Nylon 6",bend)).representative,undefined);
  const grade="BASF Forward AM Ultrafuse PA";
  assert.equal((await get(grade,bend,{axis:"z",exposure:"dry"})).representative,2149);
  assert.equal((await get(grade,bend,{axis:"z",exposure:"conditioned"})).representative,428);
  assert.equal((await get(grade,bend,{axis:"z",exposure:"wet"})).representative,undefined);
  // Indoors is neither dried nor soaked, so both ends show.
  assert.deepEqual((await get(grade,bend,{axis:"z"})).range,[428,2149]);
  const trans=await get(grade,"impact_kj_m2",{axis:"edge",exposure:"dry"});
  assert.equal(trans.representative,29.7);
  const temper={grade:"Stratasys FDM Nylon 12",direction:"xy",length_mm:100};
  const shift=await run({expansion:{from_c:15,to_c:35,part:temper}});
  assert.deepEqual(shift.part.ppm_k,[89.12,89.12]);
  assert.ok(Math.abs(shift.part.change_mm[0]-.17824)<1e-7);
});
test("Show transfer error and the optional test only where the deflection choice changes",async()=>{
  const grade="Generic PP";
  const r=await get(grade,"flexural_modulus_mpa");
  assert.deepEqual(r.range,[280,1512]);
  assert.equal(r.representative,850);
  assert.equal(r.peer_check.grades_held_out,3);
  assert.equal(r.peer_check.within_remaining_spread,1);
  assert.ok(r.peer_check.worst_factor>5);
  assert.equal((await get("Ultimaker PP","flexural_modulus_mpa")).peer_check,undefined);
  const beam=(force_n,travel_limit_mm)=>run({beam:{grade,force_n,travel_limit_mm,axis:"xy",span_mm:50,width_mm:12,thickness_mm:1.6}});
  const d=await beam(.04,1);
  assert.equal(d.comparison.relation,"depends_on_inputs");
  assert.equal(d.comparison.optional_test,"bend");
  assert.ok(Math.abs(d.comparison.required_ei_n_mm2-.04*50**3/3)<1e-9);
  assert.ok(d.comparison.width_at_limit_mm[0]<12 && d.comparison.width_at_limit_mm[1]>12);
  assert.equal((await beam(.04,2)).comparison.relation,"within_inputs");
  assert.equal((await beam(.04,.1)).comparison.relation,"exceeds_inputs");
  const nonlinear=await beam(.1,1);
  assert.equal(nonlinear.finite_rotation.status,"screen");
  assert.ok(nonlinear.finite_rotation.travel_mm[1]>2.5);
  assert.equal(nonlinear.comparison.relation,"depends_on_inputs");
  assert.equal((await beam(20,1)).status,"unknown");
  await assert.rejects(beam(.04,0));
});
