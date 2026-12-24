"""The load arithmetic of src/cad/purpose.py against plain calculations that share no code with it: a rigid plate on a
linear elastic bond, sampled over thousands of shock directions and press points. The engine solves for the worst one,
so no sample may beat it, and the nearest sample must come close to it. Run by tests/cad-purpose.test.mjs."""
import json
import math
import sys
from pathlib import Path

import numpy as np
from shapely.geometry import MultiPoint, Point

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src' / 'cad'))
import purpose  # noqa: E402

rng = np.random.default_rng(608)
G, MU = 9.81, 0.4


def ways(count):
    """Directions spread evenly over a sphere."""
    k = np.arange(count) + 0.5
    z, turn = 1 - 2 * k / count, math.pi * (1 + 5 ** 0.5) * k
    r = np.sqrt(1 - z * z)
    return np.stack([r * np.cos(turn), r * np.sin(turn), z], axis=1)


def frame():
    q, _ = np.linalg.qr(rng.normal(size=(3, 3)))
    return q * np.sign(np.linalg.det(q))


def pad(boxes, R, at):
    """A contact made of rectangles (x, y, width, height) in a plane whose axes are the rows of R; R[2] points into the world."""
    tri = []
    for x, y, w, h in boxes:
        c = np.array([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]) @ R[:2] + at
        tri += [c[[0, 1, 2]], c[[0, 2, 3]]]
    tri = np.array(tri)
    area = np.array([w * h for *_, w, h in boxes for _ in (0, 1)]) / 2
    return {'tri': tri, 'area': float(area.sum()), 'centroid': (tri.mean(axis=1) * area[:, None]).sum(axis=0) / area.sum(), 'normal': R[2]}


