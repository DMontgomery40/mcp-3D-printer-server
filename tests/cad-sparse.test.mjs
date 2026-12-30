import test from "node:test";
import assert from "node:assert/strict";
import {cadMaterials as call} from "../dist/cad/materials.js";

const close=(a,b,tol=1e-9)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<=tol*Math.max(1,Math.abs(b)),a+" != "+b);
const bar={grade:"Bambu ASA",axis:"xy",span_mm:80,width_mm:10,thickness_mm:4,force_n:1};
const box={wall_mm:1,top_mm:.8,bottom_mm:.4,infill_percent:25,pattern:"gyroid"};
const measured={modulus_mpa:[2000,2000],conditions:"same build and orientation, solid control at 22 C",source:"test log"};
const calc=(p={},q={})=>call({beam:{...bar,...q,printed:{...box,...p}}});

test("sparse estimate uses a transformed section including the shifted neutral axis, with no shell counting twice",async()=>{
  const r=await calc();
  assert.equal(r.status,"estimate");
  const s=r.printed;
  const voidArea=8*2.8*(1-.25**2);
  const y=(40*2-voidArea*1.8)/(40-voidArea);
  const i=10*4**3/12+40*(y-2)**2-voidArea*(2.8**2/12+(1.8-y)**2);
  close(s.neutral_axis_mm,y);close(s.effective_i_mm4,i);
  close(r.rigidity_n_mm2,1920*i);
  close(r.bending_only_mm,80**3/(3*1920*i));
  close(r.nominal_skin_stress_mpa,80*y/i);
  close(r.outer_strain,80*y/(1920*i));
  close(s.relative_mass,1-.75*8*2.8/40);
  assert.ok(s.scenarios.shell<s.relative_ei && s.relative_ei<s.scenarios.linear);
  assert.ok(r.sensitivity_mm[1]>r.bending_only_mm);
  assert.equal(s.pattern,"gyroid");
  const reverse=await calc({top_mm:.4,bottom_mm:.8});
  close(reverse.printed.neutral_axis_mm,4-y);
  close(reverse.rigidity_n_mm2,r.rigidity_n_mm2);
});

test("layer counts transfer across build directions with explicit first layer and unequal line widths",async()=>{
  const printed={wall_loops:2,outer_line_width_mm:.4,inner_line_width_mm:.6,layer_height_mm:.2,
    first_layer_height_mm:.2,top_layers:4,bottom_layers:2,infill_percent:25,pattern:"gyroid",dense_control:measured};
  const byAxis=axis=>call({beam:{...bar,axis,printed}});
  const [flat,edge,upright]=await Promise.all(["xy","edge","z"].map(byAxis));
  const wall=1-.2*(1-Math.PI/4),inside=4-2*wall;
  close(flat.printed.skins_mm.wall,wall);
  close(flat.rigidity_n_mm2,(await calc({dense_control:measured,wall_mm:wall})).rigidity_n_mm2);
  close(edge.printed.effective_i_mm4,(10*4**3-(10-1.2)*inside**3*(1-.25**2))/12);
  close(upright.printed.effective_i_mm4,(10*4**3-(10-2*wall)*inside**3*(1-.25**2))/12);
  close(upright.printed.neutral_axis_mm,2);
  const thicker=await call({beam:{...bar,printed:{...printed,first_layer_height_mm:.3}}});
  close(thicker.printed.skins_mm.bottom,.5);
  assert.ok(thicker.rigidity_n_mm2>flat.rigidity_n_mm2);
  assert.equal(flat.evidence[0].status,"dense_control");
});

test("hollow, solid, and tiny shell-covered parts agree with closed forms",async()=>{
  const tube=await calc({infill_percent:0,top_mm:.4});
  close(tube.printed.effective_i_mm4,(10*4**3-8*3.2**3)/12);
  const solid=await call({beam:bar});
  for(const settings of [{infill_percent:100},{wall_mm:6},{top_mm:2.8,bottom_mm:1.2}]){
    const r=await calc(settings);
    close(r.bending_only_mm,solid.bending_only_mm);
    close(r.rigidity_n_mm2,solid.rigidity_n_mm2);
    close(r.printed.relative_mass,1);close(r.printed.relative_ei,1);
  }
  await assert.rejects(calc({infill_percent:123}));
  await assert.rejects(calc({infill_percent:0,wall_mm:0}),/separate|disconnected/i);
  await assert.rejects(calc({wall_loops:2}),/wall|dimension|measure/i);
  const partial=await call({beam:{...bar,printed:{infill_percent:15}}});
  assert.equal(partial.printed.basis,"assumed_paths");
  assert.ok(partial.printed.assumptions.includes("nozzle_mm=0.4"));
  await assert.rejects(calc({},{core:{grade:"ASA",thickness_mm:1,axis:"xy"}}),/core/i);
  await assert.rejects(calc({dense_control:measured},{sheet_sha256:"f".repeat(64)}),/control/i);
  assert.equal((await calc({},{grade:"Bambu TPU 90A"})).status,"unknown");
});

