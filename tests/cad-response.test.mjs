import { test } from "node:test";
import assert from "node:assert/strict";
import {cadMaterials as run} from "../dist/cad/materials.js";
const trace = { source:"synthetic reference", conditions:"isothermal, uniform beam" };
const single = {grade:"Control",e_mpa:2000,shear_mpa:800,thickness_mm:2};
const bar = {...trace,span_mm:60,width_mm:10,load:"cantilever",force_n:0.1,layers:[single]};
const check = (x,ref,eps=1e-9) => assert.ok(Math.abs(x-ref)<=eps*Math.max(1,Math.abs(ref)),x+" != "+ref);
test("energy integration agrees with shear factor 5/6, three-point, axial and free thermal strain",async()=>{
  for(const load of ["cantilever","three_point","tension"]) {
    const b=await run({section:{...bar,load}});
    assert.equal(b.status,"screen");
    const L=60,F=.1,A=20,D=2000*A*4/12;
    check(b.rigidity_n_mm2,D);check(b.neutral_axis_from_first_face_mm,1);
    if(load==="tension"){check(b.elongation_at_neutral_axis_mm,F*L/(A*2000));continue;}
    const end=load==="cantilever";
    check(b.bending_mm,F*L**3/(D*(end?3:48)));
    check(b.shear_mm,1.2*F*L/((end?1:4)*800*A));
    check(b.nominal_max_shear_mpa,1.5*F/(A*(end?1:2)));
    check(b.layers[0].max_abs_strain,F*L/D/(end?1:4));
  }
  const s=await run({section:{...bar,delta_c:50,force_n:0,layers:[{...single,expansion_ppm_k:40}]}});
  check(s.free_strain,.002);check(s.thermal_bow_mm,0);
  check(s.layers[0].max_abs_strain,0);
});
test("sandwich core matters cubically and soft-core shear can dominate without delamination",async()=>{
  const skin={...single,e_mpa:1600,thickness_mm:.5};
  const core={...single,e_mpa:2,thickness_mm:1,shear_mpa:.25};
  const b=await run({section:{...bar,layers:[skin,core,skin]}});
  check(b.rigidity_n_mm2,(1600*7/8+2/8)*10*8/12);
  check(b.interfaces[0].shear_mpa,b.interfaces[1].shear_mpa);
  assert.ok(b.shear_mm>b.bending_mm);
  const {shear_mpa,...missing}=core;
  const q=await run({section:{...bar,layers:[skin,missing,skin]}});
  assert.equal(q.status,"bending_only");assert.equal(q.total_mm,undefined);
  const large=await run({section:{...bar,force_n:50}});
  assert.equal(large.status,"outside_model");assert.equal(large.total_mm,undefined);
});
test("layer reversal mirrors stiffness-weighted neutral axis and inverts bimetal bow",async()=>{
  const stack=[{...single,thickness_mm:1,expansion_ppm_k:30},{...single,e_mpa:5000,expansion_ppm_k:100}];
  const calc=layers=>run({section:{...bar,force_n:0,delta_c:-15,layers}});
  const a=await calc(stack), b=await calc([...stack].reverse());
  check(a.neutral_axis_from_first_face_mm,(2000*.5+10000*2)/12000);
  check(a.rigidity_n_mm2,b.rigidity_n_mm2);
  check(a.neutral_axis_from_first_face_mm+b.neutral_axis_from_first_face_mm,3);
  check(a.thermal_bow_mm,-b.thermal_bow_mm);
  const eq=await calc([{...single,expansion_ppm_k:30},{...single,expansion_ppm_k:70}]);
  check(eq.free_curvature_per_mm,1.5*(70-30)*1e-6*(-15)/4);
});
test("orthotropic rotation limits, reciprocal stability and shear check",async()=>{
  const E=2000,v=.32;
  const calc=(angle_deg,across_mpa,nu12=v)=>run({section:{...bar,layers:[{
    grade:"ply",thickness_mm:2,axes:{along_mpa:E,across_mpa,shear_in_plane_mpa:E/(2*(1+v)),angle_deg,nu12}}]}});
  for(const a of [0,17,37,45,90,157,211])check((await calc(a,E)).layers[0].e_mpa,E);
  check((await calc(0,900)).layers[0].e_mpa,E);
  check((await calc(90,900)).layers[0].e_mpa,900);
  await assert.rejects(calc(45,20000,.5),/Unstable/);
});
test("elastica converges to the linear solution, force/travel inverse and independent ODE reference",async()=>{
  const q={...trace,grade:"Control",modulus_mpa:[2000,2000],span_mm:100,width_mm:6,thickness_mm:1};
  // D=1000, FL²/D=1. Independent integration of the nonlinear two-point BVP.
  const b=await run({elastica:{...q,force_n:.1}});
  check(b.bounds[0].travel_mm/100,.3017207738,2e-8);
  check(b.bounds[0].projected_length_mm/100,.9435667637,2e-8);
  check(b.bounds[0].root_moment_n_mm,.1*b.bounds[0].projected_length_mm);
  const inv=await run({elastica:{...q,travel_mm:b.travel_mm[0]}});
  check(inv.force_n[0],.1);
  const z=await run({elastica:{...q,force_n:.000001}});
  check(z.travel_mm[0],.000001*100**3/(3*1000),1e-10);
  await assert.rejects(run({elastica:{...q,force_n:1,travel_mm:1}}));
  assert.equal((await run({elastica:{...q,travel_mm:100}})).status,"unknown");
});
test("relaxation, constant force creep and unloading superposition keep units and the measured horizon",async()=>{
  const q={...trace,grade:"Control",kind:"creep",reference_input:2,times_s:[0,1,10,100],response:[1,2,3,4],
    changes:[{at_s:0,input:2}],evaluate_s:[0,1,Math.sqrt(10),100]};
  const a=await run({history:q});
  check(a.samples[2].response,2.5);
  assert.equal(a.response_unit,"mm");
  const unload={...q,changes:[...q.changes,{at_s:1,input:0}]};
  assert.equal((await run({history:unload})).status,"unknown");
  check((await run({history:{...unload,linear_superposition:true}})).samples[1].response,1);
  assert.equal((await run({history:{...q,evaluate_s:[101]}})).status,"unknown");
  const r=await run({history:{...q,kind:"relaxation",response:[4,3,2,1]}});
  check(r.samples[3].response,1);assert.equal(r.response_unit,"N");
  await assert.rejects(run({history:{...q,times_s:[0,1,1,2]}}));
});

