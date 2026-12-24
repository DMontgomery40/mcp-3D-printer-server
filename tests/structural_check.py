"""screen() (src/cad/structural.py) against exact solutions, beam theory, reciprocity and its own finer grids, and every
refusal it promises. Run by cad-structural.test.mjs with one group name; prints one JSON line with "ok" and what it measured."""
import copy
import json
import math
import sys
import tempfile
import time
from pathlib import Path

import manifold3d as mf
import numpy as np
import trimesh

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True  # no __pycache__ beside the engine's sources
sys.path.insert(0, str(HERE.parent / "src" / "cad"))
import structural  # noqa: E402
from structural import screen  # noqa: E402

E, NU = 2400.0, 0.35
STRAIGHT = np.eye(3)
TURNED = trimesh.transformations.euler_matrix(0.3, 0.5, 0.7)[:3, :3]
STEEP = trimesh.transformations.euler_matrix(1.1, 0.2, -0.4)[:3, :3]
X, Y, Z = np.eye(3)


def box(lo, hi):
    return mf.Manifold.cube([b - a for a, b in zip(lo, hi)]).translate(lo)


def mesh(shape):
    out = shape.to_mesh64()
    return trimesh.Trimesh(np.asarray(out.vert_properties)[:, :3], np.asarray(out.tri_verts), process=False)


def face(m, point, normal):
    """The mesh faces in one plane, facing one way."""
    found = np.flatnonzero((m.face_normals @ normal > 1 - 1e-9) & (np.abs((m.triangles_center - point) @ normal) < 1e-6))
    assert len(found), 'no such face'
    return {'faces': found.tolist()}


def pad(lo, hi, z, up=True):
    """A rectangle of a flat surface at height z, as the two triangles a caller would give."""
    a, b, c, d = ([lo[0], lo[1], z], [hi[0], lo[1], z], [hi[0], hi[1], z], [lo[0], hi[1], z])
    tri = np.array([[a, b, c], [a, c, d]], float)
    return {'triangles': tri if up else tri[:, ::-1]}


def request(m, supports, loads, turn=STRAIGHT, shift=(0, 0, 0), dof=30_000, **extra):
    """supports: (name, patch, constrain, can_pull); loads: (name, patch, force, point); all turned and moved together."""
    def place(p):
        return np.asarray(p, float) @ turn.T + shift

    def patch(p):
        return p if 'faces' in p else {'triangles': place(p['triangles'])}
    return {
        'body': {'id': 'part'}, 'mesh': {'vertices': place(m.vertices), 'faces': np.asarray(m.faces)},
        'material': {'name': 'PLA', 'modulus_mpa': E, 'modulus_range_mpa': [E, E], 'poisson_ratio': NU, 'poisson_range': [NU, NU],
                     'modulus_basis': 'dense', 'source': 'regression test'},
        'print': {'build_direction': [0, 0, 1], 'infill_percent': 100},
        'temperature': {'service_c': 23, 'modulus_valid_c': [15, 30]},
        'supports': [{'name': n, 'patch': patch(p), 'constrain': c, 'can_pull': q} for n, p, c, q in supports],
        'loads': [{'name': n, 'patch': patch(p), 'force_n': (turn @ np.asarray(f, float)).tolist(), 'point_mm': place(at).tolist()} for n, p, f, at in loads],
        'budget': {'max_dof': dof}, **extra,
    }


def ok(q):
    out = screen(q)
    assert out['status'] == 'ok' and out['refusal'] is None, out['refusal']
    json.dumps(out, allow_nan=False)
    work = [level['external_work_nmm'] for level in out['levels']]
    assert all(b > a * (1 - 1e-8) for a, b in zip(work, work[1:])), work    # refinement can only soften the part
    assert max(out['equilibrium']['load_error'] + out['equilibrium']['reaction_error']) < 1e-7, out['equilibrium']
    lo, hi = out['displacement']['range_mm']
    assert lo <= out['displacement']['max_mm'] <= hi
    return out


def close(got, want, relative):
    assert abs(got - want) <= relative * abs(want), f'{got} is not {want} within {relative:g}'
    return round(got / want, 6)


BAR = box([0, 0, 0], [40, 10, 8])


