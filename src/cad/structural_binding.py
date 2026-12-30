"""Bind one elastic displacement screen to a real print export, in the user's load frame."""
from pathlib import Path
import hashlib
import io
import json
import math
import numpy as np


def _keys(value, keys, name):
    if not isinstance(value, dict) or set(value) - set(keys.split()):
        raise ValueError(f'Use only {keys} in {name}')


def _xyz(values, field):
    from purpose import _number
    if not isinstance(values, list) or len(values) != 3 or not all(_number(v) for v in values):
        raise ValueError(f'Give three finite numbers for {field}')
    return np.array(values, dtype=float)


def _patch(entry, tri, support, build_scale=0.0):
    """All facets on a named outer plane. Never infer force or restraint from mere proximity."""
    keys = 'name normal constrain can_pull' if support else 'name normal force_n point_mm'
    _keys(entry, keys, 'each support' if support else 'each load')
    normal = _xyz(entry.get('normal'), 'normal')
    if np.linalg.norm(normal) < 1e-9:
        raise ValueError('Give the outward normal of a flat outer face')
    at = tri @ (normal / np.linalg.norm(normal))
    # Export is binary STL. Allow float32 rounding from both the build() and use() frames when tilted.
    scale = max(float(np.abs(tri).max()), float(build_scale))
    eps = max(1e-6, 4 * float(np.spacing(np.float32(scale))))
    flat = (at.max() - at.min(axis=1)) <= eps
    if not flat.any():
        raise ValueError('The selected outside plane has no flat face. Use a planar load or restraint face')
    if not support:
        for key in ('force_n', 'point_mm'):
            _xyz(entry.get(key), key)
    return {**{k: v for k, v in entry.items() if k != 'normal'}, 'patch': {'faces': np.nonzero(flat)[0].tolist()}}


def _bearing(outer, payload, normal):
    """Direct weight on a horizontal seat. Use only the coincident flat
    faces shared by the actual payload and the selected print surface."""
    import shapely
    from purpose import _shadow
    if normal[2] <= 0 or np.linalg.norm(normal[:2]) > 1e-8 * normal[2]:
        raise ValueError('weight_of needs an upward horizontal seat. Give explicit force_n reactions for a grip, slope or suspension.')
    origin = outer[0, 0]
    plane = outer - origin
    # A proximity allowance used to locate a payload in a holder must
    # not create structural bearing across an air gap.
    eps = 1e-4
    if np.max(np.abs(plane[:, :, 2])) > eps:
        raise ValueError('The selected weight_of surface is not one horizontal plane.')
    underside = payload.triangles[payload.face_normals[:, 2] < -1 + 1e-10] - origin
    flat = underside[(np.abs(underside[:, :, 2]) <= eps).all(axis=1)]
    footprint = _shadow(flat, eps) if len(flat) else None
    if footprint is None:
        raise ValueError('The weight_of payload has no flat face on the selected seat. Check the pose or supply explicit reactions.')
    cover = shapely.intersection(_shadow(plane, eps), footprint, grid_size=1e-5)
    if cover.area < .01:
        raise ValueError('The weight_of payload has no resolved bearing area on the selected seat.')
    # Constrained triangulation preserves bores and separate feet. Give
    # the triangles the outward orientation required by the grid solver.
    pieces = shapely.get_parts(shapely.constrained_delaunay_triangles(cover))
    xy = shapely.get_coordinates(shapely.orient_polygons(pieces)).reshape(-1, 4, 2)[:, :3]
    return np.concatenate((xy, np.zeros((*xy.shape[:2], 1))), axis=2) + origin


def _print(base, built, name, project, material, declared):
    """Only one whole solid of one stock. No script-specified file, mesh, node numbers or boundary ids."""
    from purpose import _plain, _read_project_manifest, _safe_path, _solids
    if project:
        manifest = _read_project_manifest(base)
        objects = manifest['objects']
        matches = [(k, obj) for k, obj in enumerate(objects) if _plain(obj['name']) == _plain(name)]
        if len(matches) != 1 or len(matches[0][1]['parts']) != 1 or len(built.children) != len(objects):
            raise ValueError('Choose one uniquely named object made of one printed part')
        k, obj = matches[0]
        part = obj['parts'][0]
        stock = manifest.get('materials')
        number, index = part['filament'], part['stl']
        if not isinstance(stock, list) or type(number) is not int or not 1 <= number <= len(stock) or type(index) is not int or index < 0:
            raise ValueError('Declare the material of every filament in project_3mf')
        declared = stock[number - 1]
        path = _safe_path(Path(str(base) + '.parts') / f'{index}.stl', Path(base).parent)
        solid = built.children[k]
        offset = obj.get('inspection_offset_mm')
        if offset is not None:
            multi_plate = len({o.get('plate', 1) for o in objects}) > 1
            if (not multi_plate
                    or not isinstance(offset, list) or len(offset) != 3
                    or not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in offset)
                    or offset[0] < 0 or offset[1] != 0 or offset[2] != 0):
                raise ValueError('Invalid multi-plate inspection offset in project manifest')
            if offset[0] > 0:
                from build123d import Location
                solid = solid.moved(Location((-float(offset[0]), 0.0, 0.0)))
    else:
        path = _safe_path(Path(str(base) + '.stl'), Path(base).parent)
        solid = built
    if not isinstance(declared, str) or not declared.strip() or declared.strip().casefold() != str(material).strip().casefold():
        raise ValueError('Give the same material name for this load case and the printed part')
    solids = _solids(solid)
    if len(solids) != 1:
        raise ValueError('Check one connected homogeneous printed component')
    return path, solids[0]


