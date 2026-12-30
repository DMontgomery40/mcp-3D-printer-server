import test from "node:test";
import assert from "node:assert/strict";
import {cadMaterials as run} from "../dist/cad/materials.js";
import {applyPlan,processAdvice} from "../dist/slicer/process-plan.js";
import {depositedDirections} from "../dist/slicer/verify-process.js";

const beam={grade:"Bambu ASA",span_mm:50,width_mm:12,thickness_mm:1.6,axis:"xy",force_n:.1};
const calc=(args)=>run({beam:{...beam,...args}});
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,JSON.stringify([a,b]));

test("the requested mechanical quantity, direction, identity, conditioning and evidence tier survive the call",async()=>{
  const grade="Polymaker Fiberon PA6-CF20", family="PA6-CF";
  const home=await calc({grade,family});
  // The TDS gives 7037.6 MPa dried and 2286.2 MPa soaked. A room is between.
  near(home.evidence[0].low,2101);
  near(home.evidence[0].high,7243);
  assert.equal(home.evidence[0].evidence.witnesses.length,2);
  assert.match(home.evidence[0].evidence.summary,/humidity/);
  const wet=await calc({grade,family,exposure:"wet"});
  const dry=await calc({grade,family,exposure:"dry"});
  near(dry.evidence[0].modulus_mpa,7037.6);
  assert.ok(dry.bending_only_mm*3 < wet.bending_only_mm+0.0001);
  assert.ok(wet.outer_strain_range[1]>wet.outer_strain);
  assert.ok(wet.outer_strain_range[0]<wet.outer_strain);
  near(wet.nominal_skin_stress_range_mpa[1],home.nominal_skin_stress_mpa);
  assert.equal((await calc({grade:"Bambu PAHT-CF",exposure:"wet"})).status,"unknown");
  assert.equal((await calc({grade:"PAHT-CF"})).evidence[0].low,4020);
  const pp=await calc({grade:"Generic PP"});
  assert.ok(pp.sensitivity_mm[0]<pp.sensitivity_mm[1]);
  assert.equal(pp.finite_rotation.status,"screen");
  const pps=await calc({grade:"Generic PPS"});
  assert.equal(pps.sensitivity_mm,undefined);
  assert.match(pps.sensitivity,/Point prediction.*One analogue/);
  assert.equal((await calc({grade:"Bambu PLA Sparkle",axis:"z"})).status,"estimate");
  assert.equal((await calc({family:"PLA"})).status,"unknown");
  assert.equal((await calc({sheet_sha256:"f".repeat(64)})).status,"unknown");
  for(const label of ["Support For ABS","Support for PLA","Support For PA/PET","Support for PLA/PETG","ASA Aero"]) {
    assert.equal((await calc({grade:label})).status,"unknown");
    assert.equal((await calc({grade:"custom",family:label})).status,"unknown");
  }
  const props=(property,axis="xy")=>run({estimate:{grade:"Bambu ASA",property,axis}});
  near((await props("impact_kj_m2","z")).representative,4.9);
  near((await props("flexural_strength_mpa")).representative,65);
  near((await props("tensile_modulus_mpa")).representative,2450);
  assert.equal((await props("hdt_0_45_mpa_c")).unit,"°C");
  const r=await run({inventory:{loaded:[{material:"PLA",nameSource:"rfid",filamentId:"GFA00"},
    {material:"PLA",nameSource:"manual",filamentId:"GFA00"},{material:"ABS",name:"Support for ABS",filamentId:"GFS06"}],
    sparesOnHand:[{material:"PA6-CF",name:"Fiberon PA6-CF20",vendor:"Polymaker"}]}});
  assert.equal(r.candidates[0].identity_source,"rfid");
  assert.equal(r.candidates[1].status,"unverified");
  assert.equal(r.candidates[2].estimate.flexural_mpa,undefined);
  assert.equal(r.candidates[3].grade,grade);
});
test("tension at the mid-height pin differs from a force through the stiffness centroid",async()=>{
  const section={load:"tension",source:"test",conditions:"bonded",span_mm:10,width_mm:10,force_n:100,
    layers:[100,3000].map(e_mpa=>({e_mpa,grade:"test",thickness_mm:1,working_strain:.01}))};
  const axial=await run({section}),ecc=await run({section:{...section,load_line_mm:1}});
  near(axial.layers[0].max_abs_strain,100/31000);
  assert.ok(ecc.layers[0].max_abs_strain>.022 && ecc.layers[0].max_abs_strain<.023);
  assert.equal(ecc.layers[0].strain_comparison,"exceeds");
  assert.equal(ecc.status,"outside_model");
  await assert.rejects(run({section:{...section,load_line_mm:2.01}}));
  await assert.rejects(run({section:{...section,load:"three_point",load_line_mm:.1}}));
});
test("shared expansion, zero closure, opposed contacts, dwell, static first-slip and sliding stay distinct",async()=>{
  const trace={source:"sample",conditions:"at 23 C"};
  const fit={opening_mm:100.2,insert_mm:100,opening_error_mm:[0,0],insert_error_mm:[0,0],source:"caliper",
    thermal:{source:"caller",delta_c:60,opening_ppm_per_c:[60,100],insert_ppm_per_c:[60,100]}};
  assert.equal((await run({fit})).regime,"indeterminate");
  assert.equal((await run({fit:{...fit,thermal:{...fit.thermal,shared_coefficient:true}}})).regime,"gap");
  const contact={...trace,grade:"X",counterface:"Y",demand_n:[1,1],left_n_per_mm:[2,2],right_n_per_mm:[2,2],
    fit:{source:"test",opening_mm:10,insert_mm:9.9,opening_error_mm:[-.05,.05],insert_error_mm:[-.05,.05]}};
  assert.equal((await run({contact})).mechanism,"no_preload");
  const press={...contact,fit:{...contact.fit,insert_mm:12}};
  assert.equal((await run({contact:press})).status,"unknown");
  const grip={...press,static_mu:[.5,.5]};
  const response=await run({contact:grip});
  near(response.normal_per_face_n[0],1.9);
  near(response.friction_capacity_n[0],1.9);
  assert.equal(response.outcome,"positive_margin");
  assert.equal((await run({contact:{...grip,residual_force_fraction:[.1,.2]}})).outcome,"insufficient");
  assert.equal((await run({contact:{...grip,travel_limit_mm:.5}})).status,"outside_model");
  const test={pin:"Bambu PETG Matte Black",disc:"Bambu PETG Matte Black",speed_mm_s:90};
  const mu=await run({sliding:test});
  assert.equal(mu.fixture,"original");assert.ok(mu.kinetic_mu>0);
  assert.equal((await run({sliding:{...test,fixture:"revised"}})).status,"unknown");
  assert.equal(mu.static_mu,undefined);
});
test("same creep curve and held step use the same timescale",async()=>{
  const trace={grade:"X",source:"test",conditions:"1 N",kind:"creep"};
  const points=[{x:0,y:.8},{x:1,y:1},{x:1000,y:2}];
  const c=await run({curve:{...trace,points,at:Math.sqrt(1000)}});
  const h=await run({history:{...trace,linear_superposition:false,reference_input:1,changes:[{at_s:0,input:1}],
    times_s:points.map(p=>p.x),response:points.map(p=>p.y),evaluate_s:[Math.sqrt(1000)]}});
  near(c.y,1.5);near(c.y,h.samples[0].response);
  assert.equal(c.interpolation,"log-time");assert.deepEqual(c.bracket,points.slice(1));
});
test("actual settings differ for transparency, diffusion, flat iron grain and load carrying, even on one material",()=>{
  const profile={outer_wall_speed:["15","90"],bridge_speed:"30",infill_direction:"45",wall_loops:"2",sparse_infill_density:"15%"};
  const apply=(goals,extra={},user={})=>applyPlan(profile,JSON.stringify({goals,...extra}),true,user);
  assert.deepEqual(apply(["clear-through"]).outer_wall_speed,["15","20"]);
  assert.equal(apply(["clear-through"]).sparse_infill_density,"100%");
  assert.equal(apply(["diffuser"]).sparse_infill_density,"15%");
  assert.equal(apply(["smooth-top"],{direction_deg:17}).ironing_direction,"62");
  assert.equal(apply(["shell-strength"]).wall_loops,"4");
  assert.equal(apply(["shell-strength"],{},{wall_loops:2}).wall_loops,"2");
  assert.throws(()=>apply(["clear-through","diffuser"]));
  assert.throws(()=>apply(["clear-through"],{},{sparse_infill_density:"20%"}));
  assert.throws(()=>apply(["smooth-top"],{gcode:"M106"}));
  assert.ok(processAdvice({goals:["smooth-top"]}).evidence[0].sources.length>=3);
  const drawn=depositedDirections("G90\nM82\nG1 X0 Y0\n; FEATURE: Ironing\nG1 X6 E1\nG0 Y90\nG92 E0\nG1 X-4 E.1\nM83\nG1 X7 E-.1\nG1 Y90.1 E.2\n");
  assert.equal(drawn.Ironing.stroke_deg,0);near(drawn.Ironing.road_mm,16);
});


