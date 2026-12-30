import test from "node:test";
import assert from "node:assert/strict";
import {execFile,spawnSync} from "node:child_process";
import {promisify} from "node:util";
import path from "node:path";
import {fileURLToPath} from "node:url";

const py=process.env.CAD_PYTHON ?? (process.env.CAD_E2E_DATA_DIR && path.join(process.env.CAD_E2E_DATA_DIR,"runtime","bin","python"));
const available=py && spawnSync(py,["-I","-c","import build123d"],{timeout:60000}).status===0;
test("hold and directional capture use different geometric tests on the in-use STEP solids",{
  skip:available?false:"Set CAD_PYTHON to the pinned CAD runtime",timeout:120000
},async()=>{
  const {stdout}=await promisify(execFile)(py,["-B","-I",fileURLToPath(new URL("cad_capture_check.py",import.meta.url))],{timeout:95000});
  assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)),{
    tube:"YYYY--", tray:"YYYY-Y", keeper:"YYYYYY", "too short":"------", "small return":"-",
    "pin free":"YYYY--", "pin stop":"YYYYYY","side preload is not a stop":"-",
    oblique:"-Y", unreachable:"-",closed:"pass",open:"fail"
  });
});

test("straight release catches a thin shoulder between the old five poses and preserves the withdrawal weight",{
  skip:available?false:"Set CAD_PYTHON to the pinned CAD runtime",timeout:60000
},async()=>{
  const dir=fileURLToPath(new URL("../src/cad/",import.meta.url));
  const script=`
import sys,numpy as np
sys.path.insert(0,sys.argv[1])
from build123d import Box,Pos,Rot
from connections import _release,_loading
from purpose import _body
z=np.array([0.,0.,1.])
floor=Pos(0,0,-.5)*Box(10,10,1)
plate=Pos(0,0,.04)*Box(3,3,.08)
lip=Pos(-1.5,0,1.2)*Box(6,2,.08)
try:
    _release(floor+lip,plate,[],[],z,10.)
except ValueError as e:
    assert 'collide' in str(e), str(e)
else:
    raise AssertionError('a lip at 1.2 mm was missed')
r=_release(floor,plate,[],[],z,10.)
assert r['end_gap_mm']>9.99 and r['sampled_only'] is False
weights=lambda _:[('load',1000.,np.array([0.,0.,2.]))]
d=_loading(0,1,{},[{'name':'fixed'},{'name':'plate'}],[],weights,({1},False,True),z,np.zeros(3),0.)
assert d['gravity_n']==[0,0,0] and abs(d['withdrawal_gravity_n']+9.80665)<1e-6
for deg in (0,30):
    bodies=[_body('fixed',Rot(0,deg,0)*floor),_body('moving',Rot(0,deg,0)*plate)]
    d=_loading(0,1,{},bodies,[],weights,({1},True,False),np.array([0.,1.,0.]),np.zeros(3),0.)
    assert (d['bearing']=='printed shoulder')==(deg==0),d
`;
  await promisify(execFile)(py,["-B","-I","-c",script,dir],{timeout:55000});
});