test("three-point control and measured shear use different boundary factors for bending and shear",async()=>{
  const shear={rigidity_n:[150,200],conditions:"matched build, load and direction",source:"paired spans"};
  const a=await calc({dense_control:measured,shear},{travel_limit_mm:.3});
  const b=await calc({dense_control:measured,shear},{fixture:"three_point",travel_limit_mm:.3});
  close(a.bending_only_mm,16*b.bending_only_mm);
  close(a.nominal_skin_stress_mpa,4*b.nominal_skin_stress_mpa);
  // Vertical shear motion is integral (F/K)*cos(theta)^2 ds.
  assert.ok(a.shear_mm[0]<80/200 && a.shear_mm[0]>.999*(80/200));
  close(b.shear_mm[1],80/(4*150));
  for(const [i,components] of a.components.entries()){
    close(a.travel_mm[i],components.bending_mm+components.shear_mm);
  }
  assert.equal(a.comparison.relation,"exceeds_scenarios");
  assert.equal(b.comparison.relation,"within_scenarios");
  assert.equal(b.comparison.width_at_limit_mm,undefined);
  assert.equal((await calc({},{span_mm:40})).status,"estimate");
  assert.equal((await calc({shear},{span_mm:40})).status,"estimate");
  assert.equal((await calc({shear},{span_mm:6})).status,"unknown");
  await assert.rejects(calc({shear:{...shear,rigidity_n:[150,100]}}));
  assert.equal((await calc({},{force_n:1000})).status,"unknown");
});

test("shell counts, public data and sparse-core scenarios stay separate from lifetime or strength claims",async()=>{
  const q=await calc({},{travel_limit_mm:2.35,sustained_days:4});
  assert.equal(q.comparison.width_at_limit_mm,undefined);
  assert.equal(q.comparison.relation,"depends_on_inputs");
  assert.match(q.comparison.reason,/rigidity|bend|section/i);
  assert.match(q.limits,/shear/i);
  assert.match(JSON.stringify(q.sustained),/sparse|wall|construction/i);
  assert.equal(q.comparison.allowable_n,undefined);
  const iso=await calc({dense_control:{...measured,modulus_mpa:[1700,2100]}});
  assert.ok(iso.sensitivity_mm[0]<iso.bending_only_mm);
  assert.ok(iso.sensitivity_mm[1]>iso.bending_only_mm);
  const changed=await calc({pattern:"grid"});
  close(q.bending_only_mm,changed.bending_only_mm);
  assert.match(q.limits,/pattern|raster/i);
});

test("a known stroke solves for its load without requiring an arbitrary force",async()=>{
  const {force_n,...without}=bar;
  for(const fixture of ["cantilever","three_point"]){
    const input={...without,fixture,travel_limit_mm:.1,printed:{...box,dense_control:measured,shear:{
      rigidity_n:[300,300],conditions:"same build",source:"load test"}}};
    const r=await call({beam:input});
    const k=1/(bar.span_mm**3/((fixture==="cantilever"?3:48)*r.rigidity_n_mm2)+bar.span_mm/((fixture==="cantilever"?1:4)*300));
    close(r.stiffness_n_mm[0],k);
    if(fixture==="three_point")close(r.force_at_travel_n[1],k*.1);
    else assert.ok(r.force_at_travel_n[1]>k*.1 && r.force_at_travel_n[1]<k*.10001);
    const actual=await call({beam:{...input,force_n:r.force_at_travel_n[1]}});
    close(actual.travel_mm[0],.1);
    assert.ok(actual.bending_only_mm<.1);
  }
  await assert.rejects(call({beam:without}),/force_n/);
});