def plate(boxes, g, R, bond, F, about):
    """Tension and shear, kPa, of loads F (N) whose moments about the origin are `about` (N mm): the textbook
    bolt-group sums over 0.25 mm cells of the pad, at its corners."""
    cells, corners = [], []
    for x, y, w, h in boxes:
        nx, ny = max(4, round(w * 4)), max(4, round(h * 4))
        X, Y = np.meshgrid(x + (np.arange(nx) + 0.5) * w / nx, y + (np.arange(ny) + 0.5) * h / ny)
        cells.append(np.stack([X.ravel(), Y.ravel(), np.full(X.size, w * h / X.size)], axis=1))
        corners += [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
    cells, corners = np.concatenate(cells), np.array(corners, float)
    A = cells[:, 2].sum()
    mid = (cells[:, :2] * cells[:, 2:]).sum(axis=0) / A
    q, corners = cells[:, :2] - mid, corners - mid
    S = np.array([[(cells[:, 2] * q[:, i] * q[:, j]).sum() for j in (0, 1)] for i in (0, 1)])
    centre = g['centroid'] + bond * R[2]
    M = about - np.cross(centre, F)
    pull = -(F @ R[2])
    # Tension s = pull / A + k . q, whose moment about the centre balances M: sum q x (-s n) dA = -M in the plane.
    mx, my = M @ R[0], M @ R[1]
    k = np.linalg.solve(S, np.stack([my, -mx]))
    tension = pull / A + corners @ k
    across = np.stack([F @ R[0], F @ R[1]])
    twist = abs(M @ R[2]) * np.sqrt((corners ** 2).sum(axis=1)).max() / np.trace(S)
    return tension.max(axis=0) * 1000, (np.linalg.norm(across, axis=0) / A + twist) * 1000


def case(kind):
    R = frame()
    if kind == 'rests' and rng.random() < 0.7:            # most things stand on something level
        t = rng.uniform(0, 2 * math.pi)
        R = np.array([[math.cos(t), math.sin(t), 0], [math.sin(t), -math.cos(t), 0], [0, 0, -1.0]])
    boxes = [(0.0, 0.0, *rng.uniform(10, 80, 2))]
    if rng.random() < 0.6:                                  # a second foot, or an L
        boxes.append((boxes[0][2] + rng.choice([0.0, 20.0]), rng.uniform(-20, 20), *rng.uniform(8, 60, 2)))
    g = pad(boxes, R, rng.uniform(-50, 50, 3))
    high, aside = ((2, 60), 15) if rng.random() < 0.7 else ((0.2, 2), 60)       # close to the pad and off to a side: it twists
    load = [('', float(rng.uniform(20, 400)), g['centroid'] - R[2] * rng.uniform(*high) + rng.uniform(-aside, aside, 2) @ R[:2]) for _ in range(rng.integers(1, 5))]
    return boxes, R, g, load


def forces(load, a):
    F = sum(m for _, m, _ in load) / 1000 * a
    return F, sum(np.cross(c, m / 1000 * a) for _, m, c in load)


def rest(boxes, R, g, F, about):
    """How far inside the footprint each load lands, mm, and what is left of its grip, N; None where one lifts."""
    M = about - np.cross(g['centroid'], F)
    down = F @ R[2]
    if (down <= 0).any():
        return None
    # The push goes through the point p of the plane about which the load has no moment in the plane.
    p = np.stack([-(M @ R[1]) / down, (M @ R[0]) / down], axis=1)
    hull = MultiPoint((g['tri'].reshape(-1, 3) - g['centroid']) @ R[:2].T).convex_hull
    c = np.array(hull.exterior.coords)
    if not hull.exterior.is_ccw:
        c = c[::-1]
    d = np.diff(c, axis=0)
    d /= np.linalg.norm(d, axis=1)[:, None]
    inside = ((p[:, None] - c[:-1]) * np.stack([-d[:, 1], d[:, 0]], axis=1)).sum(axis=2).min(axis=1)
    return inside, MU * down - np.linalg.norm(F - down[:, None] * R[2], axis=1)


def close(a, b, slack):
    return abs(a - b) <= slack * max(abs(a), abs(b), 0.05)


wrong, counts = [], {}
ball, down = ways(20000), np.array([0, 0, -G])
for trial in range(600):
    kind = ('tape', 'rests', 'joint')[trial % 3]
    counts[kind] = counts.get(kind, 0) + 1
    boxes, R, g, load = case(kind)
    j = float(rng.choice([0.3, 1.0, 1.5, 3.0])) * (0.5 if kind == 'rests' else 1)
    shocks = down + j * G * np.concatenate([ball, 0.6 * ball[::7]])     # a weaker one is never worse
    push = float(rng.uniform(1, 12))
    face = rng.uniform(-60, 60, (400, 2)) @ R[:2] + g['centroid'] - 50 * R[2]
    aim = R[2] if trial % 2 else frame()[0]
    if kind == 'joint':
        arm, axis = load[0][2] - g['centroid'], frame()[0] if trial % 2 else None
        size = lambda a: abs(np.cross(arm, a) @ axis) if axis is not None else np.linalg.norm(np.cross(arm, a), axis=-1)
        way = purpose._hardest_turn(arm, down, axis)
        got, best = float(size(down + j * G * way)), float(size(shocks).max())
        if best > got * (1 + 1e-9) or not close(got, best, 0.01):
            wrong.append([trial, kind, got, best])
        continue
    tape = float(rng.choice([0.0, 0.4, 1.1, 3.0]))
    bonds = (0.0, tape) if tape else (0.0,)
    c = purpose._Contact({**g, 'bonds': bonds}, kind, load)
    F, about = forces(load, shocks)
    presses = np.tile(aim * push, (len(face), 1))
    if trial % 5 == 0:                                      # a curved screen: square to it is another way at each point
        presses = aim + 0.4 * rng.normal(size=(len(face), 3))
        presses *= push / np.linalg.norm(presses, axis=1)[:, None]
    Fp, about_p = forces(load, down)
    Fp, about_p = Fp + presses, about_p + np.cross(face, presses)
    if kind == 'tape':
        per = [plate(boxes, g, R, b, F, about) for b in bonds]
        tension, shear = np.max([t for t, _ in per], axis=0), per[0][1]
        (_, way), = c.worst_shocks(j)
        row = c.row(*c.weigh(down + j * G * way))
        got, best = max(row['peak_tension_kpa'], row['shear_kpa']), float(max(tension.max(), shear.max()))
        if best > got + 0.06 + 1e-3 * got or not close(got, best, 0.01) and got - best > 0.06:
            wrong.append([trial, kind, got, best])
        # And at one direction, the same tension and shear.
        i = int(rng.integers(len(shocks)))
        row = c.row(*c.weigh(shocks[i]))
        if abs(row['peak_tension_kpa'] - max(tension[i], 0)) > 0.06 + 2e-3 * abs(tension[i]) or abs(row['shear_kpa'] - shear[i]) > 0.06 + 2e-3 * shear[i]:
            wrong.append([trial, 'tape row', row, float(tension[i]), float(shear[i])])
        per = [plate(boxes, g, R, b, Fp, about_p) for b in bonds]
        hard = np.maximum(np.max([t for t, _ in per], axis=0), per[0][1])
        (_, k), = c.worst_presses(*c.weigh(down), face, presses)
        if hard[k] < hard.max() * (1 - 1e-3):
            wrong.append([trial, 'tape press', float(hard[k]), float(hard.max())])
    else:
        found = rest(boxes, R, g, F, about)
        shocked = dict(c.worst_shocks(j))
        if found is None or 'lifts it most' in shocked:
            if 'lifts it most' not in shocked or not c.row(*c.weigh(down + j * G * shocked['lifts it most'])).get('lifts'):
                wrong.append([trial, 'lifts', list(shocked)])
            continue
        inside, grip = found
        row = c.row(*c.weigh(down + j * G * shocked['tips it most']))
        near = (down @ R[2] - j * G) < 0.35 * G                 # the push all but gone: the margin runs away between samples
        if inside.min() < row['tip_margin_mm'] - 0.06 and row['tip_margin_mm'] >= 0 or (inside.min() < -0.06) != row['tips'] and abs(inside.min()) > 0.5 or \
                not near and row['tip_margin_mm'] >= 0 and row['tip_margin_mm'] < inside.min() - 0.06 - 0.02 * abs(inside.min()):
            wrong.append([trial, 'tips', row, float(inside.min())])
        a = down + j * G * shocked['slides it most']
        row, (_, left) = c.row(*c.weigh(a)), rest(boxes, R, g, *(v[None] for v in forces(load, a)))
        if left[0] > grip.min() + 1e-9 or not close(left[0], grip.min(), 0.02) or (left[0] < 0) != row['slides']:
            wrong.append([trial, 'slides', row, float(left[0]), float(grip.min())])
        found = rest(boxes, R, g, Fp, about_p)
        hit = dict(c.worst_presses(*c.weigh(down), face, presses))
        if found is None or 'lifts it most' in hit:
            if found is not None or 'lifts it most' not in hit:
                wrong.append([trial, 'press lifts', list(hit)])
        else:
            if found[0][hit['tips it most']] > found[0].min() + 1e-6:
                wrong.append([trial, 'press tips', float(found[0][hit['tips it most']]), float(found[0].min())])
            if min(found[1][k] for k in hit.values()) > found[1].min() + 1e-6:
                wrong.append([trial, 'press slides', float(found[1].min())])
print(json.dumps({'counts': counts, 'wrong': wrong}))
