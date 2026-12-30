import assert from "node:assert/strict";
import {test} from "node:test";
import {poleForceN} from "../dist/cad/poles.js";
import {cadMaterials} from "../dist/cad/materials.js";

const circle={diameter_mm:8};
const pair={...circle,thickness_mm:3,mate:"identical",grade:"N45"};
const run=magnet=>cadMaterials({magnet});
const near=(actual,expected,e=1e-7)=>assert.ok(Math.abs(actual-expected)<=e,actual+" != "+expected);

test("independent Hankel integral for discs and Cartesian surface integral for blocks",()=>{
  // See docs/magnets.md. Reference integrals use no production code.
  for(const [args,n] of [[[{"diameter_mm":3},1.5,0,1.35,0,0],3.224549622709122],[[{"diameter_mm":3},1.5,0.8,1.35,1,2],0.09825103311475912],[[{"diameter_mm":3},1.5,10,1.35,0,2],0.0036507986533101267],[[{"diameter_mm":6},3,0,1.35,0,0],12.898198490836489],[[{"diameter_mm":6},3,0.1,1.35,0,0],11.234310387046849],[[{"diameter_mm":6},3,0.4,1.35,0,0],8.567673159287942],[[{"diameter_mm":8},3,2,1.35,2.4,0],4.036847770571719],[[{"diameter_mm":8},3,4,1.35,8,0],-0.07545569519659755],[[{"diameter_mm":12},3,0.4,1.35,0,0],23.13336604037363],[[{"diameter_mm":12},3,4,1.35,12,0],-0.6012409851790765],[[{"diameter_mm":12},3,10,1.35,0,2],1.2534447111210467],[[{"diameter_mm":15},3,0.4,1.35,0,0],30.478650340633923],[[{"diameter_mm":15},3,10,1.35,0,2],2.2735283185395243],[[{"width_mm":2,"length_mm":6},2,0,1.35,0,0],5.972306328065387],[[{"width_mm":2,"length_mm":6},2,0.1,1.35,0,0],4.775424866543535],[[{"width_mm":2,"length_mm":6},2,1,1.35,2,-2],-0.007317888515054294],[[{"width_mm":6,"length_mm":4},2,0.4,1.35,-0.2,0.13],5.382843997251844],[[{"width_mm":6,"length_mm":4},2,1,1.35,2,-2],0.9414938417707684],[[{"width_mm":6,"length_mm":4},2,3,1.35,0,0],0.975109054995033],[[{"width_mm":10,"length_mm":5},2,3,1.35,0,5],-0.06988676946454217],[[{"width_mm":10,"length_mm":5},2,6,1.35,0.3,1],0.6359906015961869],[[{"width_mm":20,"length_mm":5},2,0,1.35,0,0],26.906242993340822],[[{"width_mm":20,"length_mm":5},2,6,1.35,0.3,1],1.3152407736727805]])near(poleForceN(...args),n,1e-8);
  const reference=poleForceN(circle,3,1.2,1.3,1,3);
  near(poleForceN({diameter_mm:16},6,2.4,1.3,-6,2),4*reference);
  near(poleForceN(circle,3,1.2,0.65,-1,-3),reference/4);
  near(poleForceN({length_mm:10,width_mm:4},2,1,1.35,2,1),
       poleForceN({length_mm:4,width_mm:10},2,1,1.35,1,2));
});

test("two covers plus stand-off, thin steel and an unknown grade all matter",async()=>{
  const a=await run({...pair,cover_mm:.4,mate_cover_mm:.4,clearance_mm:.2});
  near(a.gap_mm,1);
  const b=await run({...pair,mate:"steel",cover_mm:.5});
  // A perfect steel plane mirrors the magnet. Real steel holds less.
  near(a.per_site_n[0],b.ideal_contact_n[0]);
  assert.ok(b.per_site_n[0]<b.ideal_contact_n[0]);
  assert.match(b.limits.join(" "),/steel.*saturat/i);
  const unknown=await run({...pair,grade:undefined});
  assert.match(unknown.basis,/assum/i);
  assert.ok(unknown.per_site_n[1]>unknown.per_site_n[0]);
  assert.ok(a.per_site_n[1]<unknown.per_site_n[0]);
  const shifted=await run({...pair,offset_x_mm:8});
  assert.ok(shifted.per_site_n[1]<0);
  assert.equal(shifted.available_normal_n,0);
  assert.equal(a.parts,2);
  assert.equal(b.parts,1);
});