test("Tensile estimates retain the original area, strain, branch, grade and print conditions",async()=>{
  const stress=async(grade,strain_pct,opts={})=>run({tension:{grade,strain_pct,axis:"xy",area_mm2:10,...opts}});
  const start=await stress("Bambu TPU 90A",.2);
  near(start.force_n[0],.092);near(start.force_n[1],.12);
  assert.equal((await stress("Bambu TPU for AMS",10)).status,"unknown");
  assert.equal((await stress("Bambu TPU 90A",10)).rows.length,6);
  assert.equal((await stress("Recreus FilaFlex 95A",10,{axis:"z"})).status,"unknown");
  assert.equal((await stress("TPU",10,{exposure:"wet"})).status,"unknown");
  assert.equal((await stress("NinjaFlex 85A",201)).status,"unknown");
  assert.equal((await stress("NinjaFlex 85A",13)).status,"grade_trace");
  assert.equal((await run({inventory:{sparesOnHand:[{material:"TPU",name:"FilaFlex 82A",vendor:"Recreus"}]}})).candidates[0].grade,"Recreus FilaFlex 82A");
  near((await stress("BASF Forward AM Ultrafuse TPU 85A",50,{axis:"z"})).force_n[0],62);
  assert.equal((await stress("PLA",10)).status,"unknown");
  const branch={source:"force gauge",conditions:"original cross section, 20°C",
    points:[{strain_pct:4,stress_mpa:2},{strain_pct:10,stress_mpa:5}]};
  near((await stress("custom",6,{branch})).force_n[0],30);
  assert.equal((await stress("custom",11,{branch})).status,"unknown");
  await assert.rejects(stress("custom",6,{branch:{...branch,points:[...branch.points].reverse()}}));
  await assert.rejects(run({lab:{action:"observe",test:"tension",readings:"5 20 12 2\n7 17 12 2"}}));
});

test("roundoff cannot create a positive friction margin or make a boundary case fail",async()=>{
  const pair={grade:"stock",counterface:"plate",source:"test",conditions:"bench"};
  const friction={...pair,normal_n:[1,1],static_tilt_deg:[45,45]};
  for(const [demand_n,comparison] of [[1,"overlap"],[1.001,"above_range"],[.999,"below_range"]]){
    assert.equal((await run({friction:{...friction,demand_n}})).comparison,comparison);
  }
  const contact={...pair,static_mu:[1,1],left_n_per_mm:[1,1],right_n_per_mm:[1,1],
    fit:{opening_mm:10.2,insert_mm:10.3,source:"test",opening_error_mm:[0,0],insert_error_mm:[0,0]}};
  for(const [load,outcome] of [[.1,"uncertain"],[.1001,"insufficient"],[.0999,"positive_margin"]]){
    const r=await run({contact:{...contact,travel_limit_mm:.05,demand_n:[load,load]}});
    assert.equal(r.outcome,outcome);
    if(load===.1)assert.deepEqual(r.margin_n,[0,0]);
  }
});
