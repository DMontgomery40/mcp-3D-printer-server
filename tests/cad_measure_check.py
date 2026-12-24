"""How well purpose.py measures: its meshes against the real surfaces, and its distances against known ones. Prints one
JSON object. Run with the CAD runtime's Python; cad-measure.test.mjs reads it."""
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src' / 'cad'))
from build123d import Box, Circle, Compound, Cone, Cylinder, Plane, Pos, Rectangle, Rot, Sphere, Vertex, fillet, loft
from purpose import _gap, _mesh


def strays(shape, mesh, count=250):
    """The most the middles of the mesh's faces and sides are off the shape's surface, by the kernel, at some of them."""
    skin, t = Compound(shape.faces()), mesh.triangles
    spots = np.concatenate([t.mean(axis=1), (t[:, 0] + t[:, 1]) / 2, (t[:, 1] + t[:, 2]) / 2, (t[:, 2] + t[:, 0]) / 2])
    spots = spots[np.random.default_rng(1).permutation(len(spots))[:count]]
    return max(float(skin.distance_to(Vertex(*p))) for p in spots)


SHAPES = {
    'sphere 25': lambda: Sphere(25), 'sphere 40': lambda: Sphere(40),
    'broad curve': lambda: Cylinder(500, 50) & Pos(500, 0, 0) * Box(40, 150, 60),
    'rounded block': lambda: fillet(Box(200, 120, 60).edges(), 20),
    'loft': lambda: loft([Plane.XY * Circle(12), Plane.XY.offset(60) * Rectangle(40, 14)]),
    'two bodies': lambda: Compound(children=[Sphere(25), Pos(80, 0, 0) * (Rot(20, 30, 0) * Cylinder(20, 40))]),
}
# a cone pair whose nearest points the kernel misses (it stops between two rims), and pairs with a known gap
GAPS = {
    'cones': lambda: (Rot(150, 50, 160) * Cone(10, 2, 9), Pos(22, 0, 0) * Rot(110, -30, 100) * Cone(9, 2, 7)),
    'spheres 3 mm apart': lambda: (Sphere(25), Pos(48, 0, 0) * Sphere(20)),
    'on a table': lambda: (Pos(0, 0, 10) * Cylinder(20, 20), Pos(0, 0, -5) * Box(90, 90, 10)),
    'ring round a pin': lambda: (Cylinder(10, 30), Cylinder(20, 10) - Cylinder(10.8, 10)),
}

out = {'meshes': {}, 'gaps': {}}
for name, make in SHAPES.items():
    shape = make()
    for tol in (0.05, 0.1):
        mesh = _mesh(shape, tol)
        out['meshes'][f'{name} at {tol}'] = {'tol': tol, 'says': mesh.metadata['off'], 'strays': strays(shape, mesh),
                                             'volume': float(mesh.volume), 'real': sum(float(s.volume) for s in shape.solids())}
for name, make in GAPS.items():
    a, b = make()
    out['gaps'][name] = {'gap': _gap(a, b), 'back': _gap(b, a), 'kernel': float(a.distance_to(b))}
print(json.dumps(out))