def _printed_mesh(path, root):
    """Read the exported binary triangles without a repair, approximate weld or change of winding."""
    from purpose import _read_bounded_bytes
    from structural import MAX_FACES
    import trimesh
    raw_bytes = _read_bounded_bytes(path, root, 84 + 50 * MAX_FACES)
    raw = trimesh.load(io.BytesIO(raw_bytes), file_type='stl', force='mesh', process=False)
    points = np.asarray(raw.triangles).reshape(-1, 3)
    if not len(points) or len(points) > 3 * MAX_FACES or not np.isfinite(points).all():
        raise ValueError('The exported part has no usable finite mesh')
    vertices, inverse = np.unique(points, axis=0, return_inverse=True)
    return trimesh.Trimesh(vertices, inverse.reshape(-1, 3), process=False), raw_bytes


def _verify_surface(mesh, source):
    """Check both directions, including the insides of faces and voids. Bounds and volume alone miss moved slots."""
    from geometry import _Proximity
    from purpose import _on_surface, EXACT_MM
    if not _on_surface(mesh.vertices, source) or not _on_surface(mesh.triangles_center, source):
        raise ValueError('The print mesh leaves the surface of the selected component')
    if _Proximity(mesh).outside(source['points'], EXACT_MM).any():
        raise ValueError('The print mesh misses part of the selected component')


def _place(base, solid, name, angles, mesh, run):
    """Apply the declared rigid rotation about the solid's unrounded volume centre and verify the posed B-rep."""
    from build123d import import_step
    from scipy.spatial.transform import Rotation
    from purpose import _plain, _exact, _solids, _matching_properties, _lays
    turn = Rotation.from_euler('xyz', angles, degrees=True).as_matrix()
    src = _exact(solid)
    dst = src
    use = Path(str(base) + '.use.step')
    if use.exists():
        shape = run.shape if run and run.shape is not None else import_step(str(use))
        matches = [c for c in shape.children if _plain(c.label or '') == _plain(name)]
        solids = []
        if len(matches) == 1:
            solids = [s for s in run.children(matches[0]) if s.volume > 0] if run else _solids(matches[0])
        if len(solids) != 1:
            raise ValueError('Label exactly one entire printed solid by its object name in use()')
        dst = _exact(solids[0])
        if not _matching_properties(src, dst) or not _lays(src, dst, turn):
            raise ValueError('print_to_use_deg does not place the printed body on its named solid in use()')
    elif np.any(angles):
        raise ValueError('Show the rotated component in use() or measure it as printed')
    box = run.bounds(solid) if run else solid.bounding_box()
    if not np.allclose(mesh.bounds, np.array([list(box.min), list(box.max)]), atol=0.03, rtol=0):
        raise ValueError('The print mesh and the named solid have different bounds')
    if not mesh.is_volume or abs(mesh.volume - src['volume']) > max(0.001, 0.01 * src['volume']):
        raise ValueError('The print mesh does not reproduce the named solid volume')
    _verify_surface(mesh, src)
    shift = dst['com'] - turn @ src['com']
    return np.asarray(mesh.vertices) @ turn.T + shift, turn, shift