test("even when total travel is small a thin soft layer can be far outside linear shear",async()=>{
  const face={...single,thickness_mm:.995},middle={...single,thickness_mm:.010,shear_mpa:.01};
  // Uniform E and width => tau at mid-depth = 3V/(2A) = .0075 MPa.
  // Just one percent of a millimetre sees the extreme softness.
  const b=await run({section:{...bar,layers:[face,middle,face]}});
  assert.ok(b.bending_mm+b.shear_mm<bar.span_mm*.05);
  assert.equal(b.status,"outside_model");
  assert.equal(b.total_mm,undefined);
  check(b.layers[1].max_shear_strain,.75);
  assert.match(b.flags.join(" "),/shear strain/i);
  const inRange=await run({section:{...bar,layers:[face,{...middle,shear_mpa:1},face]}});
  check(inRange.layers[1].max_shear_strain,.0075);
  assert.equal(inRange.status,"screen");
});

test("sandwich beam shorthand keeps the local shear check for force and inverse travel",async()=>{
  const {beam}=await import("../dist/cad/mechanics.js");
  const plan=grade=>{
    const e=grade==="skin"?12000:200;
    return {flexural_mpa:[e,e],representative:e};
  };
  const calc=load=>beam({grade:"skin",axis:"xy",width_mm:10,span_mm:28,thickness_mm:4,
    core:{axis:"xy",thickness_mm:.2,grade:"soft"},...load},()=>undefined,plan);
  // At the centre the weak shear scenario has G=36 MPa. The cantilever sees
  // V=100 N, three-point bending sees V=50 N. The average kGA hides this.
  for(const load of [{force_n:100},{travel_limit_mm:1.1},{force_n:100,fixture:"three_point"},
                      {travel_limit_mm:.2,fixture:"three_point"}]){
    const r=calc(load);
    assert.equal(r.status,"unknown");
    assert.match(r.next,/local.*shear/i);
    assert.equal(r.travel_mm,undefined);
  }
  const low=calc({force_n:20});
  assert.equal(low.status,"estimate");
  assert.ok(low.max_layer_shear_strain>.02&&low.max_layer_shear_strain<.021);
  check(calc({fixture:"three_point",force_n:20}).max_layer_shear_strain,low.max_layer_shear_strain/2);
});

