import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync, rmSync, writeFileSync, readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const cad=fileURLToPath(new URL("../src/cad/",import.meta.url));
const data=process.env.CAD_E2E_DATA_DIR;
const python=process.env.CAD_PYTHON||(data&&join(data,"runtime/bin/python"));
const runtime={skip:!python&&"provide the CAD runtime",timeout:180000};
function root(t) {
  const dir=mkdtempSync(join(tmpdir(),"installed-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function run(args){
  const p=spawnSync(python,["-I","-B",...args],{timeout:150000,encoding:"utf8"});
  assert.equal(p.status,0,p.stderr||String(p.error));
  return p.stdout;
}
const code=(dir,text)=>run(["-c","import sys;sys.path.insert(0,sys.argv[1])\nfrom pathlib import Path\nd=Path(sys.argv[2])\n"+text,cad,dir]);
const digest=p=>createHash("sha256").update(readFileSync(p)).digest("hex");

test("new CAD passes preserve the shown inlay, the held object’s position and the original print after turning it over",runtime,t=>{
  const dir=root(t);
  writeFileSync(join(dir,"design.py"),`from build123d import Box, Compound, Cylinder, Pos, Rot
P={"depth":0.4}
PURPOSE={"for":"a stand to support a bar","modelled_on":"bookend stand","holds":[{"body":"bar","mass_g":120}],"mounts":[{"body":"desk","by":"rests"}]}
def pieces():
    inlay=Pos(0,0,4-P["depth"]/2)*Cylinder(4,P["depth"])
    return [Box(40,40,8)-inlay,inlay]
def build():
    p=project_3mf()
    for s,n,f in zip(pieces(),("stand","badge"),(1,2)):
        p.add_part(Pos(0,0,4)*Rot(180,0,0)*s,name=n,filament=f,object="Stand")
    return p
def use():
    bar=Pos(0,0,10)*Box(40,40,12)
    bar.label="held:bar"
    world=Pos(0,0,-14)*Box(300,300,20)
    world.label="world:desk"
    return Compound(children=pieces()+[bar,world])
`);
  writeFileSync(join(dir,"p.json"),"{}");
  const request=join(dir,"request.json");
  writeFileSync(request,JSON.stringify({output:dir,name:"m",mode:"solid",role:"design",script:join(dir,"design.py"),parameters:join(dir,"p.json")}));
  const worker=join(cad,"worker.py");
  run([worker,"build",request]);
  const print=digest(join(dir,"m.stl"));
  const a=JSON.parse(run([worker,"inspect",request]));
  assert.ok(a.ready,JSON.stringify(a.purpose?.blocked));
  assert.equal(digest(join(dir,"m.stl")),print);
  assert.equal(a.use_stl_sha256,digest(join(dir,"m.use.stl")));
  assert.equal(a.use_subjects.length,1);
  assert.deepEqual(a.use_groups.map(q=>q.filament).sort(),[1,2]);
  let first=84;
  const mesh=readFileSync(join(dir,"m.use.stl"));
  for(const {filament,triangles} of a.use_groups) {
    const z=[];
    for(let i=0;i<triangles;i++,first+=50)
      for(const off of [20,32,44])z.push(mesh.readFloatLE(first+off));
    assert.ok(Math.min(...z)>=-4.001&&Math.max(...z)<=4.001,"payload and workspace excluded");
    if(filament===2)assert.ok(Math.min(...z)>3.59&&Math.max(...z)>=3.99,"inlay stayed on the top face");
  }
  assert.equal(first,mesh.length);
});

test("legacy STEP recovery retains holes, rejects a same-volume substitution and never imports a script",runtime,t=>{
  const dir=root(t);
  const notes=JSON.parse(code(dir,String.raw`
from build123d import Box,Compound,Cylinder,Pos,Rot,export_step
from purpose import _mesh
from assembly import installed
import json,numpy as np,trimesh
from geometry import fast_closest_distance
body=Box(40,40,8)-Pos(12,12,0)*Cylinder(4,8)-Pos(-12,-12,0)*Cylinder(4,8)
bar=Pos(0,0,10)*Box(18,30,12);bar.label='held:bar'
twin=Pos(11,0,10)*Box(2,20,5);twin.label='held:bar'
desk=Pos(0,0,-14)*Box(100,100,20);desk.label='world:desk'
export_step(Compound(children=[body,bar,twin,desk]),str(d/'saved.use.step'))
_mesh(Rot(180,0,0)*body).export(d/'plate.stl')
(d/'saved.py').write_text("raise RuntimeError('must not run')")
r=installed(d/'saved.use.step',d/'plate.stl',d/'display.stl')
seen=trimesh.load_mesh(d/'display.stl')
sample=trimesh.sample.sample_surface(seen,4000,seed=5)[0]
assert fast_closest_distance(_mesh(body),sample).max()<.001
wrong=trimesh.creation.box([10,10,body.volume/100])
wrong.export(d/'other.stl')
try:
    installed(d/'saved.use.step',d/'other.stl',d/'fake.stl')
except ValueError:
    assert not (d/'fake.stl').exists()
else:raise AssertionError("accepted unrelated solid of the same volume")
print(json.dumps(r))
`));
  assert.equal(notes.use_subjects.length,2,"repeated names do not discard a subject");
  assert.equal(notes.use_stl_sha256,digest(join(dir,"display.stl")));
  assert.deepEqual(notes.use_groups,[],"a bare STL must not override a known spool with filament zero");
  assert.ok(notes.use_colour_unavailable);
});

test("equal objects need reliable labels and an internal colour cannot double a fused volume",runtime,t=>{
  code(root(t),String.raw`
from assembly import _separate_parts,_union
import trimesh
a=trimesh.creation.box([30,30,5])
b=a.copy().apply_translation([0,80,1])
pair=[("white",[(a,1,"White")]),("black",[(b,2,"Black")])]
assert [q[1] for q in _separate_parts([("Black",a),("White",b)],pair)]==[2,1]
assert [q[1] for q in _separate_parts([("",a),("",b)],pair)]==[0,0]
hidden=trimesh.creation.box([20,20,3])
assert abs(_union([a,hidden]).volume-a.volume)<1e-6
assert _separate_parts([('one',a)],[('one',[(a,1,'outer'),(hidden,2,'inner')])])[0][1]==0
`);
});

test("cad_view yields a separate digest-bound installed surface from a real 3MF",runtime,async t=>{
  const {CadEngine}=await import("../dist/cad-engine.js");
  const dir=root(t);
  code(dir,String.raw`
from build123d import Box,Compound,Pos,export_step
import trimesh,zipfile
body=Pos(-18,0,0)*Box(30,16,4)
bar=Pos(-18,0,6)*Box(12,9,8);bar.label='held:mug'
export_step(Compound(children=[body,bar]),str(d/'saved.use.step'))
m=trimesh.creation.box([30,16,4])
vertices=''.join('<vertex x="%s" y="%s" z="%s"/>'%tuple(p) for p in m.vertices)
faces=''.join('<triangle v1="%d" v2="%d" v3="%d"/>'%tuple(p) for p in m.faces)
with zipfile.ZipFile(d/'layout.3mf','w') as z:
    z.writestr('3D/3dmodel.model','<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object type="model" id="1"><mesh><vertices>'+vertices+'</vertices><triangles>'+faces+'</triangles></mesh></object></resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 200 50 2" /></build></model>')
`);
  const args={model:join(dir,"saved.use.step"),compare:join(dir,"layout.3mf"),assembly_preview:true,output_dir:dir,views:["front"]};
  const before=digest(args.compare);
  // CI's pinned Python exercises the same worker even on hosts without
  // an installed CAD sandbox. Also verify confinement and host publication
  // when an installed engine is supplied.
  const request=join(dir,"view-request.json");
  writeFileSync(request,JSON.stringify({output:dir,model:args.model,model_name:"saved.use.step",compare:args.compare,
    compare_name:"layout.3mf",assembly_preview:true}));
  const worker=JSON.parse(run([join(cad,"worker.py"),"view",request]));
  assert.equal(digest(join(dir,"use.stl")),worker.use_stl_sha256);
  assert.deepEqual(worker.model.bounds_mm,[[-33,-8,-2],[-3,8,2]]);
  assert.equal(digest(args.compare),before);
  if(!data)return;
  const engine=new CadEngine({dataDir:data,outputRoots:[dir]});
  const {receipt:r}=await engine.view(args);
  assert.deepEqual(r.model.bounds_mm,[[-33,-8,-2],[-3,8,2]]);
  assert.equal(digest(r.use_stl),r.use_stl_sha256);
  assert.equal(digest(args.compare),before);
  assert.ok(r.use_subjects.length===1&&r.use_groups.length===1);
  await assert.rejects(engine.view({...args,compare:undefined}),/assembly|assembled/i);
});

test("legacy STL placements are rigid, complete and independent of an unrelated print layout",runtime,async t=>{
  const dir=root(t);
  code(dir,`
import trimesh
parts = [trimesh.creation.box([12,4,3]).apply_translation([62,30,1.5]),
         trimesh.creation.box([5,2,2]).apply_translation([118,1,1])]
trimesh.util.concatenate(parts).export(d / 'pair.stl')
`);
  const model=join(dir,'pair.stl'),hash=digest(model);
  const request=join(dir,"request.json");
  const runView=moves=>{
    writeFileSync(request,JSON.stringify({model,model_name:"pair.stl",component_poses:moves,output:dir}));
    return JSON.parse(run([join(cad,"worker.py"),"view",request]));
  };
  const before=runView([]);
  assert.equal(before.source_sha256,hash);
  assert.deepEqual(before.components.map(p=>p.faces),[12,12]);
  const moves=[{translationMm:[-62,-30,-1.5],rotationDeg:[0,0,0]},
    {translationMm:[1,-118,1.5],rotationDeg:[0,0,90]}];
  const built=runView(moves);
  assert.equal(built.use_stl_sha256,digest(join(dir,'use.stl')));
  assert.equal(digest(model),hash);
  assert.deepEqual(built.model.bounds_mm,[[-6,-2.5,-1.5],[6,2.5,3.5]]);
  assert.equal(built.model.triangles,24);
  code(dir,`
from assembly import place_components
import numpy as np,trimesh
many=trimesh.util.concatenate([trimesh.creation.box().apply_translation([3*i,0,0]) for i in range(33)])
many.export(d/'cluster.stl')
info=place_components(d/'cluster.stl',[],d/'unplaced.stl')
assert info['component_count']==33 and info['component_limit']==32 and not info['components']
assert not (d/'unplaced.stl').exists()
s=trimesh.load_mesh(d/'pair.stl',process=False)
a=trimesh.load_mesh(d/'use.stl',process=False)
assert np.allclose(s.area_faces,a.area_faces)
assert np.allclose(a.triangles[:12],s.triangles[:12]-[62,30,1.5])
assert np.allclose(a.triangles[12:],s.triangles[12:][:,:,[1,0,2]]*[-1,1,1]+[1,-118,1.5])
for bad in [[dict(translationMm=[0,0,0],rotationDeg=[0,0,0])],
            [dict(translationMm=[0,0,np.nan],rotationDeg=[0,0,0])]*2]:
    try: place_components(d/'pair.stl',bad,d/'broken.stl')
    except ValueError: pass
    else: raise AssertionError('Missing or invalid poses were used')
    assert not (d/'broken.stl').exists()
`);
  if(data){
    const {CadEngine}=await import('../dist/cad-engine.js');
    const engine=new CadEngine({dataDir:data,outputRoots:[dir]});
    const r=await engine.view({model,component_poses:moves,output_dir:dir});
    assert.equal(digest(r.receipt.use_stl),built.use_stl_sha256);
    await assert.rejects(engine.view({model,component_poses:[{...moves[0],scale:.5}],output_dir:dir}));
    await assert.rejects(engine.view({model,component_poses:moves.slice(0,1),output_dir:dir}));
    assert.equal(digest(model),hash);
  }
});

test("display support is a measured tilted plane, not the designer's subject box",runtime,t=>{
  code(root(t),`
import trimesh, numpy as np
from scan_measure import preview_support
# A narrow stepped specimen atop a large round disk, measured in a
# separate coordinate frame. An ordinary box and square foot stay intact.
profile=[[0,-5],[54,-5],[54,0],[11,0],[11,45],[0,45]]
a=trimesh.creation.revolve(profile,sections=80)
turn=trimesh.transformations.euler_matrix(.026,-.02,.6)
a.apply_transform(turn)
a.apply_translation([26,8,133])
s=preview_support(a,dict(meters_per_unit=.001,up_axis='z'))
assert s and np.allclose(s['normal'],turn[:3,2],atol=1e-5),s
assert np.isclose(s['above_mm'],np.dot([26,8,133],s['normal'])+.5,atol=1e-5)
assert len(s['boundary'])==16
source=a.copy()
source.vertices = np.asarray(source.vertices)[:,[0,2,1]]*[.001,.001,-.001]
q=preview_support(source,dict(meters_per_unit=1,up_axis='y'))
assert q and np.allclose(q['boundary'],s['boundary'],atol=1e-4)
for plain in [trimesh.creation.box([6,25,14]),trimesh.creation.cylinder(12,height=14),
              trimesh.creation.revolve(profile,sections=4)]:
    assert preview_support(plain,dict(meters_per_unit=.001,up_axis='z')) is None
`);
});

test("a warped turntable edge can be excluded without trimming a real step, rim or overhang", runtime, t=>{
  code(root(t),`
import numpy as np, trimesh
from scan_measure import _preview_boundary
base=trimesh.creation.box([33,20,61]).apply_translation([0,0,31])
# A curling, upward-facing sheet meeting the side of the box.
sheet=trimesh.Trimesh(vertices=[[16.5,-4,4],[47,-4,1],[47,4,1],[16.5,4,4]],
  faces=[[0,1,2],[0,2,3]],process=False)
def extent(*items):
    mesh=trimesh.util.concatenate([base,*items])
    v=np.asarray(mesh.vertices)
    return _preview_boundary(v,mesh.faces,mesh.area_faces,mesh.face_normals,
                            np.array([0.,0.,1.]),v[:,2],np.ones(len(v),bool))[0][2]
assert 16.5 <= extent(sheet) < 18
foot=trimesh.creation.box([36,8,2]).apply_translation([34,0,2])
assert 52 < extent(foot) < 53
under=sheet.copy()
under.invert()
assert 47 < extent(under) < 48
assert 47 < extent(sheet.copy().apply_translation([0,0,20])) < 48
assert 47 < extent(sheet.copy().apply_scale([1,12,1])) < 48
`);
});


test("a cavity travels with its enclosing material, while a captive body and a part in a through-hole stay separate",runtime,t=>{
  const dir=root(t);
  code(dir,`
from assembly import place_components
import numpy as np, trimesh
def box(lengths, at, inside=False):
    shell=trimesh.creation.box(lengths).apply_translation(at)
    if inside: shell.invert()
    return shell

def inspect(name,parts,poses=None):
    source=d/(name+'.stl')
    trimesh.util.concatenate(parts).export(source)
    raw=source.read_bytes()
    report=place_components(source,poses,d/(name+'.display.stl'))
    assert raw==source.read_bytes()
    return [row['faces'] for row in report['components']]

skin=box([40,40,20],[0,0,0])
void=box([10,10,3],[1,2,3],True)
assert inspect('sealed',[skin,void])==[24]
bead=box([1,1,1],[2,2,3])
second=box([6,8,2],[-10,0,0],True)
poses=[dict(translationMm=p,rotationDeg=[0,0,0]) for p in [[4,1.5,6],[-7,2,0]]]
assert inspect('loose',[void,bead,skin,second],poses)==[36,12]
def triangles(name):return trimesh.load_mesh(d/name,process=False).triangles
before,after=triangles('loose.stl'),triangles('loose.display.stl')
assert np.allclose((after-before)[np.r_[0:12,24:48]],[4,1.5,6])
assert np.allclose((after-before)[12:24],[-7,2,0])
# Negative winding plus a contained bounding box is insufficient.
ring=trimesh.creation.annulus(r_min=6,r_max=20,height=9,sections=24)
pin=box([2,2,5],[0,0,0],True)
assert inspect('hole',[ring,pin])==[len(ring.faces),12]
# Triangles from the loose part must survive even in a reversed STL.
reversed_skin=skin.copy()
reversed_skin.invert()
reversed_void=void.copy()
reversed_void.invert()
assert inspect('reversed',[reversed_skin,reversed_void])==[24]
assert inspect('standalone',[skin,box([3,6,8],[34,0,0],True)])==[12,12]
`);
});
