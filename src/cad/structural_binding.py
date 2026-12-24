"""Bind one elastic displacement screen to a real print export, in the user's load frame."""
from pathlib import Path
import hashlib
import io
import json
import numpy as np


def _keys(value, keys, name):
    if not isinstance(value, dict) or set(value) - set(keys.split()):
        raise ValueError(f'Use only {keys} in {name}')


def _xyz(values, field):
    from purpose import _number
    if not isinstance(values, list) or len(values) != 3 or not all(_number(v) for v in values):
        raise ValueError(f'Give three finite numbers for {field}')
    return np.array(values, dtype=float)


def _patch(entry, tri, support):
    """All facets on a named outer plane. Never infer force or restraint from mere proximity."""
    keys = 'name normal constrain can_pull' if support else 'name normal force_n point_mm'
    _keys(entry, keys, 'each support' if support else 'each load')
    normal = _xyz(entry.get('normal'), 'normal')
    if np.linalg.norm(normal) < 1e-9:
        raise ValueError('Give the outward normal of a flat outer face')
    at = tri @ (normal / np.linalg.norm(normal))
    # Export is binary STL. Allow float32 rounding when a flat face is tilted.
    eps = max(1e-6, 2 * float(np.spacing(np.float32(np.abs(tri).max()))))
    flat = (at.max() - at.min(axis=1)) <= eps
    if not flat.any():
        raise ValueError('The selected outside plane has no flat face. Use a planar load or restraint face')
    if not support:
        for key in ('force_n', 'point_mm'):
            _xyz(entry.get(key), key)
    return {**{k: v for k, v in entry.items() if k != 'normal'}, 'patch': {'faces': np.nonzero(flat)[0].tolist()}}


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
    _keys(case, 'body print_to_use_deg material infill_percent temperature supports loads max_displacement_mm tolerance budget', 'structural')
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
    v, turn, shift = _place(base, solid, name, angles, printed, run)
    faces = np.asarray(printed.faces)
    tri = v[faces]
    supports = [_patch(s, tri, True) for s in case['supports']]
    loads = []
    for entry in case['loads']:
        if isinstance(entry, dict) and 'weight_of' in entry:
            _keys(entry, 'name normal weight_of point_mm', 'a weight load')
            held = [p for p in payloads if p['body'] == entry['weight_of']]
            if len(held) != 1:
                raise ValueError('weight_of must name one payload declared with holds')
            from purpose import G
            entry = {k: val for k, val in entry.items() if k != 'weight_of'}
            entry['force_n'] = [0, 0, -held[0]['mass_g'] * G / 1000]
        loads.append(_patch(entry, tri, False))
    request = {k: case[k] for k in ('material', 'temperature', 'max_displacement_mm', 'tolerance', 'budget') if k in case}
    result = screen({**request, 'body': {'id': name}, 'mesh': {'vertices': v, 'faces': faces},
                     'print': {'build_direction': turn[:, 2].tolist(), 'infill_percent': case.get('infill_percent')},
                     'supports': supports, 'loads': loads})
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
        if verdict != 'within':
            row['fix'] = f'Check the load, support and stiffness of {name}. Its predicted movement reaches {b:.5g} mm for a limit of {limit:g} mm'
    return row, result