test("the same downward load stretches opposite faces on a cantilever and a simply supported strip",async()=>{
  const layers=[{...single,thickness_mm:1,expansion_ppm_k:0},{...single,thickness_mm:1,expansion_ppm_k:100}];
  const calc=parts=>run({section:{...bar,load:"three_point",layers,force_n:.3,...parts}});
  const held=await calc({load:"cantilever"}), supported=await calc({});
  const last=s=>s.layers.at(-1).stress_mpa_at_max_moment[1];
  // M = PL and -PL/4. At y=1 mm, sigma = M*y / (10*2^3 / 12).
  check(last(held),2.7);
  check(last(supported),-.675);
  assert.equal(supported.force_direction,"toward_first_face");
  const reverse=await calc({force_direction:"toward_last_face"});
  check(last(reverse),.675);
  const hot=await calc({delta_c:10}), flipped=await calc({layers:[...layers].reverse(),delta_c:10});
  // Extra expansion on top curves a free cantilever down and arches a supported strip up.
  check(hot.thermal_bow_mm,-.3375);
  check(hot.thermal_bow_mm,-flipped.thermal_bow_mm);
  check(hot.total_mm,supported.total_mm-.3375);
  check(hot.total_mm,(await calc({layers:[...layers].reverse(),delta_c:10,force_direction:"toward_last_face"})).total_mm);
  await assert.rejects(calc({load:"tension",force_direction:"toward_last_face"}),/transverse/i);
});

test("an independent shear measurement must hold for mixed extrema at prescribed travel",async()=>{
  for(const [fixture,travel_limit_mm,K] of [["three_point",2.4,40],["cantilever",5,20]]){
    const calc=(modulus_mpa,rigidity_n)=>run({beam:{grade:"control",axis:"xy",fixture,travel_limit_mm,width_mm:10,thickness_mm:2,
      span_mm:60,printed:{infill_percent:100,dense_control:{...trace,modulus_mpa},shear:{...trace,rigidity_n}}}});
    assert.equal((await calc([1000,1000],[K,K])).status,"estimate");
    assert.equal((await calc([7000,7000],[5000,5000])).status,"estimate");
    assert.equal((await calc([7000,7000],[K,K])).status,"unknown");
    const both=await calc([1000,7000],[K,5000]);
    assert.equal(both.status,"unknown");
    assert.match(both.next,/shear/i);
    assert.equal(both.force_at_travel_n,undefined);
  }
});

test("a displacement-controlled measured beam cannot combine stiff-end force with soft-end curvature",async()=>{
  const req={grade:"control",axis:"xy",width_mm:10,thickness_mm:2,span_mm:60,travel_limit_mm:.6};
  for(const fixture of ["cantilever","three_point"]){
    const calc=ei_n_mm2=>run({beam:{...req,fixture,measured_section:{...trace,width_mm:10,thickness_mm:2,axis:"xy",
      ei_n_mm2,kga_n:[800,1000]}}});
    const wide=await calc([1000,100000]);
    assert.equal(wide.status,"estimate");
    const low=await calc([1000,1000]), high=await calc([100000,100000]);
    check(wide.force_at_travel_n[0],low.force_at_travel_n[0]);
    check(wide.force_at_travel_n[1],high.force_at_travel_n[1]);
    const lever=fixture==="three_point"?15:60;
    check(wide.max_bending_strain,low.force_at_travel_n[1]*lever/1000);
  }
});

