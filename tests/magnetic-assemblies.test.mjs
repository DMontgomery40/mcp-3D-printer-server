import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {test} from "node:test";
import {discsCollide,discPairWrench,pairVector} from "../dist/cad/poles.js";
import {coupling} from "../dist/cad/coupling.js";
import {resolveConnections} from "../dist/cad/connection-checks.js";
import {measuredInserts,readInsertProject} from "../dist/slicer/insert-project.js";
import {checkInsertPreview} from "../dist/slicer/insert-marker.js";
import {CAD_SECTIONS} from "../dist/cad/contracts.js";
import {CadEngine} from "../dist/cad-engine.js";

const near=(actual,expected,tol=1e-4)=>assert.ok(Math.abs(actual-expected)<=tol,`${actual} != ${expected} (tol ${tol})`);

test("discPairWrench matches Magpylib 5.2.3 across unequal sizes, thicknesses, offsets and signed depths",()=>{
  // Independent Magpylib 5.2.3 (meshing=4000-40000) reference values: F in N, T in N*mm about moving disc centre.
  const cases=[
    // [D1,L1,Br1,s1, D2,L2,Br2,s2, dx,dy,dz,  Fx,Fy,Fz, Tx,Ty, ftol,ttol]
    [10,3,1.31, 1,  6,2,1.45, 1,  0.0, 0.0, 3.5,   0.00000, 0.00000,-4.24502,  0.00000, 0.00000, 3e-3, 1e-4],
    [10,3,1.31, 1,  6,2,1.45, 1,  3.5, 2.0, 3.5,  -2.34913,-1.34236,-2.28702, -2.07958, 3.63927, 5e-3, 2e-2],
    [ 8,4,1.25, 1, 12,2,1.35,-1, -4.0, 5.0, 4.2,  -2.14632, 2.68290, 1.18542,  0.00326, 0.00261, 5e-3, 5e-3],
    [ 8,3,1.31, 1,  8,3,1.31, 1, 12.0, 0.0, 1.0,   0.48023, 0.00000, 0.15909,  0.00000, 0.71442, 2e-3, 2e-3],
    [ 6,3,1.31, 1, 10,5,1.40,-1, 11.0,-3.0, 0.0,  -0.90527, 0.24689, 0.00000,  0.00000, 0.00000, 3e-3, 1e-4],
    [10,2,1.31, 1,  5,4,1.31, 1,  2.5,-1.5,-4.0,  -1.37042, 0.82225, 2.80984, -2.36745,-3.94575, 5e-3, 1e-2],
  ];
  for(const [D1,L1,Br1,s1,D2,L2,Br2,s2,dx,dy,dz,fx,fy,fz,tx,ty,ftol,ttol] of cases){
    const w=discPairWrench(
      {diameter_mm:D1,thickness_mm:L1,x_mm:0,y_mm:0,z_mm:0,br_t:Br1,polarity:s1},
      {diameter_mm:D2,thickness_mm:L2,x_mm:dx,y_mm:dy,z_mm:dz,br_t:Br2,polarity:s2},
    );
    near(w.fx_n,fx,ftol);near(w.fy_n,fy,ftol);near(w.fz_n,fz,ftol);
    near(w.tx_nmm,tx,ttol);near(w.ty_nmm,ty,ttol);near(w.tz_nmm,0,1e-12);
  }
});

test("Newton third law force balance, total torque conservation and legacy pairVector equivalence",()=>{
  const a={diameter_mm:10,thickness_mm:3,x_mm:-2,y_mm:3,z_mm:-1.5,br_t:1.31,polarity:1};
  const b={diameter_mm:6,thickness_mm:2.5,x_mm:1.5,y_mm:5.2,z_mm:2.4,br_t:1.45,polarity:-1};
  const wAB=discPairWrench(a,b); // force & intrinsic torque on b due to a
  const wBA=discPairWrench(b,a); // force & intrinsic torque on a due to b
  near(wAB.fx_n+wBA.fx_n,0,1e-8);
  near(wAB.fy_n+wBA.fy_n,0,1e-8);
  near(wAB.fz_n+wBA.fz_n,0,1e-8);
  // Total torque about origin: tau_AB + tau_BA + (r_b - r_a) x F_AB == 0
  const rx=b.x_mm-a.x_mm,ry=b.y_mm-a.y_mm,rz=b.z_mm-a.z_mm;
  near(wAB.tx_nmm+wBA.tx_nmm+(ry*wAB.fz_n-rz*wAB.fy_n),0,1e-6);
  near(wAB.ty_nmm+wBA.ty_nmm+(rz*wAB.fx_n-rx*wAB.fz_n),0,1e-6);
  near(wAB.tz_nmm+wBA.tz_nmm+(rx*wAB.fy_n-ry*wAB.fx_n),0,1e-6);

  // Exact match to legacy equal-disc pairVector
  const leg=pairVector({diameter_mm:8},3,0.8,1.3,3.2,-1.7);
  const gen=discPairWrench(
    {diameter_mm:8,thickness_mm:3,x_mm:0,y_mm:0,z_mm:-1.5,br_t:1.3,polarity:1},
    {diameter_mm:8,thickness_mm:3,x_mm:3.2,y_mm:-1.7,z_mm:2.3,br_t:1.3,polarity:1},
  );
  near(gen.fx_n,leg.x,1e-8);near(gen.fy_n,leg.y,1e-8);near(gen.fz_n,leg.z,1e-8);
});

test("3D cylinder collision detection distinguishes overlap, face contact and side-by-side placement",()=>{
  const a={diameter_mm:8,thickness_mm:3,x_mm:0,y_mm:0,z_mm:0};
  // Touching face-to-face (gap=0) is allowed
  assert.equal(discsCollide(a,{diameter_mm:6,thickness_mm:2,x_mm:0,y_mm:0,z_mm:2.5}),false);
  // Overlapping axially and radially is a collision
  assert.equal(discsCollide(a,{diameter_mm:6,thickness_mm:2,x_mm:2,y_mm:0,z_mm:2.0}),true);
  // Side-by-side at the same Z with clearance is allowed
  assert.equal(discsCollide(a,{diameter_mm:6,thickness_mm:2,x_mm:7.0,y_mm:0,z_mm:0}),false);
  // Coupling rejects colliding seat and flags colliding path pose without throwing
  assert.throws(()=>coupling({
    gap_mm:0,
    fixed:[{x_mm:0,y_mm:0,z_mm:0,pole:"N",diameter_mm:8,thickness_mm:3}],
    moving:[{x_mm:0,y_mm:0,z_mm:-1,pole:"S",diameter_mm:8,thickness_mm:3}],
  }),/collide/i);
  const stepped=coupling({
    gap_mm:0.5,
    fixed:[
      {x_mm:-10,y_mm:0,z_mm:0,pole:"N",diameter_mm:8,thickness_mm:3,grade:"N42"},
      {x_mm:10,y_mm:0,z_mm:-4,pole:"S",diameter_mm:8,thickness_mm:3,grade:"N42"},
    ],
    moving:[
      {x_mm:-10,y_mm:0,z_mm:0.5,pole:"S",diameter_mm:8,thickness_mm:3,grade:"N42"},
      {x_mm:10,y_mm:0,z_mm:-3.5,pole:"N",diameter_mm:8,thickness_mm:3,grade:"N42"},
    ],
    path:[{dx_mm:-20,dy_mm:0,lift_mm:0}], // slides stepped moving disc into fixed disc at x=-10
  });
  assert.equal(stepped.half_turn_collision,true);
  assert.equal(stepped.half_turn_pull_n,undefined);
  assert.equal(stepped.path[0].collision,true);
  assert.equal("pull_n" in stepped.path[0],false);
  assert.equal(stepped.sampled_peaks.collision_count,1);
  assert.ok(stepped.limits.some(s=>/path.*collision/i.test(s)));
});