test("shear energy agrees with the layer solver even for thin webs and a displaced neutral axis",async()=>{
  for(const [b,h,wall,low,high,L] of [[50,10,.84,.8,.8,160],[12,4,.4,.8,.4,63.9],[20,5,.6,.2,1.2,76]]){
    for(const fixture of ["three_point","cantilever"]){
      const force=fixture==="three_point"?5:.5;
      const r=await calc({infill_percent:0,wall_mm:wall,bottom_mm:low,top_mm:high,dense_control:measured},
        {width_mm:b,span_mm:L,thickness_mm:h,force_n:force,fixture,travel_limit_mm:.1222});
      const section=await call({section:{span_mm:L,width_mm:b,force_n:force,load:fixture,source:"analytic",
        conditions:"E=2000, G=2000/2.7",layers:[[b,low],[2*wall,h-low-high],[b,high]].map(([width_mm,thickness_mm])=>({
          grade:bar.grade,width_mm,thickness_mm,e_mpa:2000,shear_mpa:2000/2.7}))}});
      const d=section.bending_mm+section.shear_mm;
      close(r.bending_only_mm,section.bending_mm);
      close(force*L/(fixture==="three_point"?4:1)/r.printed.shear_area_mm2*2.7/2000,section.shear_mm);
      assert.ok(r.travel_mm[0]<d&&r.travel_mm[1]>d);
      if(b===50&&fixture==="three_point"){
        assert.ok(r.bending_only_mm<.1222 && .1222<d);
        assert.equal(r.comparison.relation,"depends_on_inputs");
        assert.equal(r.comparison.optional_test,"section");
      }
    }
  }
  for(const fixture of ["three_point","cantilever"]){
    const travel=async L=>(await calc({infill_percent:100},{span_mm:L,fixture})).travel_mm;
    const [a,b]=await Promise.all([travel(63.999),travel(64)]);
    close(a[1],b[1],.0001);
  }
});

test("the same dense beam retains elastica, creep and point-estimate limits with explicit paths",async()=>{
  const dense={infill_percent:100};
  const base={...bar,span_mm:150,thickness_mm:3.2,width_mm:12,force_n:1.5};
  const a=await call({beam:base}),b=await call({beam:{...base,printed:dense}});
  assert.equal(a.finite_rotation.status,"screen");
  assert.deepEqual(a.finite_rotation,b.finite_rotation);
  const {force_n,...other}=base;
  const c=await call({beam:{...other,printed:dense,travel_limit_mm:a.finite_rotation.travel_mm[0]}});
  close(c.force_at_travel_n[1],force_n,1e-7);
  const q={...bar,grade:"Bambu PLA Basic",force_n:.05,sustained_days:7};
  const x=await call({beam:q}),y=await call({beam:{...q,printed:dense}});
  assert.deepEqual(x.sustained,y.sustained);
  assert.match((await calc({dense_control:measured})).sensitivity,/Point prediction/);
  const bent=await calc({dense_control:measured},{...base,force_n:1.1});
  const bound=bent.finite_rotation.bounds[0];
  close(bound.root_strain,bound.root_moment_n_mm*Math.max(bent.printed.neutral_axis_mm,3.2-bent.printed.neutral_axis_mm)/bent.rigidity_n_mm2);
});

test("dry controls are identified as a different condition even with the same grade",async()=>{
  const target={...bar,grade:"Bambu PA6-GF",exposure:"wet",treatment:"as_printed",travel_limit_mm:3};
  const mismatch=await calc({dense_control:{...measured,exposure:"dry",treatment:"annealed"}},target);
  assert.equal(mismatch.comparison.relation,"check_conditions");
  assert.equal(mismatch.condition_review.length,2);
  assert.equal(mismatch.evidence[0].exposure,"dry");
  assert.ok(mismatch.bending_only_mm>0);
  assert.match((await calc({dense_control:measured},target)).condition_review.join(" "),/unstated/);
  const matched=await calc({dense_control:{...measured,exposure:"wet",treatment:"as_printed"}},target);
  assert.equal(matched.condition_review,undefined);
  assert.notEqual(matched.comparison.relation,"check_conditions");
});

test("a complete measured section replaces the modulus even with unknown resin",async()=>{
  const measured_section={width_mm:10,thickness_mm:4,axis:"xy",source:"test",conditions:"80 mm, unloaded zero",
    ei_n_mm2:[60000,70000],kga_n:[250,500]};
  const input={...bar,measured_section,grade:"custom",travel_limit_mm:1,fixture:"three_point"};
  const q=await call({beam:input});
  close(q.travel_mm[0],80**3/(48*70000)+80/(4*500));
  close(q.travel_mm[1],80**3/(48*60000)+80/(4*250));
  assert.equal(q.nominal_skin_stress_mpa,undefined);
  for(const patch of [{axis:"z"},{thickness_mm:4.2},{width_mm:9.8}]){
    assert.equal((await call({beam:{...input,...patch}})).status,"unknown");
  }
  const {kga_n,...only}=measured_section;
  const partial=await call({beam:{...input,measured_section:only}});
  assert.equal(partial.travel_mm,undefined);
  assert.equal(partial.comparison.relation,"shear_unresolved");
  await assert.rejects(call({beam:{...input,printed:box}}),/complete section/);
});