test("load sharing, bending and sliding are separate from normal pull",async()=>{
  const test={source:"bench",conditions:"finished skins, room, aligned",points:[
    {gap_mm:0,readings_n:[15,14,16]}, {gap_mm:2,readings_n:[3,2,4]}]};
  const design={...pair,cover_mm:1,sites:4,test};
  const load={normal_n:4,tangent_n:4,moment_nmm:60,row_spacing_mm:30,mu:.25,factor:2};
  const result=await run({...design,load});
  assert.equal(result.basis,"measured-interpolation");
  assert.deepEqual(result.per_site_n,[2,10]);
  assert.equal(result.parts,8);
  near(result.demand.per_site_opening_n,4);
  near(result.demand.per_site_required_n,12);
  assert.equal(result.demand.minimum_mu,undefined);
  assert.equal(result.demand.result,"shortfall");
  const heldNormal=await run({...design,load:{...load,normal_n:1,moment_nmm:30}});
  near(heldNormal.demand.per_site_opening_n,1.5);
  near(heldNormal.demand.minimum_mu,4);
  const conditional=await run({...design,load:{...load,normal_n:1,moment_nmm:30,mu:undefined}});
  assert.equal(conditional.demand.result,"needs-friction");
  assert.equal(conditional.demand.per_site_required_n,undefined);
  const joint=await run({...design,load:{...load,tangent_n:0,normal_n:1,moment_nmm:30}});
  assert.equal(joint.demand.result,"within-estimate");
  const outside=await run({...design,cover_mm:3});
  assert.match(outside.limits.join(" "),/outside.*measured/i);
  assert.notDeepEqual(outside.per_site_n,[2,4]);
  const off=await run({...design,offset_y_mm:1});
  assert.match(off.limits.join(" "),/offset/i);
  assert.notEqual(off.basis,result.basis);
});

test("geometry for a captive die, independent of any named printer or project",async()=>{
  const job={length_mm:15,width_mm:4,thickness_mm:2,mate:"identical",br_t:1.3,
    install:"enclose",layer_mm:.16,xy_allowance_mm:.22,top_allowance_mm:.3,cover_mm:.48};
  const a=await run(job);
  near(a.pocket.width_mm,4.22);near(a.pocket.length_mm,15.22);
  near(a.pocket.depth_mm,2.4);
  near(a.gap_mm,.48);
  assert.match(a.pocket.method,/layer|slic/i);
  assert.match(a.pocket.method,/secure|retain/i);
  const b=await run({...pair,install:"after"});
  assert.match(b.pocket.method,/after.*cool/i);
  assert.match((await run({...pair,service_c:72,rated_c:60})).limits.join(" "),/exceed/);
});

test("no fictitious material, demand, shear, or malformed test accepted",async()=>{
  for(const q of [{...pair,diameter_mm:0},{...pair,width_mm:4,length_mm:6},{...pair,sites:2.5},
    {...pair,br_t:1.3},{...pair,grade:"not NdFeB"},{...pair,load:{moment_nmm:20}},
    {...pair,load:{moment_nmm:2,row_spacing_mm:8},sites:3},
    {...pair,mate:"steel",offset_y_mm:5},{...pair,test:{source:"x",conditions:"today",points:[
      {gap_mm:1,readings_n:[3]},{gap_mm:1,readings_n:[1]}]}}])
    await assert.rejects(run(q));
});

const couple=(q={})=>cadMaterials({coupling:{
  diameter_mm:6,thickness_mm:2,grade:"N42",gap_mm:.8,
  fixed:[{x_mm:-10,y_mm:0,pole:"N"},{x_mm:10,y_mm:0,pole:"S"}],...q
}});
test("a two-sided joint should reject a reversed lid when the poles encode orientation",async()=>{
  const keyed=await couple({path:[{turn_deg:2},{turn_deg:-2},{lift_mm:1.6},{dx_mm:.6}]});
  near(keyed.seat.pull_n,-keyed.half_turn_pull_n);
  assert.equal(keyed.registration.planar_response,"restoring");
  assert.equal(keyed.registration.at_equilibrium,true);
  assert.ok(keyed.path[0].yaw_nmm<0);
  near(keyed.path[0].yaw_nmm,-keyed.path[1].yaw_nmm);
  assert.ok(keyed.path[2].pull_n<keyed.seat.pull_n*.5);
  assert.ok(keyed.path[3].x_n<0);
  const even=await couple({fixed:[{x_mm:-10,y_mm:0,pole:"N"},{x_mm:10,y_mm:0,pole:"N"}]});
  near(even.half_turn_pull_n,even.seat.pull_n);
  assert.match(even.limits.join(' '),/reversed/);
  assert.ok(keyed.seat.pull_n>even.seat.pull_n); // nonzero interaction of non-facing pairs
  const swivel=await couple({fixed:[{x_mm:0,y_mm:0,pole:"N"}]});
  assert.equal(swivel.registration.planar_response,"guide-rotation");
  const wrong=await couple({moving:[{x_mm:-10,y_mm:0,pole:"N"},{x_mm:10,y_mm:0,pole:"N"}]});
  assert.ok(wrong.seat.sites[0].pull_n<0);
  assert.match(wrong.limits.join(" "),/pushes apart/);
});