test("multi-magnet mixed-size stepped array with cross-pair attraction/repulsion matches Magpylib datum wrench",()=>{
  const res=coupling({
    gap_mm:0.5,
    datum_mm:[10,-5,2],
    fixed:[
      {x_mm:-12,y_mm:0,z_mm:0,pole:"N",diameter_mm:10,thickness_mm:3,br_t:1.31},
      {x_mm:12,y_mm:4,z_mm:-3.5,pole:"S",diameter_mm:6,thickness_mm:2,br_t:1.45},
      {x_mm:0,y_mm:-8,z_mm:1,pole:"N",diameter_mm:8,thickness_mm:4,br_t:1.25},
    ],
    moving:[
      {x_mm:-10.5,y_mm:1,z_mm:0.8,pole:"S",diameter_mm:8,thickness_mm:2.5,br_t:1.35},
      {x_mm:13,y_mm:3,z_mm:-2.8,pole:"S",diameter_mm:10,thickness_mm:3,br_t:1.31}, // repelling
      {x_mm:1,y_mm:-7.5,z_mm:1.6,pole:"S",diameter_mm:6,thickness_mm:2,br_t:1.40},
    ],
  });
  // Magpylib 5.2.3 (meshing=4000): F=[-3.336, -2.919, -8.840] N, T=[7.10, -214.65, 45.00] N*mm
  near(res.seat.x_n,-3.3406,0.02);
  near(res.seat.y_n,-2.9178,0.02);
  near(res.seat.pull_n,8.8521,0.03);
  near(res.seat.mx_nmm,7.017,0.15);
  near(res.seat.my_nmm,-214.57,0.25);
  near(res.seat.yaw_nmm,45.053,0.15);
});

test("connection-checks separates tensile, peel and slip modes, screens play and keeps unknown grade conditional",()=>{
  const base=(overrides={})=>({
    ready:true,
    purpose:{
      ready:true,requirements:[],blocked:[],not_checked:[],
      connections:[{
        name:"mixed",between:["base","lid"],by:"magnet",
        layout:{
          gap_mm:0.2,
          fixed:[
            {x_mm:-20,y_mm:0,z_mm:0,pole:"N",diameter_mm:5,thickness_mm:1},
            {x_mm:20,y_mm:0,z_mm:-3,pole:"S",diameter_mm:8,thickness_mm:2},
          ],
          moving:[
            {x_mm:-20,y_mm:0,z_mm:0.2,pole:"S",diameter_mm:5,thickness_mm:1},
            {x_mm:20,y_mm:0,z_mm:-2.8,pole:"N",diameter_mm:8,thickness_mm:2},
          ],
        },
        support_mm:[[-30,-20],[30,-20],[30,20],[-30,20]],
        plane_mm:0,
        seats:[
          {body:"f0",host:"base",facing:"N",access:"enclose",method:"enclose",diameter_mm:5,thickness_mm:1,axial_play_mm:0.25,away_mm:0.2,radial_allowance_mm:[0.05,0.12]},
          {body:"m0",host:"lid",facing:"S",access:"seam",method:"bond",diameter_mm:5,thickness_mm:1,axial_play_mm:0,away_mm:0},
          {body:"f1",host:"base",facing:"S",access:"enclose",method:"enclose",diameter_mm:8,thickness_mm:2,axial_play_mm:0.25,away_mm:0.2,radial_allowance_mm:[0.05,0.12]},
          {body:"m1",host:"lid",facing:"N",access:"seam",method:"bond",diameter_mm:8,thickness_mm:2,axial_play_mm:0,away_mm:0},
        ],
        demand:{gravity_n:[0,0,1.0],moment_nmm:[0,0],shock_n:0,arm_mm:[0,0,10],moving:["lid"]},
        ...overrides,
      }],
    },
  });

  // 1. Unknown grade stays conditional (unverified_capacity + ungraded note + loose radial play note)
  const ungraded=base();
  resolveConnections(ungraded);
  assert.equal(ungraded.ready,true);
  const resp=ungraded.purpose.connections[0].response;
  assert.equal(resp.basis,"assumed-NdFeB-range");
  assert.deepEqual(resp.modes,{tensile:"pass",peel:"pass",slip:"pass"});
  assert.equal(ungraded.purpose.requirements[0].unverified_capacity,true);
  assert.ok(ungraded.purpose.not_checked.some(s=>/Ungraded stock/i.test(s)));
  assert.ok(ungraded.purpose.not_checked.some(s=>/radial clearance/i.test(s)));

  // 2. Peel failure alone (tensile passes, slip passes, large overturning moment tips the joint)
  const peel=base({demand:{gravity_n:[0,0,1.0],moment_nmm:[0,900],shock_n:0,arm_mm:[0,0,10],moving:["lid"]}});
  resolveConnections(peel);
  assert.equal(peel.ready,false);
  assert.deepEqual(peel.purpose.connections[0].response.modes,{tensile:"pass",peel:"fail",slip:"pass"});

  // 3. Slip failure alone (tensile & peel pass, tangent load exceeds mu)
  const slip=base({tangent_n:6,mu:0.15});
  resolveConnections(slip);
  assert.equal(slip.ready,false);
  assert.deepEqual(slip.purpose.connections[0].response.modes,{tensile:"pass",peel:"pass",slip:"fail"});

  // Scalar push and shock envelopes can rule out grip, but provide no
  // full combined friction distribution at the displaced pressure centre.
  for(const overrides of [{tangent_n:.05},{demand:{gravity_n:[0,0,0],moment_nmm:[0,0],shock_n:.01,
    arm_mm:[0,0,0],moving:["lid"]}}]){
    const partial=base({mu:.85,...overrides});
    resolveConnections(partial);
    const response=partial.purpose.connections[0].response;
    assert.equal(response.modes.slip,"not_modelled");
    assert.match(response.notes.join(" "),/application point|combined.*shock/i);
  }

  // 4. Empty support footprint blocks ready with peel not_modelled
  const noFootprint=base({support_mm:[]});
  resolveConnections(noFootprint);
  assert.equal(noFootprint.ready,false);
  assert.equal(noFootprint.purpose.connections[0].response.modes.peel,"not_modelled");
});

test("measuredInserts carries per-site mixed diameters, thicknesses and grades into insert plans",()=>{
  const hw=measuredInserts([{
    name:"small+big",by:"magnet",
    layout:{diameter_mm:8,thickness_mm:2},
    seats:[
      {body:"f0",host:"base",centre_mm:[-40,0,-10],diameter_mm:5,thickness_mm:1,grade:"N42",facing:"N",method:"enclose",access:"enclose",
        build:{plate:1,object:"base",up:"N",x_mm:-40,y_mm:0,floor_mm:1,roof_mm:2.2,min_radial_mm:0.1,diameter_mm:5,thickness_mm:1}},
      {body:"m0",host:"pod",centre_mm:[-40,0,-11],diameter_mm:5,thickness_mm:1,grade:"N42",facing:"S",method:"bond",access:"seam"},
      {body:"f1",host:"base",centre_mm:[0,0,-10],diameter_mm:8,thickness_mm:2,grade:"N52",facing:"N",method:"enclose",access:"enclose",
        build:{plate:1,object:"base",up:"N",x_mm:0,y_mm:0,floor_mm:1,roof_mm:3.2,min_radial_mm:0.1,diameter_mm:8,thickness_mm:2}},
      {body:"m1",host:"pod",centre_mm:[0,0,-12],diameter_mm:8,thickness_mm:2,grade:"N52",facing:"S",method:"bond",access:"seam"},
    ],
  }]);
  assert.equal(hw.assembly.length,4);
  assert.equal(hw.during.length,2);
  assert.equal(hw.assembly[0].diameter_mm,5);assert.equal(hw.assembly[0].thickness_mm,1);assert.equal(hw.assembly[0].grade,"N42");
  assert.equal(hw.assembly[2].diameter_mm,8);assert.equal(hw.assembly[2].thickness_mm,2);assert.equal(hw.assembly[2].grade,"N52");
  assert.equal(hw.during[0].diameter_mm,5);assert.equal(hw.during[1].diameter_mm,8);
});

