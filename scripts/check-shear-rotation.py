"""Independent BVP check of tip response. Use built JS, Python 3.10+, SciPy.
No hardware or recorded specimens. Solve force balance as a first-order
system instead of using the engine's first integral and angle quadrature.
"""
import json
from pathlib import Path
import subprocess
import numpy as np
from scipy.integrate import solve_bvp


def response(alpha, ratio):
    # u and X,Y are measured in span units. EI=1, F=alpha.
    def ode(u, state):
        theta, moment, _, _, _ = state
        c, s = np.cos(theta), np.sin(theta)
        dx = c * (1 - ratio*s)
        return np.vstack((moment, -alpha*dx, dx, s + ratio*c*c, ratio*c*c))

    def supports(left, right):
        return np.array([left[0], right[1], *left[2:]])

    u = np.linspace(0, 1, 60)
    turn = min(alpha/2, 1.5)
    guess = np.vstack((turn*(2*u-u*u), 2*turn*(1-u), u, turn*u*u, ratio*u))
    sol = solve_bvp(ode, supports, u, guess, tol=2e-10, max_nodes=30000)
    if not sol.success:
        raise RuntimeError(sol.message)
    theta, _, x, y, shear = sol.y[:, -1]
    root = sol.y[1, 0]
    return list(map(float, [y, x, theta*180/np.pi, shear, root]))


def main():
    grid = [(a, s) for a in (1e-5, .01, .15, .4, 1.3, 3., 7.) for s in (0., .002, .02, .049)]
    expected = [response(a, s) for a, s in grid]
    js = """
import fs from 'node:fs';
import {tipResponse} from './dist/cad/response.js';
for(const [a,s,t] of JSON.parse(fs.readFileSync(0))){
  const K=s?a/s:Infinity;
  const r=tipResponse(1,1,K,.002,a);
  const inv=tipResponse(1,1,K,.002,undefined,t);
  if(!r||!inv) throw Error(JSON.stringify({a,s,t,r,inv}));
  console.log(JSON.stringify([r.travel_mm,r.projected_length_mm,r.tip_rotation_deg,r.shear_mm,r.root_moment_n_mm,inv.force_n]));
}
"""
    rows = [[a, s, e[0]] for (a, s), e in zip(grid, expected, strict=True)]
    txt = subprocess.check_output(['node','--input-type=module','-e',js],
        cwd=Path(__file__).resolve().parents[1],input=json.dumps(rows), text=True)
    found = np.array(list(map(json.loads, txt.splitlines())))
    targets = np.column_stack((expected, [row[0] for row in grid]))
    diff = np.abs(found-targets)
    normalized = diff / np.maximum(np.abs(targets),1e-7)
    assert normalized.max()<2e-6, (grid[np.argmax(normalized)//6],normalized.max())
    print(json.dumps(dict(cases=len(grid),fields=["travel","horizontal","angle","shear","moment","inverse force"],
        worst_relative_by_field=normalized.max(axis=0).tolist()),indent=2))


if __name__ == "__main__":
    main()