def tension():
    """A bar pulled along its length and free to thin has a uniform, exactly known stretch: the grid must return it to
    rounding, whichever way the bar lies and wherever its walls fall in the cells."""
    m, force, stress = mesh(BAR), 60.0, 60.0 / 80
    found = {}
    for name, turn in (('straight', STRAIGHT), ('turned', TURNED), ('steep', STEEP)):
        out = ok(request(m, [('end', face(m, [0, 0, 0], -X), 'normal', True), ('side', face(m, [0, 0, 0], -Y), 'normal', False), ('under', face(m, [0, 0, 0], -Z), 'normal', False)],
                         [('pull', face(m, [40, 0, 0], X), force * X, [40, 5, 4])], turn, [3.1, -7.7, 11.3], dof=8_000))
        spring = structural.SUPPORT_LAYER * math.sqrt(80)               # the support gives like this much more bar
        load = out['loads'][0]
        found[name] = close(load['displacement_along_force_mm'], stress / E * (40 + spring), 1e-6)
        far = stress / E * np.array([40 + spring, -NU * 10, -NU * 8])
        close(out['displacement']['max_mm'], float(np.linalg.norm(far)), 1e-6)
        assert np.allclose(out['displacement']['at_mm'], turn @ [40, 10, 8] + [3.1, -7.7, 11.3], atol=1e-5)
        end, side, under = out['supports']
        assert np.allclose(end['reaction_force_n'], turn @ (-force * X), atol=1e-6) and end['pull_share'] > 0.999
        assert max(np.abs(side['reaction_force_n']).max(), np.abs(under['reaction_force_n']).max()) < 1e-5
    return found


def cantilever():
    """A square beam held at one end against Timoshenko's beam, in three attitudes; and the same load applied past the
    tip and beside it, whose lever arms bend and twist the beam by known amounts."""
    length, side = 100.0, 10.0
    m, force = mesh(box([0, 0, 0], [length, side, side])), 2.0
    inertia, shear = side ** 4 / 12, 10 * (1 + NU) / (12 + 11 * NU)
    bend = force * length ** 3 / (3 * E * inertia) + force * length / (shear * E / 2 / (1 + NU) * side ** 2)
    held = [('wall', face(m, [0, 0, 0], -X), 'all', True)]
    tip = face(m, [length, 0, 0], X)
    found, along = {}, {}
    for name, turn in (('straight', STRAIGHT), ('turned', TURNED), ('steep', STEEP)):
        out = ok(request(m, held, [('tip', tip, -force * Z, [length, 5, 5])], turn))
        along[name] = out['loads'][0]['displacement_along_force_mm']
        found[name] = close(along[name], bend, 0.012)
        wall = out['supports'][0]
        assert np.allclose(wall['reaction_force_n'], turn @ (force * Z), atol=1e-6)
        assert np.allclose(wall['reaction_moment_about_centroid_nmm'], turn @ np.cross([length, 0, 0], force * Z), atol=1e-4)
        assert abs(wall['pull_share'] - 0.5) < 1e-3
    assert max(along.values()) / min(along.values()) < 1.003, along     # which way it lies is not a property of the part
    # 7/3 mm past the tip: an end moment as well. Unrounded in, unrounded out.
    beyond = [length + 7 / 3, 5, 5]
    out = ok(request(m, held, [('tip', tip, -force * Z, beyond)], TURNED))
    load = out['loads'][0]
    assert np.allclose(load['lever_arm_mm'], TURNED @ [7 / 3, 0, 0], rtol=0, atol=1e-12)
    assert load['point_mm'] == (np.asarray(beyond) @ TURNED.T).tolist() and load['force_n'] == (TURNED @ (-force * Z)).tolist()
    found['past the tip'] = close(load['displacement_along_force_mm'] - along['turned'], force * 7 / 3 * length ** 2 / (2 * E * inertia), 0.01)
    # 30 mm to the side: the tip turns by T L / (G J), J = 0.1406 side^4 for a square
    out = ok(request(m, held, [('tip', tip, -force * Z, [length, 35, 5])], STRAIGHT))
    corner = np.asarray(out['displacement']['at_mm'])
    assert corner[1] > 9.99, corner                                    # the corner on the load's side goes furthest
    turned = force * 30 * length / (E / 2 / (1 + NU) * 0.1406 * side ** 4) * side / 2      # down and sideways at the corner
    found['twist'] = close(out['displacement']['max_mm'], math.hypot(along['straight'] + turned, turned), 0.01)
    assert turned > 0.05 * along['straight']
    return found