test("classic adjacent bead spacing matches the recorded H3C bar paths",async()=>{
  // Slice with .42/.45 outer/inner widths, 2 walls, .20 layer. At z=.8,
  // long wall centre lines: Y=165.790 and Y=165.398, nominal side Y=166.
  const printed={wall_loops:2,outer_line_width_mm:.42,inner_line_width_mm:.45,layer_height_mm:.2,
    top_layers:5,bottom_layers:3,infill_percent:20};
  const q=await call({beam:{...bar,printed}});
  close(q.printed.skins_mm.wall,166-165.398+.45/2,.0001);
  assert.ok(q.printed.skins_mm.wall<.87);
  const upright=await call({beam:{...bar,axis:"z",printed:{...printed,layer_height_mm:undefined,nozzle_mm:.4}}});
  assert.ok(upright.printed.assumptions.includes("layer_height_mm=0.2"));
});

test("shear is continuous across the old rotation switch, for both the load and stroke problems",async()=>{
  const base={...bar,span_mm:200,width_mm:60,thickness_mm:10,travel_limit_mm:7};
  const input={wall_mm:.42,top_mm:.8,bottom_mm:.8,infill_percent:15};
  const shear={source:"two-span study",conditions:"same construction",rigidity_n:[300,320]};
  for(const printed of [input,{...input,shear}]){
    let prev;
    for(const force_n of [6,7,7.3,7.5,8,10,13.8,13.9]){
      const r=await call({beam:{...base,printed,force_n}});
      assert.equal(r.status,"estimate");
      assert.ok(r.shear_mm[0]>0);
      if(prev)for(const [i,v] of r.travel_mm.entries()){
        assert.ok(v>prev.travel_mm[i]);
        assert.ok(v/prev.travel_mm[i]<=force_n/prev.force_n+1e-9);
      }
      if(printed.shear && force_n>=7)assert.equal(r.comparison.relation,"exceeds_scenarios");
      if(force_n===7.5&&printed.shear){
        close(r.travel_mm[0],9.23029236,1e-7);
        close(r.travel_mm[1],10.20030776,1e-7);
      }
      prev=r;
    }
    const {force_n,...stroke}=base;
    let last;
    for(const target of [9.9,10,10.1]){
      const r=await call({beam:{...stroke,travel_limit_mm:target,printed}});
      if(last)assert.ok(r.force_at_travel_n[1]>last&&r.force_at_travel_n[1]<last*1.02);
      last=r.force_at_travel_n[1];
      for(const [i,F] of r.force_at_travel_n.entries()){
        const check=await call({beam:{...base,force_n:F,printed}});
        close(check.travel_mm[1-i],target,1e-7);
      }
    }
  }
});
test("sparse planning inputs carry visible assumptions and a partial dense profile is still dense",async()=>{
  for(const profile of [{wall_mm:.8},{wall_loops:2,layer_height_mm:.2},{wall_loops:1,nozzle_mm:.8}]){
    const result=await call({beam:{...bar,printed:{...profile,infill_percent:100}}});
    assert.equal(result.printed.relative_ei,1);
    assert.equal(result.printed.assumptions,undefined);
  }
  const r=await call({beam:{...bar,travel_limit_mm:20,printed:{infill_percent:15,nozzle_mm:.6,wall_loops:2,
    layer_height_mm:.2,top_layers:4,bottom_layers:3}}});
  assert.equal(r.printed.basis,"assumed_paths");
  assert.ok(r.printed.assumptions.includes("outer_line_width_mm=0.63"));
  assert.equal(r.comparison.relation,"within_scenarios");
  assert.equal(r.comparison.optional_test,"section");
});
test("missing shear is an explicit upper force scenario, indoor conditions stay ordinary",async()=>{
  const {force_n,...geometry}=bar;
  const measured_section={axis:"xy",width_mm:10,thickness_mm:4,ei_n_mm2:[60000,70000],source:"record",conditions:"bench"};
  const r=await call({beam:{...geometry,travel_limit_mm:.1,measured_section}});
  assert.equal(r.force_at_travel_n,undefined);
  assert.ok(r.bending_only_force_n[1]>0);
  const q=await calc({dense_control:{...measured,treatment:"as_printed"}},{exposure:"indoor",travel_limit_mm:4});
  assert.match(q.assumption,/indoor/);
  assert.equal(q.condition_review,undefined);
  assert.notEqual(q.comparison.relation,"check_conditions");
});

