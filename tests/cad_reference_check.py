"""Seeded checks against the geometry of a rectangle and rigid STEP transforms."""
import json
import math
import random
import sys
import tempfile
from pathlib import Path

import numpy as np
from build123d import Box, Cone, Cylinder, Pos, Rot, Sphere, Torus, export_step, import_step

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'cad'))
from purpose import _Contact, _pose_error, signature  # noqa: E402


def rectangles():
    rng = np.random.default_rng(3109)
    unstable = near_edge = 0
    for i in range(1500):
        a, b = rng.uniform(2, 100, 2)  # half-widths
        angle = rng.uniform(-math.pi, math.pi)
        c, s = math.cos(angle), math.sin(angle)
        rotation = np.array([[c, -s, 0], [s, c, 0], [0, 0, 1.]])
        origin = rng.uniform(-500, 500, 3)
        ring = np.array([[-a, -b, 0], [a, -b, 0], [a, b, 0], [-a, b, 0]]) @ rotation.T + origin
        patch = dict(area=4*a*b, centroid=origin, normal=np.array([0., 0., -1.]),
                     tri=ring[[[0, 1, 2], [0, 2, 3]]])

        # A sphere of accelerations of radius j*g around gravity subtends
        # asin(j). Its cone of force directions hits the desk in a circle.
        j = rng.uniform(.01, .985)
        slope = j / math.sqrt(1 - j*j)
        x, y = rng.uniform(-.85, .85, 2) * np.array([a, b])
        clearance = min(a - abs(x), b - abs(y))
        h = rng.uniform(.01, 120)
        if i % 3 == 0:
            h = (clearance + rng.choice([-1., 1.]) * 10.**rng.uniform(-6, -2)) / slope
            near_edge += 1
        mass = rng.uniform(.1, 3500)
        load = _Contact(patch, 'rests', [('part', mass, origin + rotation @ [x, y, h])])

        # Also intersect an arbitrary line of action with the desk. Outside
        # two edges the signed distance is to their common corner.
        accel = rng.uniform(-30, 30, 3)
        accel[2] = -rng.uniform(.06, 22)
        row = load.row(*load.weigh(rotation @ accel))
        u, v = abs(np.array([x, y]) + h*accel[:2]/-accel[2]) - np.array([a, b])
        margin = -max(u, v) if min(u, v) <= 0 else -math.hypot(u, v)
        assert abs(row['tip_margin_mm'] - margin) < 2e-8 and row['tips'] == (margin <= 0), (i, row, margin)
        assert abs(row['required_static_mu'] - math.hypot(*accel[:2])/-accel[2]) < 1e-8, (i, row)

        limit = clearance - h*slope
        direction = dict(load.worst_shocks(j))['tips it most']
        worst = load.row(*load.weigh(np.array([0, 0, -9.81]) + j*9.81*direction))
        assert abs(worst['tip_margin_mm'] - limit) < 1e-7 and worst['tips'] == (limit < 0), (i, worst, limit)
        unstable += int(limit < 0)
    return dict(unstable=unstable, stable=1500-unstable, near_edge=near_edge)


def rigid_transforms():
    rng = random.Random(321)
    block = Box(30, 24, 10)
    parts = {
        'cube': Box(20, 20, 20),
        'sheet': Box(70, 100, 2) - Pos(22, 13, 0) * Cylinder(4, 6),
        'disc': Cylinder(12, 4), 'sphere': Sphere(25), 'cone': Cone(12, 1, 26), 'torus': Torus(20, 3),
        'boss': Box(60, 32, 8) + Pos(19, 1, 4) * Cylinder(8, 11),
        'fillet': block.fillet(2, block.edges()),
    }
    count = 0
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / 'model.step'

        def read_back(part):
            export_step(part, path)
            return signature(import_step(path))['solids']

        for name, part in parts.items():
            first = read_back(part)
            for i in range(12):
                rotation = Rot(*(rng.uniform(-180, 180) for _ in range(3)))
                translation = Pos(*(rng.uniform(-900, 900) for _ in range(3)))
                other = read_back(translation * rotation * part)
                problem = _pose_error(first, other)
                assert not problem, (name, i, problem)
                count += 1
    return count


if __name__ == '__main__':
    print(json.dumps({**rectangles(), 'rigid_transforms': rigid_transforms()}))