def bracket():
    """An L bracket with a hole and an inner void, turned out of the grid: the grid holds its exact volume, a push at A
    moves B as much as the same push at B moves A, and a coarse grid's range holds a finer grid's answer."""
    shape = (box([0, 0, 0], [50, 24, 8]) + box([0, 0, 0], [6, 24, 30]) - mf.Manifold.cylinder(20, 4, 4, 48).translate([22, 12, -5]) - box([32, 5, 2], [45, 19, 6]))
    m = mesh(shape)
    held = [('wall', face(m, [0, 0, 0], -X), 'all', True)]
    a, b = ('a', pad([38, 2], [48, 12], 8)), ('b', pad([7, 12], [15, 22], 8))
    at_a, at_b, none = [43, 7, 8], [11, 17, 8], [0, 0, 0]
    pa, pb = np.array([0.4, 0.9, -3.0]), np.array([-0.5, 1.1, -2.0])
    first = ok(request(m, held, [(*a, pa, at_a), (*b, none, at_b)], TURNED, dof=50_000, tolerance=0.2))
    second = ok(request(m, held, [(*a, none, at_a), (*b, pb, at_b)], TURNED, dof=50_000, tolerance=0.2))
    close(first['body']['volume_mm3'], shape.volume(), 1e-9)
    assert first['body']['inner_voids'] == 1
    there = TURNED @ pb @ first['loads'][1]['mean_displacement_mm']
    back = TURNED @ pa @ second['loads'][0]['mean_displacement_mm']
    found = {'reciprocity': close(there, back, 1e-5)}
    assert first['loads'][1]['displacement_along_force_mm'] is None
    # The grid's own cells add up to the solid
    solid = structural._solid({'vertices': m.vertices @ TURNED.T, 'faces': np.asarray(m.faces)})
    grid = structural._finest(solid, 20_000, lambda doing: None)
    found['volume'] = close(grid['moments'][:, 0].sum() / structural.FULL * grid['h'] ** 3, shape.volume(), 1e-10)
    coarse = ok(request(m, held, [(*a, pa, at_a)], STEEP, dof=45_000))
    fine = ok(request(m, held, [(*a, pa, at_a)], STRAIGHT, dof=90_000))
    lo, hi = coarse['displacement']['range_mm']
    assert lo <= fine['displacement']['max_mm'] <= hi, (lo, fine['displacement']['max_mm'], hi)
    found['coarse range over fine answer'] = [round(v / fine['displacement']['max_mm'], 3) for v in (lo, hi)]
    return found


def assumptions():
    """The stated material range reaches the answer, and the limit is judged against the whole range."""
    m = mesh(BAR)
    parts = ([('wall', face(m, [0, 0, 0], -X), 'all', True)], [('tip', face(m, [40, 0, 0], X), -20 * Z, [40, 5, 4])])
    plain = ok(request(m, *parts, dof=8_000))
    q = request(m, *parts, dof=8_000)
    q['material'].update(modulus_range_mpa=[E / 2, E * 1.25], poisson_range=[0.3, 0.4])
    q['temperature'].update(service_c=30)
    out = ok(q)
    assert out['displacement']['max_mm'] == plain['displacement']['max_mm']
    (lo, hi), (p_lo, p_hi) = out['displacement']['range_mm'], out['uncertainty']['poisson_factor']
    assert p_lo < 1 < p_hi and p_hi - p_lo < 0.05, (p_lo, p_hi)
    close(lo, plain['displacement']['range_mm'][0] * 0.8 * p_lo, 1e-9)
    close(hi, plain['displacement']['range_mm'][1] * 2 * p_hi, 1e-9)
    assert out['assumptions']['material']['source'] == 'regression test' and out['assumptions']['temperature']['service_c'] == 30
    for limit, verdict in ((hi * 1.001, 'within'), (out['displacement']['max_mm'], 'uncertain'), (lo * 0.999, 'exceeds')):
        assert ok({**q, 'max_displacement_mm': limit})['limit'] == {'max_displacement_mm': limit, 'verdict': verdict}
    assert plain['limit'] is None
    # Plain JSON in gives the same answer, to the last digit
    assert ok(json.loads(json.dumps(q, default=np.ndarray.tolist)))['displacement'] == out['displacement']

    def keys(value):
        return [k for k, v in value.items() for k in [k, *keys(v)]] if isinstance(value, dict) else [k for v in value for k in keys(v)] if isinstance(value, list) else []
    assert not [k for k in keys(out) if any(w in k.lower() for w in ('stress', 'strength', 'safety', 'yield'))]
    assert 'No stress' in out['limitations'][0]
    # The identity is of the mesh as given: any change to it shows
    other = copy.deepcopy(q)
    other['mesh']['vertices'][0, 0] += 1e-9
    assert structural._solid(other['mesh'])['sha256'] != out['body']['geometry_sha256'] == structural._solid(q['mesh'])['sha256']
    return {'range': [lo, hi], 'poisson': [p_lo, p_hi]}


