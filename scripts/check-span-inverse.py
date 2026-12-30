"""Optional independent numerical check of the Material Lab inverse problem.

Run with Python 3.10+, SciPy/HiGHS and a built MCP. Synthetic tests only.
No printer access, user files or local measurements.
"""
import pathlib
import json, random, subprocess, numpy as np
from scipy.optimize import linprog
from collections import Counter
rng=random.Random(9448)
cases=[]
for n in range(240):
  l=sorted(rng.sample(range(32,145),rng.randint(4,6)))
  err=[rng.uniform(.001,.1),rng.uniform(.001,.03),10**rng.uniform(-5,-1.95)]
  force=1.0
  EI=10**rng.uniform(4.5,5.9)
  shear=10**rng.uniform(2.1,4.5)
  offset=rng.uniform(.003,.04)
  calc=lambda x:x**3/(48*EI)+x/(4*shear)+offset
  vals=[(*[x,force],max(.001,calc(x)+err[2]*rng.uniform(-.9,.9))) for x in l for _ in range(2)]
  if n%7==0:
    ix=rng.choice(list(range(1,len(l)-1)))*2
    for i in [ix,ix+1]:
      a,b,c=vals[i];vals[i]=(a,b,c*1.55)
  cases.append(dict(rows=vals,errors=err,shared=bool(n%2),truth=[EI,shear]))
# Vary the true force independently at each span, holding its display at 1 N.
# Every finite range must enclose the true stiffness, even with opposite errors.
for mask in range(16):
  for eD in [.00001,.0001,.0005,.001]:
    rows=[]
    for j,L in enumerate([40,64,96,128]):
      F=1.02 if mask>>j&1 else .98
      d=F*(L**3/(48*60000)+L/(4*150)+.01)
      rows.extend([(L,1,d)]*2)
    cases.append(dict(rows=rows,errors=[.01,.02,eD],shared=False,truth=[60000,150]))
cmd="""
import fs from 'node:fs';
import {cadMaterials} from './dist/cad/materials.js';
const data=JSON.parse(fs.readFileSync(0));
for(const r of data){
  const setup={thicknessMm:'3.2',loadUnit:'N',loadHistory:r.shared?'Same dead weight':'Reset each time',maxErrors:r.errors.map(e=>e.toFixed(12)).join(' ')};
  const readings=r.rows.map(row=>row.map(v=>v.toFixed(12)).join(" ")).join("\\n");
  const {observation:o}=await cadMaterials({lab:{action:"observe",test:"section",setup,readings}});
  console.log(JSON.stringify([o.metrics.filter(m=>m.quantity.includes("inverse mid-compliance")).map(m=>[m.quantity.split(" ")[0],m.min,m.max]),o.summary.includes("No common")]));
}
"""
text=subprocess.check_output(['node','--input-type=module','-e',cmd],text=True,input=json.dumps(cases),cwd=pathlib.Path(__file__).resolve().parents[1])
counts=Counter()
worst=0
for i,(case,out) in enumerate(zip(cases,map(json.loads,text.splitlines()),strict=True)):
  rows=case['rows'];eL,eF,eD=[round(x,12)for x in case['errors']]
  if any(v[2]<=eD for v in rows):
    assert out==[[],False]
    counts['below travel resolution']+=1
    continue
  common=eF if case["shared"] else 0
  variable=eF-common
  A=[];b=[]
  for L in sorted(set(v[0]for v in rows)):
    d=[round(v[2],12) for v in rows if v[0]==L]
    for x,lim,sign in [(L-eL,(max(d)+eD)/(1-variable),1),(L+eL,(min(d)-eD)/(1+variable),-1)]:
      A.append(sign*np.array([(x/100)**3,(x/100),1]));b.append(sign*lim)
  bounds={}
  inconsistent=False
  for j,(key,k) in enumerate([('EI',1e6/48),('kGA',25)]):
    c=np.eye(3)[j]
    low,high=[linprog(vec,A_ub=A,b_ub=b,method='highs',options={'primal_feasibility_tolerance':1e-10,'dual_feasibility_tolerance':1e-10}) for vec in [c,-c]]
    if low.status==2:
      inconsistent=True;break
    assert low.success and high.success
    if low.fun>1e-9:
      bounds[key]=[(1-common)*k/-high.fun,(1+common)*k/low.fun]
  assert inconsistent==out[1],(i,out,inconsistent)
  got={k:[a,b] for k,a,b in out[0]}
  if i>=240: assert not inconsistent
  if inconsistent: counts['inconsistent']+=1;continue
  assert got.keys()==bounds.keys(),(i,got,bounds)
  counts[' and '.join(got.keys())or 'no separate term']+=1
  for k in bounds:
    diff=np.max(abs(np.array(got[k])/bounds[k]-1))
    worst=max(worst,diff)
    assert diff<1e-6,(i,bounds,got)
    if i%7 or i>=240:
      truth=case['truth'][int(k=='kGA')]
      assert got[k][0]<=truth<=got[k][1],(i,k,truth,got)
print(json.dumps(dict(n=len(cases),seed=9448,counts=counts,worstRelativeDifference=worst),indent=2))