test("a lost unilateral contact is visible even if the only requested sample follows reloading",async()=>{
  const q={...trace,grade:"pair",kind:"relaxation",reference_input:1,times_s:[0,1,10],response:[10,8,6],
    changes:[{at_s:0,input:1},{at_s:1,input:0},{at_s:2,input:1}],evaluate_s:[3],linear_superposition:true};
  const r=await run({history:q});
  assert.ok(r.samples[0].response>0,"a bilateral fixture can pull, unload and reload");
  assert.equal(r.first_tensile_check_s,1);
  assert.equal(r.samples[0].requires_bilateral_history,true);
  const early=await run({history:{...q,evaluate_s:[0,.5]}});
  assert.equal(early.first_tensile_check_s,undefined);
  assert.equal(early.samples[1].requires_bilateral_history,undefined);
});

test("jaws can lose contact between positive readings even before the next input change", async () => {
  // A 1 mm step, then a 0.5 mm withdrawal. Every input change and the only requested
  // final time have positive force. At 2 s, superposition gives 20 - 95/2 = -27.5 N.
  const q={...trace,grade:"pair",kind:"relaxation",reference_input:1,times_s:[0,1,2,3,10],
    response:[100,95,20,20,20],changes:[{at_s:0,input:1},{at_s:1,input:.5},{at_s:3,input:1}],
    evaluate_s:[10,1],linear_superposition:true};
  const r=await run({history:q});
  assert.ok(r.samples.every(p=>p.response>0));
  assert.ok(r.first_tensile_check_s>1 && r.first_tensile_check_s<3);
  assert.equal(r.samples[0].requires_bilateral_history,true);
  assert.equal(r.samples[1].requires_bilateral_history,undefined);
  const witness=await run({history:{...q,evaluate_s:[r.first_tensile_check_s]}});
  assert.ok(witness.samples[0].response<0);
  const small=await run({history:{...q,changes:[q.changes[0],{at_s:1,input:.95}]}});
  assert.equal(small.first_tensile_check_s,undefined);
  assert.equal(small.unresolved_contact_from_s,undefined);
  // A narrower dip just before reload. Shifted response knots are 0.001 s apart.
  const narrow=await run({history:{...q,times_s:[0,1,1.001,1.002,10],changes:[
    q.changes[0],{at_s:.001,input:.5},{at_s:1.0011,input:1}],evaluate_s:[10]}});
  assert.ok(narrow.first_tensile_check_s>1 && narrow.first_tensile_check_s<1.0011);
  assert.equal(narrow.samples[0].requires_bilateral_history,true);
  // A still narrower dip can exhaust the subdivision limit. It must
  // never turn into evidence of uninterrupted compression.
  const dt=1e-11;
  const limited=await run({history:{...q,times_s:[0,1,1+dt,1+2*dt,10],changes:[
    q.changes[0],{at_s:dt,input:.5},{at_s:1+1.1*dt,input:1}],evaluate_s:[10,0]}});
  assert.ok(limited.unresolved_contact_from_s>0 && limited.unresolved_contact_from_s<1+1.1*dt);
  assert.equal(limited.samples[0].unilateral_history_unresolved,true);
  assert.equal(limited.samples[1].unilateral_history_unresolved,undefined);
  // No long-term extrapolation is needed to interpolate this unusual time scale.
  const wide=await run({history:{...q,times_s:[0,1e-310,1e6],response:[100,95,20],
    changes:[q.changes[0]],evaluate_s:[1]}});
  check(wide.samples[0].response,95-75*310/316);
});