test("unmeasured grades still return fixture targets without borrowing a material constant",async()=>{
  for(const fixture of ["cantilever","three_point"]){
    const input={...bar,fixture,grade:"Generic PE-CF",force_n:5,travel_limit_mm:.5};
    const out=await call({beam:input});
    const q=out.requirements;
    const m=fixture==="cantilever"?1:4;
    assert.equal(out.status,"unknown");
    assert.equal(out.travel_mm,undefined);
    assert.equal(out.optional_test,"section");
    close(q.minimum_secant_n_per_mm,10);
    close(q.bending_only_ei_n_mm2,10*80**3/(m===1?3:48));
    close(q.moment_n_mm,5*80/m);
    close(q.bending_only_control_mpa,q.bending_only_ei_n_mm2/(10*4**3/12));
    assert.deepEqual(q.assumed_g_over_e,[.08,.4]);
    close(q.with_shear_control_mpa[0],q.bending_only_control_mpa+10*80/(m*.4*10*4*5/6));
    const {requirements:sparse}=await call({beam:{...input,printed:box}});
    assert.ok(sparse.alternative_controls_mpa.shell>sparse.bending_only_control_mpa);
    assert.ok(sparse.bending_only_control_mpa>sparse.alternative_controls_mpa.linear);
    const shear={source:"fixture",conditions:"indoor, matched bars",rigidity_n:[500,5000]};
    const {requirements:known}=await call({beam:{...input,printed:{...box,shear}}});
    close(known.with_shear_control_mpa[0],sparse.bending_only_control_mpa*.5/(.5-5*80/(5000*m)));
    if(m===1)assert.equal(known.with_shear_control_mpa[1],null);
    else close(known.with_shear_control_mpa[1],sparse.bending_only_control_mpa*.5/.3);
    const {requirements:excluded}=await call({beam:{...input,printed:{...box,shear:{...shear,exposure:"wet"}}}});
    assert.ok(excluded.shear_excluded);
    assert.equal(excluded.with_shear_control_mpa,undefined);
    const other=await call({beam:{...input,grade:"Novel filament",travel_limit_mm:9}});
    assert.equal(other.requirements.bending_only_control_mpa,undefined);
    close(other.requirements.minimum_secant_n_per_mm,5/9);
    const forceOnly=await call({beam:{...bar,grade:"Generic PE-CF",fixture}});
    close(forceOnly.requirements.moment_n_mm,80/m);
    assert.equal(forceOnly.requirements.minimum_secant_n_per_mm,undefined);
  }
});


test("the same effective shear limit applies to measured and calculated sections, for load and stroke",async()=>{
  const measured_section={width_mm:10,thickness_mm:4,axis:"xy",source:"synthetic",conditions:"symmetric",
    ei_n_mm2:[4e6,4e6],kga_n:[60,60]};
  const beam={...bar,fixture:"three_point",span_mm:80,force_n:10,measured_section};
  // V=5, kGA=60. F*L/(4*kGA) stays below 5% L yet V/kGA exceeds 8%.
  const direct=await call({beam});
  assert.equal(direct.status,"unknown");
  assert.match(direct.next,/shear/i);
  const stroke=await call({beam:{...beam,force_n:undefined,travel_limit_mm:3.35}});
  assert.equal(stroke.status,"unknown");
  const smaller=await call({beam:{...beam,force_n:4}});
  assert.equal(smaller.status,"estimate");
  close(smaller.max_effective_shear_strain,2/60);
  const sized=await call({beam:{...beam,force_n:undefined,travel_limit_mm:smaller.travel_mm[1]}});
  close(sized.force_at_travel_n[0],4);
  close(sized.max_effective_shear_strain,2/60);
});

test("core conditioning follows the measured volume into a comparison and uniform defaults are explicit",async()=>{
  const measured_core={fraction:.25,conditions:"dried then measured",source:"scale",exposure:"dry",treatment:"annealed"};
  const wet=await calc({dense_control:{...measured,exposure:"wet"},measured_core},{exposure:"wet",travel_limit_mm:3});
  assert.equal(wet.comparison.relation,"check_conditions");
  assert.match(wet.condition_review.join(" "),/core.*dry/);
  const solid=await call({beam:bar});
  assert.match(solid.limits,/assum.*(dense|solid|100%)/i);
  assert.equal(solid.prediction_status,"estimate");
});