def _bound(case, base, built, project, declared, payloads, run=None):
    from purpose import _number
    from structural import screen
    _keys(case, 'body print_to_use_deg material infill_percent temperature supports loads max_displacement_mm tolerance budget duty', 'structural')
    if case.get('duty', 'instantaneous') != 'instantaneous':
        raise ValueError('Static displacement covers instantaneous elastic response only. Sustained loads need creep or relaxation data, cycles need fatigue data and impacts need dynamic tests.')
    name = case.get('body')
    if not isinstance(name, str) or not name.strip() or ':' in name:
        raise ValueError('Choose one printed object by name')
    _keys(case.get('material'), 'name modulus_mpa modulus_range_mpa poisson_ratio poisson_range modulus_basis source', 'material')
    _keys(case.get('temperature'), 'service_c modulus_valid_c', 'temperature')
    if 'budget' in case:
        _keys(case['budget'], 'max_dof max_seconds', 'budget')
    if not _number(case.get('max_displacement_mm')) or case['max_displacement_mm'] <= 0:
        raise ValueError('Specify the maximum acceptable movement in max_displacement_mm')
    for key in ('supports', 'loads'):
        if not isinstance(case.get(key), list) or not 1 <= len(case[key]) <= 16:
            raise ValueError(f'Give 1 to 16 {key} in the load frame')
    path, solid = _print(base, built, name, project, case['material'].get('name'), declared)
    angles = _xyz(case.get('print_to_use_deg', [0, 0, 0]), 'print_to_use_deg')
    printed, raw_stl = _printed_mesh(path, Path(base).parent)
    build_scale = float(np.abs(printed.vertices).max()) if len(printed.vertices) else 0.0
    v, turn, shift = _place(base, solid, name, angles, printed, run)
    faces = np.asarray(printed.faces)
    tri = v[faces]
    supports = [_patch(s, tri, True, build_scale) for s in case['supports']]
    loads, weights = [], {}
    for entry in case['loads']:
        if isinstance(entry, dict) and 'weight_of' in entry:
            _keys(entry, 'name normal weight_of point_mm', 'a weight load')
            held = [p for p in payloads if p['body'] == entry['weight_of']]
            if len(held) != 1:
                raise ValueError('weight_of must name one payload declared with holds')
            from purpose import EXACT_MM, G
            body = held[0]['body']
            if body in weights.values():
                raise ValueError('Count the full weight of each held object once. For shared loads give the actual reactions as forces.')
            payload = run.payloads.get(body) if run else None
            if payload is None:
                raise ValueError('weight_of needs the named held body in use() to determine its centre of mass')
            com = payload['com']
            # Gravity is vertical. Sliding a point along its line of action preserves its moment.
            point = _xyz(entry['point_mm'], 'point_mm') if 'point_mm' in entry else com
            if np.linalg.norm(point[:2] - com[:2]) > EXACT_MM:
                raise ValueError('The weight_of line of action must pass through the held body centre of mass. Omit point_mm to use it, or specify a separate reaction force.')
            weights[len(loads)] = body
            entry = {k: val for k, val in entry.items() if k != 'weight_of'}
            # The optional point only selects height on that line. Do not
            # turn a small coordinate-rounding allowance into a real torque.
            entry['point_mm'] = [float(com[0]), float(com[1]), float(point[2])]
            entry['force_n'] = [0, 0, -held[0]['mass_g'] * G / 1000]
            load = _patch(entry, tri, False, build_scale)
            area = _bearing(tri[load['patch']['faces']], payload['mesh'], entry['normal'])
            loads.append({**load, 'patch': {'triangles': area}, 'compression_only': True})
        else:
            loads.append(_patch(entry, tri, False, build_scale))
    request = {k: case[k] for k in ('material', 'temperature', 'max_displacement_mm', 'tolerance', 'budget') if k in case}
    result = screen({**request, 'body': {'id': name}, 'mesh': {'vertices': v, 'faces': faces},
                     'print': {'build_direction': turn[:, 2].tolist(), 'infill_percent': case.get('infill_percent')},
                     'supports': supports, 'loads': loads})
    for i, load in enumerate(result.get('loads', [])):
        if i in weights:
            load.update(weight_of=weights[i], centre_basis='uniform density of the held body in use()',
                        contact_basis='full weight with linear pressure on the shared horizontal footprint')
    result['duty'] = 'instantaneous'
    if 'duty' not in case and any('weight_of' in entry for entry in case['loads']):
        result['duty_review'] = 'Weight can be sustained. State instantaneous duty for the initial movement only. Use a creep test at the working load, temperature and duration for service movement.'
    result['binding'] = {'stl_sha256': hashlib.sha256(raw_stl).hexdigest(), 'rotation': turn.tolist(),
                         'translation_mm': shift.tolist(), 'frame': 'use' if Path(str(base) + '.use.step').exists() else 'print'}
    return result


def inspect_structural(case, base, built, project, declared, payloads, run=None):
    from structural import SCHEMA
    try:
        result = _bound(case, base, built, project, declared, payloads, run)
    except Exception as exc:
        result = {'schema': SCHEMA, 'status': 'refused', 'displacement': None, 'limit': None,
                  'refusal': {'code': 'unbound-case', 'message': str(exc)[:300], 'details': {}}}
    row = {'requirement': 'static displacement'}
    if result['status'] != 'ok':
        row.update(status='not_modelled', says=result['refusal']['message'], fix=result['refusal']['message'])
    else:
        a, b = result['displacement']['range_mm']
        limit, verdict = result['limit']['max_displacement_mm'], result['limit']['verdict']
        name = result['body']['id']
        row.update(status={'within': 'pass', 'uncertain': 'not_modelled', 'exceeds': 'fail'}[verdict],
                   says=f'{name}: predicted maximum movement {a:.5g} to {b:.5g} mm. Limit {limit:g} mm ({verdict})')
        if verdict == 'within' and result.get('duty_review'):
            row.update(status='not_modelled', fix=result['duty_review'], says=row['says'] + ' Initial movement only.')
        if verdict != 'within':
            row['fix'] = f'Check the load, support and stiffness of {name}. Its predicted movement reaches {b:.5g} mm for a limit of {limit:g} mm'
    return row, result