test("mixed-strength extremes catch tipping on narrow pads where uniform weak/strong both pass",()=>{
  // Synthetic case: ungraded magnets at x=+-40 mm, contact pad x in [-10, +10] mm, 2 N opening load.
  // Uniform weak or uniform strong both centre the reaction at x=0 (edge_mm ~ +10 mm).
  // Mixing one weak (1.17 T) and one strong (1.48 T) shifts the reaction outside the +-10 mm pad!
  const job={
    ready:true,
    purpose:{
      ready:true,requirements:[],blocked:[],not_checked:[],
      connections:[{
        name:"narrow_pad",between:["base","lid"],by:"magnet",
        layout:{
          gap_mm:0.2,
          fixed:[
            {x_mm:-40,y_mm:0,z_mm:0,pole:"N",diameter_mm:6,thickness_mm:2},
            {x_mm:40,y_mm:0,z_mm:0,pole:"S",diameter_mm:6,thickness_mm:2},
          ],
          moving:[
            {x_mm:-40,y_mm:0,z_mm:0.2,pole:"S",diameter_mm:6,thickness_mm:2},
            {x_mm:40,y_mm:0,z_mm:0.2,pole:"N",diameter_mm:6,thickness_mm:2},
          ],
        },
        support_mm:[[-10,-10],[10,-10],[10,10],[-10,10]],
        plane_mm:0,
        seats:[
          {body:"f0",host:"base",facing:"N",access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
          {body:"m0",host:"lid",facing:"S",access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
          {body:"f1",host:"base",facing:"S",access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
          {body:"m1",host:"lid",facing:"N",access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
        ],
        demand:{gravity_n:[0,0,2.0],moment_nmm:[0,0],shock_n:0,arm_mm:[0,0,10],moving:["lid"]},
      }],
    },
  };
  resolveConnections(job);
  const resp=job.purpose.connections[0].response;
  assert.equal(job.ready,false);
  assert.equal(resp.modes.tensile,"pass");
  assert.equal(resp.modes.peel,"fail");
  assert.ok(resp.issues.some(s=>/Mixed magnet strengths/i.test(s)));
  // Uniform branches alone had positive margin; mixed_peel branch went negative
  const uniformEdges=resp.scenarios.filter(s=>!s.strength_case).map(s=>s.edge_mm);
  const mixedEdges=resp.scenarios.filter(s=>s.strength_case==="mixed_peel").map(s=>s.edge_mm);
  assert.ok(uniformEdges.every(e=>e>9));
  assert.ok(mixedEdges.some(e=>e<0));
});

test("16-pair ungraded array screens mixed-strength extremes in polynomial time without exponential blowup",()=>{
  // 16 fixed x 16 moving = 2^32 raw vertices if brute-forced; bilinear bound + alternating descent stays O(N^2).
  const fixed=[],moving=[],seats=[];
  for(let i=0;i<16;i++){
    const x=(i-7.5)*12;
    const pole=i%2===0?"N":"S";
    const opp=pole==="N"?"S":"N";
    fixed.push({x_mm:x,y_mm:0,z_mm:0,pole,diameter_mm:6,thickness_mm:2});
    moving.push({x_mm:x,y_mm:0,z_mm:0.3,pole:opp,diameter_mm:6,thickness_mm:2});
    seats.push(
      {body:`f${i}`,host:"base",facing:pole,access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
      {body:`m${i}`,host:"lid",facing:opp,access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
    );
  }
  const t0=performance.now();
  const job={
    ready:true,
    purpose:{
      ready:true,requirements:[],blocked:[],not_checked:[],
      connections:[{
        name:"rail16",between:["base","lid"],by:"magnet",
        layout:{gap_mm:0.3,fixed,moving},
        support_mm:[[-8,-10],[8,-10],[8,10],[-8,10]],
        plane_mm:0,seats,
        demand:{gravity_n:[0,0,5.0],moment_nmm:[0,0],shock_n:0,arm_mm:[0,0,10],moving:["lid"]},
      }],
    },
  };
  resolveConnections(job);
  const dt=performance.now()-t0;
  assert.ok(dt<500,`16-pair mixed-extreme check took ${dt.toFixed(1)} ms`);
  assert.equal(job.ready,false);
  assert.equal(job.purpose.connections[0].response.modes.peel,"fail");
});

test("CAD_SECTIONS.connections documents mixed axial discs and project_3mf requirement for all magnet designs",()=>{
  assert.doesNotMatch(CAD_SECTIONS.connections,/equal axial disc/i);
  assert.match(CAD_SECTIONS.connections,/parallel axial disc/i);
  assert.match(CAD_SECTIONS.connections,/diameters,\s*thicknesses,\s*grades/i);
  assert.match(CAD_SECTIONS.connections,/Every magnetic design[\s\S]*project_3mf\(\)/i);
  assert.match(CAD_SECTIONS.connections,/fit-after methods use no layer pause/i);
});

function makeBinaryStl(){
  const buf=Buffer.alloc(84+50);
  buf.writeUInt32LE(1,80);
  // Single non-degenerate triangle
  buf.writeFloatLE(0,84);buf.writeFloatLE(0,88);buf.writeFloatLE(1,92);
  buf.writeFloatLE(0,96);buf.writeFloatLE(0,100);buf.writeFloatLE(0,104);
  buf.writeFloatLE(10,108);buf.writeFloatLE(0,112);buf.writeFloatLE(0,116);
  buf.writeFloatLE(0,120);buf.writeFloatLE(10,124);buf.writeFloatLE(0,128);
  return buf;
}

test("CadEngine marks all derived STLs and withholds 3MF on failed/incomplete magnet runs, while preserving 0-pause bonded 3MF",async()=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),"mag-engine-test-"));
  const outRoot=path.join(tmp,"out");
  await fs.mkdir(outRoot,{recursive:true});
  const stlBytes=makeBinaryStl();
  const stlSha=createHash("sha256").update(stlBytes).digest("hex");

  const runScenario=async(label,{withProject,ready,connections,declared_magnets})=>{
    const engine=new CadEngine({
      dataDir:path.join(tmp,"data-"+label),
      outputRoots:[outRoot],
      system:{
        platform:"darwin",
        async findExecutable(){return "/usr/bin/true";},
        async run(_cmd,args,opts){
          const reqPath=args.find(a=>typeof a==="string"&&a.endsWith("request.json"));
          if(!reqPath) return {code:0,stdout:"{}",stderr:""};
          const req=JSON.parse(await fs.readFile(reqPath,"utf8"));
          const jobDir=opts?.cwd||path.dirname(reqPath);
          const base=req.name||label;
          if(args.includes("build")){
            await fs.writeFile(path.join(jobDir,`${base}.stl`),stlBytes);
            await fs.writeFile(path.join(jobDir,`${base}.step`),"ISO-10303-21;");
            await fs.writeFile(path.join(jobDir,`${base}.use.stl`),stlBytes);
            if(withProject){
              const partsDir=path.join(jobDir,`${base}.parts`);
              await fs.mkdir(partsDir,{recursive:true});
              await fs.writeFile(path.join(partsDir,"0.stl"),stlBytes);
              await fs.writeFile(path.join(jobDir,`${base}.project.json`),JSON.stringify({
                version:1,
                objects:[{name:"base",plate:1,parts:[{name:"base",stl:0,filament:1}]}],
                materials:["PLA"],
              }));
            }
            return {code:0,stdout:"",stderr:""};
          }
          const partHashes=withProject?{"0.stl":stlSha}:undefined;
          const payload={
            valid:true,
            ready,
            use_stl_sha256:stlSha,
            ...(partHashes?{_part_stl_sha256:partHashes,_part_stls_verified:true}:{}),
            purpose:{
              declared:true,
              ready,
              declared_magnets,
              requirements:[],
              blocked:ready?[]:["magnetic check failed"],
              not_checked:[],
              ...(connections?{connections}:{}),
            },
          };
          return {code:0,stdout:JSON.stringify(payload),stderr:""};
        },
      },
    });
    engine.ensureReady=async()=>({configured:true,ready:true,python:"/usr/bin/true",build123d:"0.13.0",storage:{}});
    engine.status=async()=>({configured:true,ready:true,python:"/usr/bin/true",build123d:"0.13.0",storage:{}});
    const runDir=path.join(outRoot,label);
    await fs.mkdir(runDir,{recursive:true});
    return engine.run({
      name:label,
      script:"def build(): pass",
      output_dir:runDir,
    });
  };

  try{
    // 1. Failed enclosure check (badhead): connections dropped, declared_magnets present -> ALL STLs marked, 3MF withheld
    const badhead=await runScenario("badhead",{
      withProject:true,ready:false,declared_magnets:["a0","b0"],connections:[],
    });
    assert.equal(badhead.ready,false);
    assert.equal(badhead.stl_preview_only,true);
    assert.equal(badhead.three_mf,undefined);
    assert.equal(badhead.three_mf_withheld,true);
    assert.doesNotMatch(badhead.stl_note,/Print the original 3MF/i);
    assert.match(badhead.stl_note,/no printable 3MF was written/i);
    const badheadDir=path.dirname(badhead.stl);
    await assert.rejects(checkInsertPreview(badhead.stl),/Preview only/i);
    await assert.rejects(checkInsertPreview(badhead.use_stl),/Preview only/i);
    await assert.rejects(checkInsertPreview(path.join(badheadDir,"badhead.parts","0.stl")),/Preview only/i);
    await assert.rejects(fs.access(path.join(badheadDir,"badhead.3mf")));

    // 2. Plain bonded design without project_3mf: ready=false, STLs marked, no 3MF, accurate stl_note
    const bondedPlain=await runScenario("bonded_plain",{
      withProject:false,ready:false,declared_magnets:["a0","b0"],connections:[],
    });
    assert.equal(bondedPlain.ready,false);
    assert.equal(bondedPlain.stl_preview_only,true);
    assert.equal(bondedPlain.three_mf,undefined);
    assert.doesNotMatch(bondedPlain.stl_note,/Print the original 3MF/i);
    await assert.rejects(checkInsertPreview(bondedPlain.stl),/Preview only/i);

    // 3. Valid bonded design WITH project_3mf: ready=true, STLs marked, 3MF written with 0 pauses and 2 assembly magnets
    const bondedConn={
      name:"catch",between:["base","lid"],by:"magnet",
      pairs:[["a0","b0"]],
      layout:{
        gap_mm:0.2,
        fixed:[{x_mm:0,y_mm:0,z_mm:0,pole:"N",diameter_mm:8,thickness_mm:3,grade:"N42"}],
        moving:[{x_mm:0,y_mm:0,z_mm:0.2,pole:"S",diameter_mm:8,thickness_mm:3,grade:"N42"}],
      },
      support_mm:[[-10,-10],[10,-10],[10,10],[-10,10]],
      plane_mm:0,
      seats:[
        {body:"a0",host:"base",facing:"N",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3,grade:"N42",centre_mm:[0,0,-1.5]},
        {body:"b0",host:"lid",facing:"S",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3,grade:"N42",centre_mm:[0,0,1.7]},
      ],
      demand:{gravity_n:[0,0,0.5],moment_nmm:[0,0],shock_n:0,arm_mm:[0,0,5],moving:["lid"]},
    };
    const bonded3mf=await runScenario("bonded_3mf",{
      withProject:true,ready:true,declared_magnets:["a0","b0"],connections:[bondedConn],
    });
    assert.equal(bonded3mf.ready,true);
    assert.equal(bonded3mf.stl_preview_only,true);
    assert.ok(bonded3mf.three_mf);
    assert.match(bonded3mf.stl_note,/Print the original 3MF/i);
    const bondedDir=path.dirname(bonded3mf.stl);
    await assert.rejects(checkInsertPreview(bonded3mf.stl),/Preview only/i);
    await assert.rejects(checkInsertPreview(path.join(bondedDir,"bonded_3mf.parts","0.stl")),/Preview only/i);
    const guide=await readInsertProject(bonded3mf.three_mf);
    assert.equal(guide.seats.length,0);
    assert.equal(guide.assembly.length,2);

    // 4. Complete magnet guide but unrelated check failed (ready=false): emit valid guide 3MF as draft
    const draft3mf=await runScenario("draft_3mf",{
      withProject:true,ready:false,declared_magnets:["a0","b0"],connections:[bondedConn],
    });
    assert.equal(draft3mf.ready,false);
    assert.equal(draft3mf.final,false);
    assert.equal(draft3mf.stl_preview_only,true);
    assert.ok(draft3mf.three_mf);
    assert.equal(draft3mf.three_mf_withheld,undefined);
    assert.match(draft3mf.stl_note,/Print the original 3MF/i);
    const draftGuide=await readInsertProject(draft3mf.three_mf);
    assert.equal(draftGuide.seats.length,0);
    assert.equal(draftGuide.assembly.length,2);
  }finally{
    await fs.rm(tmp,{recursive:true,force:true});
  }
});

test("weak magnet reports Closing force falls short instead of Unresolved contact geometry",()=>{
  const job={
    ready:true,
    purpose:{
      ready:true,requirements:[],blocked:[],not_checked:[],
      connections:[{
        name:"weak",between:["base","lid"],by:"magnet",
        layout:{
          gap_mm:3.0,
          fixed:[{x_mm:-15,y_mm:0,z_mm:0,pole:"N",diameter_mm:6,thickness_mm:2},{x_mm:15,y_mm:0,z_mm:0,pole:"S",diameter_mm:6,thickness_mm:2}],
          moving:[{x_mm:-15,y_mm:0,z_mm:3.0,pole:"S",diameter_mm:6,thickness_mm:2},{x_mm:15,y_mm:0,z_mm:3.0,pole:"N",diameter_mm:6,thickness_mm:2}],
        },
        support_mm:[[-20,-10],[20,-10],[20,10],[-20,10]],
        plane_mm:0,
        seats:[
          {body:"a0",host:"base",facing:"N",access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
          {body:"b0",host:"lid",facing:"S",access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
          {body:"a1",host:"base",facing:"S",access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
          {body:"b1",host:"lid",facing:"N",access:"seam",method:"bond",diameter_mm:6,thickness_mm:2},
        ],
        demand:{gravity_n:[0,0,25.0],moment_nmm:[0,0],shock_n:0,arm_mm:[0,0,10],moving:["lid"]},
      }],
    },
  };
  resolveConnections(job);
  assert.equal(job.ready,false);
  const req=job.purpose.requirements.find(r=>r.requirement==="connection weak");
  assert.equal(req.status,"fail");
  assert.match(req.says,/Closing force falls short/i);
  assert.doesNotMatch(req.says,/Unresolved contact geometry/i);
  for(const sc of job.purpose.connections[0].response.scenarios){
    if(sc.reaction_n<=1e-9)assert.equal(sc.edge_mm,undefined);
  }
});

test("small mixed-strength arrays match brute-force worst friction across 500 random joints",async()=>{
  const {arrayPairMatrix}=await import("../dist/cad/coupling.js");
  let s=12345;
  const R=(a,b)=>{s=(s*1103515245+12345)%2147483648;return a+(b-a)*s/2147483648;};
  let pullBad=0,peelMiss=0,peelFalse=0,muLow=0,slipMiss=0;
  for(let it=0;it<500;it++){
    const np=it%3+1;
    const fixed=[],moving=[];
    for(let i=0;i<np;i++){
      const x=(i-(np-1)/2)*30+R(-3,3),y=R(-8,8),d=R(6,12),t=R(2,4),o=it%2?R(0,2.5):0,ang=R(0,6.28);
      fixed.push({x_mm:x,y_mm:y,z_mm:0,pole:i%2?"S":"N",diameter_mm:d,thickness_mm:t});
      moving.push({x_mm:x+o*Math.cos(ang),y_mm:y+o*Math.sin(ang),z_mm:1,pole:i%2?"N":"S",diameter_mm:d,thickness_mm:t});
    }
    const w=R(4,30),h=R(4,15),grav=[R(-3,3),R(-1,1),R(-1,3)],mom=[R(-20,20),R(-20,20),0],mu=0.4;
    const layout={fixed,moving,gap_mm:1,diameter_mm:8,thickness_mm:3};
    const c={name:"m",between:["a","b"],by:"magnet",layout,support_mm:[[-w,-h],[w,-h],[w,h],[-w,h]],plane_mm:0,seats:[],
      demand:{gravity_n:grav,moment_nmm:mom,shock_n:0,arm_mm:[0,0,10],moving:[]},mu,factor:1.5};
    const o={ready:true,purpose:{connections:[c],requirements:[],blocked:[],ready:true,not_checked:[]}};
    resolveConnections(o);
    const r=c.response;
    assert.ok(r);
    const m=arrayPairMatrix(layout);
    let bm=Infinity,bmu=0,bp=Infinity;
    for(let v=0;v<1<<(2*np);v++){
      const F=[0,0,0,0,0];
      for(let i=0;i<np;i++)for(let j=0;j<np;j++){
        const p=m.pairs[i][j],q=m.fixedBr[i][v>>i&1]*m.movingBr[j][v>>(np+j)&1];
        F[0]+=q*p.fx;F[1]+=q*p.fy;F[2]+=q*p.fz;F[3]+=q*p.mx;F[4]+=q*p.my;
      }
      bp=Math.min(bp,-F[2]);
      for(const gs of [1,1.5]){
        const rx=-F[2]-gs*grav[2],mX=gs*mom[0]+F[3],mY=gs*mom[1]+F[4];
        bm=Math.min(bm,w*rx-mY,w*rx+mY,h*rx+mX,h*rx-mX);
        if(rx>1e-9)bmu=Math.max(bmu,Math.hypot(gs*grav[0]+F[0],gs*grav[1]+F[1])/rx);
        else bmu=Infinity;
      }
    }
    if(Math.abs(r.pull_n[0]-bp)>1e-6*Math.abs(bp)+1e-6)pullBad++;
    if(bm<-1e-4&&r.modes.peel!=="fail"&&r.modes.tensile==="pass")peelMiss++;
    if(bm>1e-4&&r.modes.peel==="fail")peelFalse++;
    if(r.modes.tensile==="pass"&&bmu>r.required_mu*(1+1e-6)){
      muLow++;
      if(bmu>mu&&r.modes.slip==="pass")slipMiss++;
    }
  }
  assert.deepEqual({pullBad,peelMiss,peelFalse,muLow,slipMiss},{pullBad:0,peelMiss:0,peelFalse:0,muLow:0,slipMiss:0});
});

test("insert plan retains install_note and floor_retention_mm, enforces net headroom, and gives universal below-rim guidance when omitted",async()=>{
  const {validateSeats,checkAssembly}=await import("../dist/slicer/insert-project.js");
  const {confirmedPlan}=await import("../dist/slicer/insert-check.js");
  const conn={
    name:"catch",between:["base","lid"],by:"magnet",
    install_note:"Bond each disc to the pocket floor with a 7 mm dot of thin transfer tape before resuming.",
    layout:{gap_mm:2.936,diameter_mm:8,thickness_mm:3},
    seats:[
      {body:"a0",host:"base",facing:"N",access:"enclose",method:"enclose",centre_mm:[0,0,-2.968],
        diameter_mm:8,thickness_mm:3,floor_retention_mm:0.132,
        build:{plate:1,object:"base",up:"N",x_mm:50,y_mm:50,floor_mm:26.4,roof_mm:29.8,min_radial_mm:0.2,diameter_mm:8,thickness_mm:3,floor_retention_mm:0.132}},
      {body:"b0",host:"lid",facing:"S",access:"enclose",method:"enclose",centre_mm:[0,0,2.968],
        diameter_mm:8,thickness_mm:3,floor_retention_mm:0.132,
        build:{plate:1,object:"lid",up:"S",x_mm:120,y_mm:50,floor_mm:26.4,roof_mm:29.8,min_radial_mm:0.2,diameter_mm:8,thickness_mm:3,floor_retention_mm:0.132}},
    ],
  };
  const hw=measuredInserts([conn]);
  assert.equal(hw.during.length,2);
  assert.equal(hw.during[0].floor_retention_mm,0.132);
  assert.match(hw.during[0].install_note,/transfer tape/i);

  const built=hw.during.map(s=>({...s,centre_mm:[s.x_mm,s.y_mm,15],size_mm:[40,40,31]}));
  validateSeats(built);
  checkAssembly(built,hw.assembly);

  // Excessive floor_retention_mm that leaves < 0.05 mm headroom must be rejected
  assert.throws(()=>validateSeats([{...built[0],floor_retention_mm:0.38}]),/Invalid insert geometry/i);

  // Plan with declared install_note carries it through verbatim
  const stopWithNote={layer:150,opening_top_mm:29.8,headroom_mm:0.268,items:built.map(({plate:_p,roof_mm:_r,...rest})=>({...rest,clearance_mm:0.268}))};
  const planWith=confirmedPlan(1,[stopWithNote],hw.assembly);
  assert.match(planWith.note,/transfer tape/i);
  assert.match(planWith.note,/0\.132 mm floor retention/i);

  // Plan WITHOUT install_note gives universal actionable below-rim & steel-nozzle guidance without assuming adhesive thickness
  const noNoteItems=stopWithNote.items.map(({install_note:_n,floor_retention_mm:_f,...rest})=>rest);
  const noNoteAsm=hw.assembly.map(({install_note:_n,floor_retention_mm:_f,...rest})=>rest);
  const planDefault=confirmedPlan(1,[{...stopWithNote,items:noNoteItems}],noNoteAsm);
  assert.match(planDefault.note,/below the rim/i);
  assert.match(planDefault.note,/steel nozzle/i);
  assert.doesNotMatch(planDefault.note,/floor retention/i);
});

test("release_mm distinguishes magnetic separation force from companion snap/key deflection and clarifies ready with unverified_capacity",()=>{
  const job={
    ready:true,
    purpose:{
      ready:true,
      requirements:[
        {requirement:"connection Side catches",status:"pass",unverified_capacity:true,says:"snap between base and lid. Connection declared. Capacity needs separate evidence."},
      ],
      blocked:[],
      not_checked:[],
      connections:[
        {
          name:"Seating travel",between:["base","lid"],by:"magnet",
          release_mm:0.28,opening_n:3,factor:1.5,
          layout:{
            gap_mm:2.936,
            fixed:[{x_mm:-40,y_mm:0,z_mm:0,pole:"N",diameter_mm:8,thickness_mm:3},{x_mm:40,y_mm:0,z_mm:0,pole:"S",diameter_mm:8,thickness_mm:3}],
            moving:[{x_mm:-40,y_mm:0,z_mm:2.936,pole:"S",diameter_mm:8,thickness_mm:3},{x_mm:40,y_mm:0,z_mm:2.936,pole:"N",diameter_mm:8,thickness_mm:3}],
          },
          support_mm:[[-50,-20],[50,-20],[50,20],[-50,20]],
          plane_mm:0,
          seats:[
            {body:"a0",host:"base",facing:"N",access:"enclose",method:"enclose",diameter_mm:8,thickness_mm:3,floor_retention_mm:0.132},
            {body:"b0",host:"lid",facing:"S",access:"enclose",method:"enclose",diameter_mm:8,thickness_mm:3,floor_retention_mm:0.132},
            {body:"a1",host:"base",facing:"S",access:"enclose",method:"enclose",diameter_mm:8,thickness_mm:3,floor_retention_mm:0.132},
            {body:"b1",host:"lid",facing:"N",access:"enclose",method:"enclose",diameter_mm:8,thickness_mm:3,floor_retention_mm:0.132},
          ],
          demand:{gravity_n:[0,0,0],moment_nmm:[0,0],shock_n:0,arm_mm:[0,0,10],moving:["lid"]},
        },
        {name:"Side catches",between:["base","lid"],by:"snap"},
      ],
    },
  };
  resolveConnections(job);
  assert.equal(job.ready,true); // Does NOT block arbitrarily
  const resp=job.purpose.connections[0].response;
  assert.ok(resp.release_travel);
  assert.equal(resp.release_travel.distance_mm,0.28);
  assert.ok(resp.release_travel.pull_n[0]>0 && resp.release_travel.pull_n[0]<resp.pull_n[1]);
  const req=job.purpose.requirements.find(r=>r.requirement==="connection Seating travel");
  assert.match(req.says,/0\.28 mm straight separation/i);
  assert.match(req.says,/snap deflection separate/i);
  assert.ok(job.purpose.not_checked.some(s=>/Ready covers checked geometry and modelled loads only/i.test(s)&&/Side catches/i.test(s)));
  assert.ok(job.purpose.not_checked.some(s=>/floor retention/i.test(s)));
});

test("illustrative sensitivity grade preserves full NdFeB envelope, known grade is not second-guessed, and omitted loads avoid false confidence",()=>{
  // Unrelated 2-pair magnetic lid box
  const makeJob=(extra={})=>({
    ready:true,
    purpose:{
      ready:true,requirements:[],blocked:[],not_checked:[],
      connections:[{
        name:"lid_catch",between:["box","lid"],by:"magnet",
        layout:{
          gap_mm:1.6,grade:"N35",
          fixed:[{x_mm:-25,y_mm:0,z_mm:0,pole:"N",diameter_mm:8,thickness_mm:3,grade:"N35"},{x_mm:25,y_mm:0,z_mm:0,pole:"S",diameter_mm:8,thickness_mm:3,grade:"N35"}],
          moving:[{x_mm:-25,y_mm:0,z_mm:1.6,pole:"S",diameter_mm:8,thickness_mm:3,grade:"N35"},{x_mm:25,y_mm:0,z_mm:1.6,pole:"N",diameter_mm:8,thickness_mm:3,grade:"N35"}],
        },
        support_mm:[[-35,-20],[35,-20],[35,20],[-35,20]],
        plane_mm:0,
        seats:[
          {body:"m0",host:"box",facing:"N",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
          {body:"m1",host:"lid",facing:"S",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
          {body:"m2",host:"box",facing:"S",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
          {body:"m3",host:"lid",facing:"N",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
        ],
        demand:{gravity_n:[0,0,0],moment_nmm:[0,0],shock_n:0,arm_mm:[0,0,8],moving:["lid"]},
        ...extra,
      }],
    },
  });

  // 1. Illustrative/sensitivity grade preserves full ungraded NdFeB envelope (1.17-1.48 T)
  const sens=makeJob({grade_basis:"sensitivity",illustrative_grade:"N35"});
  resolveConnections(sens);
  const rs=sens.purpose.connections[0].response;
  assert.equal(rs.basis,"assumed-NdFeB-range");
  assert.ok(rs.pull_n[1]>rs.pull_n[0]*1.5,`expected full Br spread, got ${rs.pull_n}`);
  assert.ok(sens.purpose.not_checked.some(s=>/Illustrative grade N35 treated as sensitivity only/i.test(s)));
  // Omitted opening_n (0 N demand) and release_max_n both surfaced as non-blocking notes
  assert.ok(sens.purpose.not_checked.some(s=>/No opening load declared/i.test(s)));
  assert.ok(sens.purpose.not_checked.some(s=>/No maximum release effort/i.test(s)));

  // 2. Confirmed grade is NOT second-guessed
  const conf=makeJob({opening_n:2,release_max_n:25});
  resolveConnections(conf);
  const rc=conf.purpose.connections[0].response;
  assert.equal(rc.basis,"nominal-grade");
  assert.ok(rc.pull_n[1]<rc.pull_n[0]*1.15);
  assert.ok(!conf.purpose.not_checked.some(s=>/No opening load declared/i.test(s)));
  assert.ok(!conf.purpose.not_checked.some(s=>/No maximum release effort/i.test(s)));
});

test("flush-seating thickness tolerance budget (no arbitrary 0.3 mm cutoff) and companion clip postprocess_note propagate into insert plan",async()=>{
  const {validateSeats,checkAssembly}=await import("../dist/slicer/insert-project.js");
  const {confirmedPlan}=await import("../dist/slicer/insert-check.js");
  // Unrelated enclosure with a companion snap clip requiring sacrificial breakaway bridges
  const conns=[
    {
      name:"enclosure_magnets",between:["tray","cap"],by:"magnet",
      layout:{gap_mm:1.8,diameter_mm:6,thickness_mm:2},
      seats:[
        {body:"p0",host:"tray",facing:"N",access:"enclose",method:"enclose",centre_mm:[0,0,-1.9],
          diameter_mm:6,thickness_mm:2,floor_retention_mm:0.08,thickness_tolerance_mm:0.06,
          build:{plate:1,object:"tray",up:"N",x_mm:40,y_mm:40,floor_mm:10,roof_mm:12.24,min_radial_mm:0.15,diameter_mm:6,thickness_mm:2,floor_retention_mm:0.08,thickness_tolerance_mm:0.06}},
        {body:"p1",host:"cap",facing:"S",access:"enclose",method:"enclose",centre_mm:[0,0,1.9],
          diameter_mm:6,thickness_mm:2,floor_retention_mm:0.08,thickness_tolerance_mm:0.06,
          build:{plate:1,object:"cap",up:"S",x_mm:90,y_mm:40,floor_mm:10,roof_mm:12.24,min_radial_mm:0.15,diameter_mm:6,thickness_mm:2,floor_retention_mm:0.08,thickness_tolerance_mm:0.06}},
      ],
    },
    {
      name:"side_clip",between:["tray","cap"],by:"snap",
      postprocess_note:"Cut the three 0.9 mm sacrificial breakaway bridges on the clip slot before flexing.",
    },
  ];
  const hw=measuredInserts(conns);
  const built=hw.during.map(s=>({...s,centre_mm:[s.x_mm,s.y_mm,8],size_mm:[30,30,16]}));
  // Net headroom = 12.24 - 10 - 2 - 0.08 - 0.06 = 0.10 mm (>= 0.05 mm): passes without arbitrary 0.3 mm cutoff!
  validateSeats(built);
  checkAssembly(built,hw.assembly);
  // Exceeding budget (0.08 + 0.12 -> 0.04 mm < 0.05 mm) is rejected
  assert.throws(()=>validateSeats([{...built[0],thickness_tolerance_mm:0.12}]),/Invalid insert geometry/i);

  const stop={layer:62,opening_top_mm:12.24,headroom_mm:0.1,items:built.map(({plate:_p,roof_mm:_r,...rest})=>({...rest,clearance_mm:0.1}))};
  const plan=confirmedPlan(1,[stop],hw.assembly);
  assert.match(plan.note,/0\.08 mm floor retention, ±0\.06 mm thickness tolerance/i);
  assert.match(plan.note,/Post-processing: side_clip: Cut the three 0\.9 mm sacrificial breakaway bridges/i);

  // Contract guidance mentions sensitivity basis, tolerance budget, and postprocess_note
  assert.match(CAD_SECTIONS.connections,/grade_basis:"sensitivity"/);
  assert.match(CAD_SECTIONS.connections,/thickness_tolerance_mm/);
  assert.match(CAD_SECTIONS.connections,/postprocess_note/);
});

test("wrong-way attraction below 50% warns while retaining noise tolerance, and companion snap/key without release_mm cautions egress",()=>{
  // Unrelated 4-pair sensor housing with symmetric NSSN polarity (reversed attraction < 50% of weak pull) and companion key without release_mm
  const job={
    ready:true,
    purpose:{
      ready:true,requirements:[],blocked:[],not_checked:[],
      connections:[
        {
          name:"housing_lid",between:["housing","cover"],by:"magnet",
          opening_n:2,factor:1.5,release_max_n:40,
          layout:{
            gap_mm:1.8,
            fixed:[
              {x_mm:-35,y_mm:-50,z_mm:0,pole:"N",diameter_mm:8,thickness_mm:3},
              {x_mm:-30,y_mm:50,z_mm:0,pole:"S",diameter_mm:8,thickness_mm:3},
              {x_mm:35,y_mm:-50,z_mm:0,pole:"S",diameter_mm:8,thickness_mm:3},
              {x_mm:30,y_mm:50,z_mm:0,pole:"N",diameter_mm:8,thickness_mm:3},
            ],
            moving:[
              {x_mm:-35,y_mm:-50,z_mm:1.8,pole:"S",diameter_mm:8,thickness_mm:3},
              {x_mm:-30,y_mm:50,z_mm:1.8,pole:"N",diameter_mm:8,thickness_mm:3},
              {x_mm:35,y_mm:-50,z_mm:1.8,pole:"N",diameter_mm:8,thickness_mm:3},
              {x_mm:30,y_mm:50,z_mm:1.8,pole:"S",diameter_mm:8,thickness_mm:3},
            ],
          },
          support_mm:[[-45,-60],[45,-60],[45,60],[-45,60]],
          plane_mm:0,
          seats:[
            {body:"h0",host:"housing",facing:"N",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
            {body:"c0",host:"cover",facing:"S",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
            {body:"h1",host:"housing",facing:"S",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
            {body:"c1",host:"cover",facing:"N",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
            {body:"h2",host:"housing",facing:"S",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
            {body:"c2",host:"cover",facing:"N",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
            {body:"h3",host:"housing",facing:"N",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
            {body:"c3",host:"cover",facing:"S",access:"seam",method:"bond",diameter_mm:8,thickness_mm:3},
          ],
          demand:{gravity_n:[0,0,0],moment_nmm:[0,0],shock_n:0,arm_mm:[0,0,10],moving:["cover"]},
        },
        {name:"side_key",between:["housing","cover"],by:"key"},
      ],
    },
  };
  resolveConnections(job);
  assert.equal(job.ready,true); // Non-blocking cautions only
  const r=job.purpose.connections[0].response;
  assert.ok(r.half_turn_pull_n>0.5 && r.half_turn_pull_n<r.pull_n[0]*0.55,`expected positive sub-50% reversal pull, got ${r.half_turn_pull_n} vs weak ${r.pull_n[0]}`);
  assert.ok(job.purpose.not_checked.some(s=>/Reversed assembly attracts/i.test(s)&&/geometric keying/i.test(s)));
  assert.ok(job.purpose.not_checked.some(s=>/Companion key present without declared release_mm/i.test(s)&&/unmodelled/i.test(s)));
});

test("confirmedPlan surfaces close successive pause layers with operator wait cue without merging real pauses",async()=>{
  const {confirmedPlan}=await import("../dist/slicer/insert-check.js");
  const itemA={object:"bodyA",label:"m0",mate:"m1",joint:"lid",diameter_mm:6,thickness_mm:2,up:"N",x_mm:40,y_mm:40,floor_mm:13.8,clearance_mm:0.2};
  const itemB={object:"bodyB",label:"m1",mate:"m0",joint:"lid",diameter_mm:6,thickness_mm:2,up:"S",x_mm:90,y_mm:40,floor_mm:14.0,clearance_mm:0.2};
  const asm=[
    {label:"m0",mate:"m1",joint:"lid",host:"bodyA",other:"bodyB",diameter_mm:6,thickness_mm:2,position_mm:[0,0,-1],method:"enclose",facing:"N",access:"enclose",plate:1},
    {label:"m1",mate:"m0",joint:"lid",host:"bodyB",other:"bodyA",diameter_mm:6,thickness_mm:2,position_mm:[0,0,1],method:"enclose",facing:"S",access:"enclose",plate:1},
  ];
  const closeStops=[
    {layer:80,opening_top_mm:16.0,headroom_mm:0.2,items:[itemA]},
    {layer:81,opening_top_mm:16.2,headroom_mm:0.2,items:[itemB]},
  ];
  const planClose=confirmedPlan(1,closeStops,asm);
  assert.equal(planClose.stops.length,2); // Never merges real pauses
  assert.match(planClose.steps[0].detail,/Closely spaced pauses at layers 80 & 81/i);
  assert.match(planClose.steps[0].detail,/align pocket roofs to one height/i);
  assert.match(planClose.steps[1].detail,/Close follow-up pause at layer 81 \(1 layer later/i);
  assert.match(planClose.steps[2].detail,/Follows close pause at layer 80/i);

  // Widely separated stops do NOT emit the close-pause cue
  const farStops=[
    {layer:40,opening_top_mm:8.0,headroom_mm:0.2,items:[itemA]},
    {layer:120,opening_top_mm:24.0,headroom_mm:0.2,items:[itemB]},
  ];
  const planFar=confirmedPlan(1,farStops,asm);
  assert.doesNotMatch(planFar.note,/Closely spaced pauses/i);
});

test("multi-connection postprocess_notes preserve every participating connection without 200-char truncation while accepting legacy postprocess_note",async()=>{
  const {checkAssembly}=await import("../dist/slicer/insert-project.js");
  const {confirmedPlan}=await import("../dist/slicer/insert-check.js");
  // Independent 3-connection fixture whose combined notes exceed 300 chars
  const conns=[
    {
      name:"lid_magnets",between:["tray","lid"],by:"magnet",
      postprocess_note:"Squeeze both side paddles inward to clear the retaining shoulders, lift straight up by 10 mm, then pivot away.",
      layout:{gap_mm:1.8,diameter_mm:6,thickness_mm:2},
      seats:[
        {body:"a0",host:"tray",facing:"N",access:"seam",method:"bond",centre_mm:[-20,0,-1.9],diameter_mm:6,thickness_mm:2},
        {body:"b0",host:"lid",facing:"S",access:"seam",method:"bond",centre_mm:[-20,0,1.9],diameter_mm:6,thickness_mm:2},
      ],
    },
    {
      name:"side_paddles",between:["tray","lid"],by:"snap",
      postprocess_note:"Trim the two 0.8 mm sacrificial breakaway bridges on each paddle slot before first actuation.",
    },
    {
      name:"alignment_pins",between:["tray","lid"],by:"key",
      postprocess_note:"Deburr the tapered lead-in edges on both rear alignment pins so the lid seats flush.",
    },
  ];
  const hw=measuredInserts(conns);
  checkAssembly([],hw.assembly);
  assert.equal(hw.assembly[0].postprocess_notes.length,3);
  const plan=confirmedPlan(1,[],hw.assembly);
  const detail=plan.steps.at(-1).detail;
  assert.match(detail,/Post-processing: lid_magnets: Squeeze both side paddles inward[\s\S]*pivot away\./);
  assert.match(detail,/Post-processing: side_paddles: Trim the two 0\.8 mm sacrificial breakaway bridges[\s\S]*first actuation\./);
  assert.match(detail,/Post-processing: alignment_pins: Deburr the tapered lead-in edges[\s\S]*seats flush\./);
  // Each connection note sits on its own line (readable per-connection boundary)
  assert.equal(detail.split("\n").filter(l=>l.startsWith("Post-processing: ")).length,3);

  // Legacy single-string postprocess_note plans still validate and hydrate cleanly
  const legacyAsm=hw.assembly.map(({postprocess_notes:_n,...rest})=>({...rest,postprocess_note:"Legacy note preserved verbatim."}));
  checkAssembly([],legacyAsm);
  const legacyPlan=confirmedPlan(1,[],legacyAsm);
  assert.match(legacyPlan.note,/Post-processing: Legacy note preserved verbatim\./);

  // Reject malformed postprocess_notes (empty array or control chars)
  assert.throws(()=>checkAssembly([],hw.assembly.map(s=>({...s,postprocess_notes:[]}))),/Incomplete assembly/i);
  assert.throws(()=>checkAssembly([],hw.assembly.map(s=>({...s,postprocess_notes:["bad\u0007note"]}))),/Incomplete assembly/i);
});

test("a magnetic seat with adequate straight friction can still rotate under an eccentric load",()=>{
  const job=mz=>({ready:true,purpose:{ready:true,blocked:[],requirements:[],not_checked:[],connections:[{
    name:"disc",by:"magnet",between:["fixed","moving"],seats:[],mu:.4,
    layout:{gap_mm:.3,diameter_mm:6,thickness_mm:2,br_t:1.3,fixed:[{x_mm:0,y_mm:0,pole:"N"}]},
    support_mm:[[-5,-5],[5,-5],[5,5],[-5,5]],
    demand:{gravity_n:[0,1,0],moment_nmm:[0,0,mz],shock_n:0,arm_mm:[mz,0,0],moving:["moving"]},
  }]}});
  const centred=job(0);resolveConnections(centred);
  assert.equal(centred.ready,true);
  for(const moment of [-80,80]){
    const turn=job(moment);resolveConnections(turn);
    const r=turn.purpose.connections[0].response;
    assert.equal(turn.ready,false);
    assert.ok(r.required_mu>=Math.abs(moment)/(Math.sqrt(50)*r.pull_n[1])-1e-9);
    assert.equal(r.modes.slip,"fail");
    assert.match(r.issues.join(" "),/twist|rotat/i);
  }
});

test("offset pairs can exceed the hand release target between the installed and lifted poses",()=>{
  const layout={gap_mm:1,diameter_mm:6,thickness_mm:2,br_t:1.3,
    fixed:[-12,12].map(x_mm=>({x_mm,y_mm:0,pole:"N"})),moving:[-16.5,16.5].map(x_mm=>({x_mm,y_mm:0,pole:"S"}))};
  const row={name:"offset release",by:"magnet",between:["fixed","moving"],seats:[],mu:.4,release_max_n:.2,release_mm:8,layout,
    support_mm:[[-22,-5],[22,-5],[22,5],[-22,5]],
    demand:{gravity_n:[0,0,0],moment_nmm:[0,0,0],shock_n:0,arm_mm:[0,0,0],moving:["moving"]}};
  const job={ready:true,purpose:{ready:true,blocked:[],requirements:[],not_checked:[],connections:[row]}};
  resolveConnections(job);
  assert.ok(row.response.pull_n[1]<.2&&row.response.release_travel.pull_n[1]<.2);
  const inner=coupling({...layout,gap_mm:3}).pull_n[1];
  assert.ok(inner>.35);
  assert.equal(job.ready,false);
  assert.match(row.response.issues.join(" "),/withdrawal|release effort/i);
  assert.ok(row.response.release_travel.sampled_peak_pull_n>=inner-1e-8);
  assert.ok(row.response.release_travel.at_mm>0&&row.response.release_travel.at_mm<8);
  assert.match(row.response.notes.join(" "),/sampled/i);
  const bare=coupling({...layout,path:[{lift_mm:2},{lift_mm:8}],release_max_n:.2});
  assert.ok(bare.sampled_peaks.pull_n>.35);
  assert.match(bare.limits.join(" "),/release.*sampled|sampled.*release/i);
});

test("independent support of the installed part does not eliminate gravitational effort when lifting it free",()=>{
  const row={name:"lift",by:"magnet",between:["fixed","moving"],seats:[],mu:.4,release_mm:4,
    layout:{gap_mm:.5,diameter_mm:6,thickness_mm:2,br_t:1.3,fixed:[{x_mm:0,y_mm:0,pole:"N"}]},
    support_mm:[[-5,-5],[5,-5],[5,5],[-5,5]],
    demand:{gravity_n:[0,0,0],withdrawal_gravity_n:-2,bearing:"separate mount",moment_nmm:[0,0,0],shock_n:0,arm_mm:[0,0,0],moving:["moving"]}};
  row.release_max_n=coupling(row.layout).pull_n[1]+1;
  const job={ready:true,purpose:{ready:true,blocked:[],requirements:[],not_checked:[],connections:[row]}};
  resolveConnections(job);
  assert.equal(job.ready,false);
  assert.ok(row.response.release_travel.sampled_effort_n>row.release_max_n);
});

test("a centred shear can twist a magnetic joint whose pressure is concentrated near a corner",()=>{
  const run=(x,mu=.3,shift=0)=>{
    const layout={gap_mm:.4,diameter_mm:6,thickness_mm:2,br_t:1.3,fixed:[{x_mm:x-shift,y_mm:x-shift,pole:"N"}]};
    const P=coupling(layout).seat.pull_n;
    // Closing load at (x,x), gravity through the origin. No yaw about the origin.
    const joint={name:"corner",by:"magnet",between:["a","b"],layout,seats:[],mu,
      support_mm:[[-10,-10],[10,-10],[10,10],[-10,10]].map(p=>p.map(v=>v-shift)),
      demand:{gravity_n:[0,.128*P,.36*P],moment_nmm:[-.36*P*shift,.36*P*shift,-.128*P*shift],
        shock_n:0,arm_mm:[-shift,-shift,0],moving:["b"]}};
    const job={ready:true,purpose:{ready:true,requirements:[],blocked:[],not_checked:[],connections:[joint]}};
    resolveConnections(job);
    return joint.response;
  };
  assert.equal(run(0).modes.slip,"pass");
  for(const sign of [-1,1]){
    const r=run(sign*6);
    assert.equal(r.modes.peel,"pass");
    // p = (6/.64,6/.64). Variance of the pressure points about p is
    // at most 200 - |p|². Cancelling residual twist costs extra shear.
    const p=6/.64;
    const bound=.2*Math.sqrt(1+p*p/(200-2*p*p));
    assert.ok(r.required_mu>=bound-1e-10,r.required_mu+" < "+bound);
    assert.equal(r.modes.slip,"fail");
    // The STEP inspector uses the magnet centre as its origin. Moving
    // the reporting datum leaves the physical pressure distribution intact.
    const local=run(sign*6,.3,sign*6);
    assert.ok(Math.abs(local.required_mu-r.required_mu)<1e-10,JSON.stringify(local));
    assert.equal(local.modes.slip,"fail");
    assert.equal(run(sign*6,.8).modes.slip,"not_modelled");
  }
  assert.equal(run(0,.2).modes.slip,"fail","incipient slip has no positive margin");
  assert.equal(run(6.4,.8).modes.peel,"fail","resultant at the corner has no tipping margin");
});

test("known feasible traction distributions never require more friction than their most loaded corner",()=>{
  const layout={gap_mm:.5,diameter_mm:6,thickness_mm:2,br_t:1.3,fixed:[{x_mm:0,y_mm:0,pole:"N"}]};
  const pull=coupling(layout).seat.pull_n;
  const support_mm=[[-10,-7],[10,-7],[10,7],[-10,7]];
  let seed=76319;
  const sample=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/2**32);
  for(let trial=0;trial<128;trial++){
    // Construct admissible contact forces directly. The opposite wrench
    // on the part balances those four reactions and a centred magnetic pull.
    const weights=support_mm.map(()=>.01+sample()**3);
    const total=weights.reduce((a,b)=>a+b);
    let x=0,y=0,tx=0,ty=0,yaw=0,mu=0;
    support_mm.forEach(([px,py],i)=>{
      const N=pull*weights[i]/total,angle=sample()*2*Math.PI,t=.7*sample();
      const sx=N*t*Math.cos(angle),sy=N*t*Math.sin(angle);
      x+=sx; y+=sy; tx-=py*N; ty+=px*N; yaw+=px*sy-py*sx;
      mu=Math.max(mu,t);
    });
    const joint={name:"pad",by:"magnet",between:["a","b"],layout,seats:[],support_mm,mu:mu+.001,
      demand:{gravity_n:[x,y,0],moment_nmm:[tx,ty,yaw],shock_n:0,arm_mm:[0,0,0],moving:["b"]}};
    const job={ready:true,purpose:{ready:true,requirements:[],blocked:[],not_checked:[],connections:[joint]}};
    resolveConnections(job);
    const r=joint.response;
    assert.ok(r.required_mu<=mu+1e-10,JSON.stringify({trial,mu,required:r.required_mu}));
    assert.equal(r.modes.peel,"pass");
    assert.notEqual(r.modes.slip,"fail");
  }
});