def engine():
    """A part as the engine exports it (a filleted, drilled STL in single precision), with the contact patches
    purpose.py finds between it and the wall it hangs on and the object it holds."""
    import build123d as cad
    import geometry
    import purpose
    low = (cad.Align.MIN,) * 3
    part = cad.Box(60, 40, 4, align=low) + cad.Box(4, 40, 40, align=low)
    part = cad.fillet(part.edges().filter_by(cad.Axis.Y).sort_by(lambda e: (e.center() - cad.Vector(4, 20, 4)).length)[0], 6)
    part = part - cad.Pos(35, 20, 0) * cad.Cylinder(5, 20) - cad.Pos(0, 20, 28) * cad.Rot(0, 90, 0) * cad.Cylinder(2.5, 20)
    part = cad.fillet(part.edges().filter_by(cad.Axis.Z).group_by(cad.Axis.X)[-1], 5)
    with tempfile.TemporaryDirectory() as folder:
        cad.export_stl(part, f'{folder}/part.stl', tolerance=0.01, angular_tolerance=0.1)
        m = geometry.mesh(f'{folder}/part.stl')
    wall = purpose._patch([m], purpose._mesh(cad.Pos(-5, 20, 20) * cad.Box(10, 100, 100)))
    held = purpose._patch([m], purpose._mesh(cad.Pos(52, 20, 7) * cad.Box(12, 16, 6)))
    out = ok(request(m, [('wall', {'triangles': wall['tri']}, 'all', True)], [('held', {'triangles': held['tri']}, -5 * Z, [52, 20, 7])], dof=40_000))
    close(out['supports'][0]['area_mm2'], 40 * 40 - math.pi * 2.5 ** 2, 1e-3)
    # The arm as a plain 4 mm strip from the wall: the fillet stiffens it, the hole and the root's give soften it
    strip = 5 * 48 ** 3 / (3 * E * 40 * 4 ** 3 / 12)
    return {'against a plain strip': close(out['loads'][0]['displacement_along_force_mm'], strip, 0.25), 'mesh': out['uncertainty']['mesh']['max_displacement']}