test("unequal tracks, detents and torque couplings evaluate every site at every sampled pose",async()=>{
  const at=(x_mm,y_mm,pole="N")=>({x_mm,y_mm,pole});
  const path=[{dx_mm:4},{dx_mm:9},{dx_mm:15}];
  const rail=await couple({fixed:[at(-9,0),at(0,0),at(9,0)],moving:[at(0,0,"S")],path});
  assert.equal(rail.fixed_count,3);assert.equal(rail.moving_count,1);
  assert.ok(rail.path[1].pull_n>rail.path[0].pull_n);
  assert.ok(rail.path[2].x_n<0);
  const rotor=await couple({fixed:[at(12,0),at(0,12,"S"),at(-12,0),at(0,-12,"S")],
    path:[{turn_deg:15},{turn_deg:90},{turn_deg:180}]});
  near(rotor.path[2].pull_n,rotor.seat.pull_n);
  near(rotor.path[1].pull_n,-rotor.seat.pull_n);
  assert.ok(rotor.sampled_peaks.abs_yaw_nmm>1);
  await assert.rejects(couple({fixed:[at(1,2),at(4,1)]}),/overlap/);
});

test("analytical cuboid cross-check, disc pair against a separate meshed field-gradient solver",async()=>{
  const {pairVector}=await import("../dist/cad/poles.js");
  for(const [gap,offset,fx,fz] of [[1,5,-9.645194,-9.824159],[2,8,-6.34573,-1.469805],[2,10,-4.05879,1.318188]]){
    const f=pairVector({width_mm:10,length_mm:10},5,gap,1.305,offset,0);
    near(f.x,fx,1e-6);near(f.z,fz,1e-6);
  }
  const f=pairVector(circle,3,.8,1.3,4,0);
  near(f.x,-4.09843,.006);near(f.z,-2.87487,.006);
  const rotated=pairVector(circle,3,.8,1.3,0,-4);
  near(f.x,-rotated.y);near(f.z,rotated.z);
});

test("independent measured contact loads for 3 mm diameter NdFeB pairs",async()=>{
  // Vokoun et al. JMMM 321 (2009), Table 1. 0.859 MA/m. No fit to these points.
  for(const [t,force] of [[3,2.63],[6,2.91],[9,3.40]]){
    const r=await run({diameter_mm:3,thickness_mm:t,mate:"identical",br_t:.859*.4*Math.PI});
    const prediction=r.per_site_n[0];
    assert.ok(Math.abs(prediction/force-1)<.08, String(prediction));
  }
});


test("independent strengths break the cancellation of one attractive and one repulsive magnet",async()=>{
  const layout={grade:undefined,fixed:[{x_mm:-15,y_mm:0,pole:"N"},{x_mm:15,y_mm:0,pole:"N"}],
    moving:[{x_mm:-15,y_mm:0,pole:"S"},{x_mm:15,y_mm:0,pole:"N"}]};
  const result=await couple(layout), pulls=[];
  for(let mask=0;mask<16;mask++){
    const side=(sites,k)=>sites.map((s,i)=>({...s,br_t:mask&(1<<(k+i))?1.48:1.17}));
    pulls.push((await couple({...layout,fixed:side(layout.fixed,0),moving:side(layout.moving,2)})).seat.pull_n);
  }
  assert.ok(Math.min(...pulls)<-1&&Math.max(...pulls)>1);
  near(result.pull_n[0],Math.min(...pulls));
  near(result.pull_n[1],Math.max(...pulls));
});

test("wrenches use a moving datum, and registration is independent of the torque reporting point",async()=>{
  const centre=await couple(),other=await couple({datum_mm:[100,50,-17]});
  assert.equal(other.registration.planar_response,centre.registration.planar_response);
  other.registration.xy_yaw_stiffness_n_mm.flat().forEach((k,i)=>near(k,centre.registration.xy_yaw_stiffness_n_mm.flat()[i],1e-6));
  const pose={dx_mm:2,dy_mm:-1,turn_deg:90,lift_mm:1};
  const a=(await couple({path:[pose]})).path[0], b=(await couple({datum_mm:[5,0,0],path:[pose]})).path[0];
  // Turning the moving part 90 degrees takes the 5 mm datum offset from x to y.
  near(b.mx_nmm-a.mx_nmm,5*a.pull_n);
  near(b.my_nmm,a.my_nmm);
  near(b.yaw_nmm-a.yaw_nmm,5*a.x_n);
});

test("meeting the measured pull or friction limit leaves no holding reserve",async()=>{
  const test={source:"fixture",conditions:"dry",points:[{gap_mm:0,readings_n:[10]}]};
  for(const load of [{normal_n:10},{normal_n:2,tangent_n:4,mu:.5}]){
    const r=await run({...pair,test,load});
    assert.equal(r.demand.result,"at-limit");
    assert.match(r.limits.join(" "),/no positive.*margin/);
  }
  const pocket=await run({...pair,install:"enclose",top_allowance_mm:.5,layer_mm:.2});
  assert.match(pocket.limits.join(" "),/headroom.*clearance_mm/);
});