def refusals():
    """Each reason it gives no answer, by its code. A refusal carries no displacement."""
    m = mesh(BAR)
    end, tip, top = face(m, [0, 0, 0], -X), face(m, [40, 0, 0], X), face(m, [0, 0, 8], Z)
    under = face(m, [0, 0, 0], -Z)
    bar = ([('wall', end, 'all', True)], [('tip', tip, -5 * Z, [40, 5, 4])])
    base = request(m, *bar, dof=8_000)
    found = {}

    def refused(name, code, q, says=''):
        started = time.monotonic()
        out = screen(q)
        json.dumps(out, allow_nan=False)
        why = out['refusal']
        assert out['status'] == 'refused' and why and why['code'] == code and says in why['message'], f'{name}: {why}'
        assert out['displacement'] is None and out['limit'] is None, name
        assert time.monotonic() - started < 30, name
        found[name] = code
        return why['details']

    def change(path, value):
        q = copy.deepcopy(base)
        at = q
        for key in path[:-1]:
            at = at[key]
        if value is KeyError:
            del at[path[-1]]
        else:
            at[path[-1]] = value
        return q
    ok(base)

    # What was asked
    refused('no request', 'bad-request', None)
    for path, value in ((('material',), KeyError), (('material', 'modulus_mpa'), 0), (('material', 'modulus_mpa'), True), (('material', 'modulus_mpa'), '2400'),
                        (('material', 'poisson_ratio'), 0.49), (('material', 'modulus_range_mpa'), [E * 1.1, E * 2]), (('material', 'source'), ''),
                        (('print', 'build_direction'), [0, 0, 0]), (('temperature', 'service_c'), math.nan), (('loads', 0, 'force_n'), [0, 0, math.inf]),
                        (('loads', 0, 'force_n'), [0, 0, 0]), (('loads', 0, 'point_mm'), KeyError), (('supports', 0, 'can_pull'), KeyError),
                        (('supports', 0, 'constrain'), 'glue'), (('supports',), []), (('loads', 0, 'name'), 'wall'), (('mesh', 'vertices'), 'cube'),
                        (('mesh', 'faces'), [[0, 1, 99], [0, 1, 2], [0, 2, 3], [1, 2, 3]]), (('budget', 'max_dof'), 10 ** 9), (('tolerance',), 0.5)):
        refused('.'.join(map(str, path)) + f' = {value if value is not KeyError else "missing"}'[:40], 'bad-request', change(path, value))
    refused('hotter than the modulus covers', 'modulus-does-not-cover-temperature', change(('temperature', 'service_c'), 55))
    refused('sparse infill, solid modulus', 'modulus-does-not-cover-print', change(('print', 'infill_percent'), 20))

    # The solid
    faces = np.asarray(m.faces)
    refused('open mesh', 'not-a-solid', change(('mesh', 'faces'), faces[:-1]))
    refused('one face flipped', 'not-a-solid', change(('mesh', 'faces'), np.r_[faces[:-1], faces[-1:, ::-1]]))
    refused('inside out', 'not-one-solid', change(('mesh', 'faces'), faces[:, ::-1]))
    two = trimesh.util.concatenate([m, mesh(BAR.translate([0, 0, 20]))])
    refused('two solids', 'not-one-solid', request(two, *bar))
    crossing = trimesh.util.concatenate([m, mesh(box([20, 3, 3], [25, 7, 12]))])
    crossing.faces[len(faces):] = crossing.faces[len(faces):, ::-1]     # a void that leaves through the top
    refused('a void outside the solid', 'not-a-solid', request(crossing, *bar))

    # Patches
    refused('a face listed twice', 'bad-patch', change(('loads', 0, 'patch'), {'faces': tip['faces'] * 2}))
    refused('a face that is not there', 'bad-patch', change(('loads', 0, 'patch'), {'faces': [10_000]}))
    refused('no patch', 'bad-patch', change(('loads', 0, 'patch'), {'near': [0, 0, 0]}))
    refused('off the surface', 'patch-off-surface', change(('loads', 0, 'patch'), pad([30, 2], [38, 8], 8.2)))
    refused('past the edge', 'patch-off-surface', change(('loads', 0, 'patch'), pad([30, 2], [44, 8], 8)))
    refused('facing into the solid', 'patch-off-surface', change(('loads', 0, 'patch'), pad([30, 2], [38, 8], 8, up=False)))
    refused('a line', 'degenerate-patch', change(('loads', 0, 'patch'), pad([30, 2], [38, 2 + 1e-7], 8)))
    refused('a hair-wide strip', 'unresolved-patch', change(('loads', 0, 'patch'), pad([30, 2], [38, 2.3], 8)))
    refused('the same area twice', 'patches-overlap', change(('loads', 0, 'patch'), {'triangles': np.concatenate([pad([30, 2], [38, 8], 8)['triangles']] * 2)}))
    refused('two loads on one area', 'patches-overlap', request(m, bar[0], [('one', top, -Z, [20, 5, 8]), ('two', pad([30, 2], [38, 8], 8), -Z, [34, 5, 8])], dof=8_000))
    refused('a load on its own support', 'patches-overlap', request(m, bar[0], [('one', end, -Z, [0, 5, 4])], dof=8_000))

    # Supports
    loose = refused('one frictionless face', 'underconstrained', request(m, [('wall', end, 'normal', True)], bar[1], TURNED))
    assert len(loose['loose_motions']) == 3
    loose = refused('free to slide', 'underconstrained', request(m, [('wall', end, 'normal', True), ('under', under, 'normal', True)], bar[1], TURNED))
    assert len(loose['loose_motions']) == 1 and abs(abs(np.dot(loose['loose_motions'][0]['translation'], TURNED @ Y)) - 1) < 1e-6
    rod = mesh(mf.Manifold.cylinder(30, 6, 6, 64))
    around = {'faces': np.flatnonzero(np.abs(rod.face_normals[:, 2]) < 0.1).tolist()}
    refused('a frictionless sleeve', 'ambiguous-constraint', request(rod, [('sleeve', around, 'normal', True)], [('end', face(rod, [0, 0, 30], Z), X, [0, 0, 30])]))
    refused('tipping off a table', 'support-would-lift', request(m, [('table', under, 'all', False)], [('push', tip, 5 * Z, [40, 5, 4])], dof=8_000))
    layer, structural.SUPPORT_LAYER = structural.SUPPORT_LAYER, 1.0
    refused('springs as soft as the part', 'support-not-rigid', base)
    structural.SUPPORT_LAYER = layer

    # Resolution
    sheet = mesh(box([0, 0, 0], [60, 60, 0.5]) + box([0, 0, 0], [5, 60, 20]))
    thin = refused('a wall thinner than its cells', 'unresolved-thin-feature',
                   request(sheet, [('wall', face(sheet, [0, 0, 0], -X), 'all', True)], [('edge', pad([40, 20], [58, 40], 0.5), -0.01 * Z, [50, 30, 0.5])], TURNED), 'wall 0.5 mm')
    assert abs(thin['wall']['mm'] - 0.5) < 1e-6 and thin['needed_cell_mm'] < thin['cell_mm']
    slit = mesh(BAR - box([10, -1, 3.8], [41, 11, 4.2]))
    pull = request(slit, [('wall', face(slit, [0, 0, 0], -X), 'all', True)], [('top', pad([28, 2], [38, 8], 8), Z, [33, 5, 8])], TURNED)
    assert abs(refused('a slit the cells would bridge', 'unresolved-thin-feature', pull, 'gap 0.4 mm')['gap']['mm'] - 0.4) < 1e-6
    clip = mesh(box([0, 0, 0], [36, 14, 11]) - box([5, -1, 4], [37, 15, 8]))
    squeeze = [('top', pad([26, 2], [36, 12], 11), -0.1 * Z, [31, 7, 11])]
    refused('a slot the coarser grids bridge', 'not-converged', request(clip, [('base', face(clip, [0, 0, 0], -Z), 'all', True)], squeeze, dof=35_000), 'slot or neck')
    notch = mf.Manifold.cylinder(20, 8, 8, 4).rotate([90, 0, 0])        # square prisms on edge, point to point across the bar
    thread = mesh(BAR - notch.translate([20, 15, 12.1]) - notch.translate([20, 15, -4.1]))
    refused('notches that all but meet', 'not-converged', request(thread, [('wall', face(thread, [0, 0, 0], -X), 'all', True)],
                                                                 [('tip', face(thread, [40, 0, 0], X), -0.01 * Z, [40, 5, 4])], TURNED, dof=20_000))
    refused('a tolerance it cannot meet', 'not-converged', {**base, 'tolerance': 1e-5})
    refused('no time', 'over-budget', {**request(clip, [('base', face(clip, [0, 0, 0], -Z), 'all', True)], squeeze, TURNED, dof=300_000), 'budget': {'max_dof': 300_000, 'max_seconds': 1}})
    refused('bent past linear theory', 'displacement-too-large', change(('loads', 0, 'force_n'), [0, 0, -2000]))
    return {'refused': len(found), 'codes': sorted(set(found.values()))}


GROUPS = {f.__name__: f for f in (tension, cantilever, bracket, assumptions, engine, refusals)}

if __name__ == '__main__':
    begun = time.monotonic()
    print(json.dumps({'ok': True, 'measured': GROUPS[sys.argv[1]](), 'seconds': round(time.monotonic() - begun, 1)}))
