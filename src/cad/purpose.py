"""What a design is for, compiled into requirements the engine evaluates on the design as it is used (scan-to-make #608).

The council of 2026-11-11 found that the engine verified only what the designer wrote down: nothing could say "faces
the driver" or "the mount carries the phone's moment", so a phone holder square to the cabin on a 30 mm strip passed.
Here the script states its purpose as a literal PURPOSE = {...} (read from the source, never run, never overridden by
parameters); a small product-class table adds the requirements its words imply; and use() returns the part as it is
used, with what it holds (held:<name>) and what it meets (world:<name>). The forces and moments at each mount are
computed from that geometry, never supplied. cad_run records final only when every requirement passes.
"""
import ast
import itertools
import json
import math
import re
from pathlib import Path

import numpy as np

KINDS = ('tape', 'rests', 'screw', 'clamp', 'hook', 'other')
G = 9.81
DENSITY = {'pla': 1.24, 'petg': 1.27, 'abs': 1.04, 'asa': 1.07, 'tpu': 1.21, 'pc': 1.20, 'pa': 1.14, 'nylon': 1.14}
# The product classes a purpose's words put it in, and what each class requires whatever the designer lists.
HOLDER = re.compile(r'\b(holders?|hooks?|hangers?|stands?|docks?|mounts?|racks?|shel(f|ves)|brackets?|cradles?|caddy|caddies|organi[sz]ers?|holsters?)\b', re.I)
VEHICLE = re.compile(r'\b(cars?|trucks?|vans?|dash|dashboard|vents?|windshield|windscreen|vehicles?|bikes?|bicycles?|handlebars?|scooters?|motorcycles?|strollers?|boats?)\b', re.I)
SCREEN = re.compile(r'\b(phones?|iphones?|smartphones?|tablets?|ipads?|screens?|displays?|monitors?|kindles?|e-?readers?)\b', re.I)
# 3M VHB static shear holds 1000 g on 0.5 in^2 for 10,000 min at 22 C and 500 g at 93 C (about 30 and 15 kPa); 3M
# publishes no sustained tension rating, so the same figure bounds sustained tension. 3M's VHB structural glazing
# guide designs short-term loads (wind) to 85 kPa (12 psi). Check: a 50 mm disc under a 230 g phone 60 mm out reads
# about 11 kPa sustained, and a 5 N press over its ball almost nothing, as the bought mounts that work would.
TAPE_SUSTAINED_KPA = {'vehicle': 15.0, 'indoor': 30.0}
TAPE_SHORT_KPA = 85.0
FRICTION = 0.4          # printed plastic, or its pads, resting on wood, laminate or painted metal
TOUCH_MM = 0.5          # a held object within this of the part sits on it, and so do two printed pieces on each other (a sliding fit's clearance)
PATCH_MM = 0.2          # part surface within this of a world body is in contact with it
FACE_MM2 = 1.0          # and share at least this much face where one carries the other: an edge or a corner joins nothing
INSIDE_MM = TOUCH_MM     # a held body may sink this far into the part (its volume inside over half its surface there) and still sit on it, and a pressed-in piece into another
INSIDE_MM3 = 1.0        # and an overlap below this is a boolean sliver where faces meet, not a body inside the part
INSIDE_SHARE = 0.5      # more than this share of a held body inside the part is buried, however thin (a 0.3 mm photo in a slab)
SAME_SHAPE = 0.02       # use()'s part matches build()'s within this fraction: volume, surface area and each principal moment
EXACT_MM = 0.03         # a 3MF project's use() shows its printed pieces themselves: every edge within this of the piece's surface (a layer is 0.08 mm or more)
EXACT_MM3 = 0.001       # and the volume within this and 1e-7 of it (the kernel repeats a volume to 1e-9; the least dot a nozzle prints is about 0.01 mm^3)
GROUPS = 20_000         # at most this many sets of touching bodies weighed when telling which of them print as one piece
FUSED = 200             # and this many of them, those that weigh as much as a piece, fused and compared with it
DOUBTS = 6              # with at most this many held bodies nothing shows it to bear, a structure is worked out for every set of them
HELD_DENSITY = (0.03, 8.0)  # g/cm^3: a paper-towel roll is about 0.09, expanded foam 0.02 to 0.03, steel tools under 8; outside it the held body is not the object
FLAT = 0.9              # a patch whose mean normal is shorter than this is not one plane
WORLD_AREA = 3.0        # a tape or rest surface reaches this many times the contact's area in its plane
WORLD_DEPTH_MM = 3.0    # and at least this far behind it


def read(script):
    """PURPOSE from the script's source: (dict, None), (None, None) when absent, (None, error) when malformed."""
    try:
        tree = ast.parse(Path(script).read_text())
    except (OSError, SyntaxError, ValueError) as e:
        return None, f'the script could not be read ({type(e).__name__})'
    found = [n for n in tree.body if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == 'PURPOSE' for t in n.targets)]
    if not found:
        return None, ('declare it as one plain top-level assignment, PURPOSE = {...}' if _binds_purpose(tree) else None)
    if len(found) > 1:
        return None, 'declare exactly one top-level PURPOSE'
    try:
        value = ast.literal_eval(found[0].value)
    except ValueError:
        return None, 'PURPOSE must be a literal dictionary (no names or calls)'
    return (value, None) if isinstance(value, dict) else (None, 'PURPOSE must be a dictionary')


def _binds_purpose(tree):
    """Whether module code outside functions and classes sets PURPOSE in a form read() cannot take (annotated,
    conditional, unpacked, imported): a declaration to fix, not an absent one."""
    nodes = list(tree.body)
    while nodes:
        n = nodes.pop()
        if (isinstance(n, ast.Name) and n.id == 'PURPOSE' and isinstance(n.ctx, ast.Store)) or (isinstance(n, ast.alias) and (n.asname or n.name) == 'PURPOSE'):
            return True
        if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            nodes += ast.iter_child_nodes(n)
    return False


def applies(request, project):
    """Whether a run is held to a PURPOSE: every solid design, but a 3MF project only when its script declares one,
    however badly (without one its result stays as it was). A check part or reference export is not the design."""
    if request.get('mode', 'solid') != 'solid' or request.get('role') == 'check':
        return False
    return not project or read(request['script']) != (None, None)


def compile_purpose(p):
    """The requirements a purpose implies: [(name, problem or None)] plus the load settings to evaluate."""
    text = str(p.get('for') or '')
    bodies = [e.get('body') for key in ('holds', 'mounts') for e in (p.get(key) if isinstance(p.get(key), list) else [p.get(key)]) if isinstance(e, dict) and isinstance(e.get('body'), str)]
    words = ' '.join([text, str(p.get('modelled_on') or '')] + bodies).replace('_', ' ')   # what it is, read from everything that names it
    classes = [c for c, rx in (('holder', HOLDER), ('vehicle', VEHICLE), ('screen', SCREEN)) if rx.search(words)]
    out, req = {'classes': classes}, []
    req.append(('for', None if text.strip() else 'PURPOSE["for"] is missing: say who uses it, where, doing what, in the person\'s words'))
    req.append(('modelled_on', None if str(p.get('modelled_on') or '').strip() else 'PURPOSE["modelled_on"] is missing: name the bought product the design follows'))
    holds = p.get('holds') or []
    mounts = p.get('mounts') or []
    holds = holds if isinstance(holds, list) else [holds]
    mounts = mounts if isinstance(mounts, list) else [mounts]
    good_hold = lambda h: isinstance(h, dict) and isinstance(h.get('body'), str) and isinstance(h.get('mass_g'), (int, float)) and not isinstance(h.get('mass_g'), bool) and h['mass_g'] > 0
    bad = [h for h in holds if not good_hold(h)]
    for h in bad:
        named = isinstance(h, dict) and isinstance(h.get('body'), str)
        req.append(('holds', f'The {h["body"]} in PURPOSE["holds"] needs its real mass: give "mass_g" in grams, more than 0' if named
                    else 'Write each PURPOSE["holds"] entry as {"body": name, "mass_g": grams}'))
    good_mount = lambda m: isinstance(m, dict) and isinstance(m.get('body'), str) and m.get('by') in KINDS
    bad = [m for m in mounts if not good_mount(m)]
    if bad:
        req.append(('mounts', 'each PURPOSE["mounts"] entry is {"body": name, "by": one of ' + ', '.join(KINDS) + '}'))
    if holds and any(good_mount(m) and m['by'] == 'other' for m in mounts):
        req.append(('mounts', 'A mount that carries a held body must say how it holds: in PURPOSE["mounts"] pick the nearest real kind: tape, rests, screw, clamp or hook (not "other")'))
    if 'holder' in classes and not holds:
        req.append(('holds', f'"{text[:60]}" holds something: list it in PURPOSE["holds"] with its mass and model it in use() as held:<name>'))
    if (holds or 'holder' in classes) and not mounts:
        req.append(('mounts', 'what carries the load into the world is not named: list PURPOSE["mounts"] (the surface and how: ' + ', '.join(KINDS) + ') and model it in use() as world:<name>'))
    user = p.get('user')
    good_point = isinstance(user, (list, tuple)) and len(user) == 3 and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in user)
    faces = p.get('faces')
    if 'screen' in classes and holds and faces is None:
        named = [h.get('body') for h in holds if isinstance(h, dict) and isinstance(h.get('body'), str)]
        faces = {'body': next((n for n in named if SCREEN.search(n.replace('_', ' '))), named[0] if named else None)}
    if faces is not None or p.get('reach_mm') is not None:
        if not good_point:
            req.append(('user', 'a screen held for a person must face them: give PURPOSE["user"], their eye point [x, y, z] mm in the use() frame'))
    jolt = p.get('jolt_g', 0)
    jolt = float(jolt) if isinstance(jolt, (int, float)) and not isinstance(jolt, bool) and jolt >= 0 else 0.0
    if 'vehicle' in classes:
        jolt = max(jolt, 1.5)
    press = p.get('press_n', 1.5 if holds else 0.0)   # a finger on a screen or on what it holds
    press = float(press) if isinstance(press, (int, float)) and not isinstance(press, bool) and press >= 0 else 1.5
    if holds:
        press = max(press, 1.5)                        # floors, like the jolt's: the designer may raise them, never lower
    material = str(p.get('material') or 'PLA').lower()
    within = (faces or {}).get('within_deg', 25) if isinstance(faces, dict) else 25
    within = float(within) if isinstance(within, (int, float)) and not isinstance(within, bool) and 0 < within <= 90 else 25.0
    if 'screen' in classes:
        within = min(within, 25.0)
    out.update(requirements=req, holds=[h for h in holds if good_hold(h)], mounts=[m for m in mounts if good_mount(m)],
               user=list(map(float, user)) if good_point else None, faces=faces if isinstance(faces, dict) else None,
               within_deg=within,
               reach_mm=p.get('reach_mm'), jolt_g=jolt, press_n=press,
               density=DENSITY.get(material, DENSITY['pla']), material=material,
               environment='vehicle' if 'vehicle' in classes else 'indoor')
    return out


def _mesh(shape, tol=0.05, angle=0.2):
    import trimesh
    v, f = shape.tessellate(tol, angle)
    m = trimesh.Trimesh(np.array([[q.X, q.Y, q.Z] for q in v], float), np.array(f, np.int64), process=True)
    m.merge_vertices()
    return m


def _facets(mesh):
    """The flat facets of a mesh, its neighbouring faces in one plane: the faces of each, a point on it, its normal and
    its box. Kept with the mesh, which meets several others."""
    import trimesh
    if 'facets' not in mesh.metadata:
        level = mesh.face_adjacency_angles < 1e-5
        labels = trimesh.graph.connected_component_labels(mesh.face_adjacency[level], node_count=len(mesh.faces))
        order = np.lexsort((-mesh.area_faces, labels))              # the largest face of each first: its normal is the surest
        start = np.flatnonzero(np.diff(labels[order], prepend=-1))
        tri = np.asarray(mesh.triangles)[order]
        mesh.metadata['facets'] = (np.split(tri, start[1:]), tri[start, 0], np.asarray(mesh.face_normals)[order][start],
                                   np.minimum.reduceat(tri.min(axis=1), start), np.maximum.reduceat(tri.max(axis=1), start))
    return mesh.metadata['facets']


def _patch(parts, world, reach=PATCH_MM, taken=(), most=None):
    """Where the part's bodies lie on a world body: area, centroid, outward normal (part into world) and the triangles
    of the contact. It is measured on the world body's surface, facet by facet: what the part faces turned to a facet
    and within reach of it cover of it. So nothing counts twice, however many bodies (a thin shim under a base) or
    faces of one lie there, and nothing counts where the facet ends or has a hole. taken holds the patches the same
    mount has already been given, on this body or on another that lies in the same place. With most, a contact over more
    facets than that (a ball in its socket) is estimated from as many, evenly chosen."""
    import shapely
    tri, normals = np.concatenate([m.triangles for m in parts]), np.concatenate([m.face_normals for m in parts])
    near = ((tri.min(axis=1) <= world.bounds[1] + reach) & (tri.max(axis=1) >= world.bounds[0] - reach)).all(axis=1)
    tri, normals = tri[near], normals[near]
    if not len(tri):
        return None
    lo, hi = tri.min(axis=1), tri.max(axis=1)
    facets, at, ups, flo, fhi = _facets(world)
    f, k = shapely.STRtree(shapely.box(lo[:, 0], lo[:, 1], hi[:, 0], hi[:, 1])).query(shapely.box(flo[:, 0] - reach, flo[:, 1] - reach, fhi[:, 0] + reach, fhi[:, 1] + reach))
    facing = (lo[k, 2] <= fhi[f, 2] + reach) & (hi[k, 2] >= flo[f, 2] - reach) & (np.einsum('ij,ij->i', normals[k], ups[f]) < -0.5)
    f, k = f[facing], k[facing]
    off = np.einsum('ijk,ik->ij', tri[k] - at[f][:, None], ups[f])          # each corner's height over the facet
    level = (off.min(axis=1) <= reach) & (off.max(axis=1) >= -reach)
    f, k = f[level], k[level]
    order = np.argsort(f, kind='stable')
    f, k = f[order], k[order]
    which, start = np.unique(f, return_index=True)
    pairs = list(zip(which.tolist(), np.split(k, start[1:])))
    share = max(1.0, len(pairs) / most) if most else 1.0
    t, n = [], []
    for q, over in ([pairs[int(i * share)] for i in range(most)] if share > 1 else pairs) if len(f) else ():
        own, zero, up = facets[q], facets[q][0, 0], ups[q]
        e1 = np.cross(up, [0, 0, 1.0]) if abs(up[2]) < 0.9 else np.cross(up, [1.0, 0, 0])
        e1 /= np.linalg.norm(e1)
        to = np.stack([e1, np.cross(up, e1), up])                       # its rows: along the facet, along it, off it
        own, lying = (own - zero) @ to.T, (tri[over] - zero) @ to.T
        cover = _shadow(lying[((lying.min(axis=1) <= own.max(axis=(0, 1))) & (lying.max(axis=1) >= own.min(axis=(0, 1))))[:, :2].all(axis=1)], reach)
        if cover is None:
            continue
        cover = shapely.intersection(cover, _shadow(own, reach), grid_size=1e-5)
        for other in taken:
            same = other['normals'] @ up < -0.99
            hidden = _shadow((other['tri'][same] - zero) @ to.T, 2 * reach) if same.any() else None
            cover = cover if hidden is None else shapely.difference(cover, hidden, grid_size=1e-5)
        for piece in shapely.get_parts(cover):
            if piece.geom_type == 'Polygon' and piece.area > 1e-6:
                flat = shapely.get_coordinates(shapely.get_parts(shapely.constrained_delaunay_triangles(piece))).reshape(-1, 4, 2)[:, :3]
                t.append(np.concatenate([flat, np.zeros((*flat.shape[:2], 1))], axis=2) @ to + zero)
                n.append(np.tile(-up, (len(flat), 1)))
    if not t:
        return None
    t, n = np.concatenate(t), np.concatenate(n)
    a = np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1) / 2
    a *= share
    area = float(a.sum())
    if area < 0.01:                             # an edge, not a face
        return None
    mean = (n * a[:, None]).sum(axis=0) / area
    return {'tri': t, 'normals': n, 'areas': a, 'area': area, 'centroid': (t.mean(axis=1) * a[:, None]).sum(axis=0) / area, 'normal': mean, 'flat': float(np.linalg.norm(mean))}


def _shadow(tri, reach):
    """What triangles cover of the plane z = 0, seen along z, with only what lies within reach of it; or None."""
    import shapely
    inside = (np.abs(tri[:, :, 2]) <= reach).all(axis=1)
    rings = []
    for ring in tri[~inside & (tri[:, :, 2].min(axis=1) <= reach) & (tri[:, :, 2].max(axis=1) >= -reach)]:
        for side in (1, -1):                    # cut off what is above, then what is below
            left, kept = reach - side * ring[:, 2], []
            for k in range(len(ring)):
                a, b, da, db = ring[k - 1], ring[k], left[k - 1], left[k]
                if da * db < 0:
                    kept.append(a + (b - a) * da / (da - db))
                if db >= 0:
                    kept.append(b)
            ring = np.array(kept).reshape(-1, 3)
        if len(ring) > 2:
            rings.append(shapely.Polygon(ring[:, :2]))
    shapes = np.concatenate([shapely.polygons(tri[inside][:, :, :2]), np.array(rings, object)])
    shapes = shapes[shapely.area(shapes) > 1e-9]
    return None if not len(shapes) else shapes[0] if len(shapes) == 1 else shapely.union_all(shapes, grid_size=1e-5)


def _plane(patch):
    n = patch['normal'] / np.linalg.norm(patch['normal'])
    e1 = np.cross(n, [0, 0, 1.0]) if abs(n[2]) < 0.9 else np.cross(n, [1.0, 0, 0])
    e1 /= np.linalg.norm(e1)
    e2 = np.cross(n, e1)                                  # e1 x e2 = n
    q = patch['tri'] - patch['centroid']
    x, y = q @ e1, q @ e2                                 # (T, 3) each
    x0, x1, x2, y0, y1, y2 = x[:, 0], x[:, 1], x[:, 2], y[:, 0], y[:, 1], y[:, 2]
    A = np.abs((x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)) / 2
    ixx = float((A / 6 * (x0 * x0 + x1 * x1 + x2 * x2 + x0 * x1 + x1 * x2 + x2 * x0)).sum())
    iyy = float((A / 6 * (y0 * y0 + y1 * y1 + y2 * y2 + y0 * y1 + y1 * y2 + y2 * y0)).sum())
    ixy = float((A / 12 * (2 * x0 * y0 + 2 * x1 * y1 + 2 * x2 * y2 + x0 * y1 + x1 * y0 + x0 * y2 + x2 * y0 + x1 * y2 + x2 * y1)).sum())
    return n, e1, e2, x.ravel(), y.ravel(), ixx, iyy, ixy


def _surface(world, patch):
    """How far a world body reaches in the plane of a contact (convex hull area) and how far behind it (depth)."""
    from shapely.geometry import MultiPoint
    n = patch['normal'] / np.linalg.norm(patch['normal'])
    e1 = np.cross(n, [0, 0, 1.0]) if abs(n[2]) < 0.9 else np.cross(n, [1.0, 0, 0])
    e1 /= np.linalg.norm(e1)
    e2 = np.cross(n, e1)
    q = np.asarray(world.vertices, float) - patch['centroid']
    return {'area': float(MultiPoint(list(zip((q @ e1).tolist(), (q @ e2).tolist()))).convex_hull.area), 'depth': float((q @ n).max())}


def _held_face(held, part_com):
    """The held object's exposed face: the normal of its broad face that points away from the part, and its centre."""
    m = _mesh(held, 0.2)
    vals, vecs = m.principal_inertia_components, m.principal_inertia_vectors
    n = np.asarray(vecs[int(np.argmax(vals))], float)    # a plate's largest moment is about its normal
    com = np.asarray(m.center_mass, float)
    if n @ (com - part_com) < 0:
        n = -n
    half = float(np.max((m.vertices - com) @ n))
    return n, com + n * half, com


def _solids(shape):
    """Individual closed solids of a shape or compound."""
    solids = list(shape.solids()) if hasattr(shape, 'solids') else [shape]
    return [s for s in solids if float(s.volume) > 0]


def _sample_points(mesh, max_points=160):
    pts = np.concatenate([mesh.vertices, mesh.triangles_center]) if len(mesh.faces) else mesh.vertices
    if len(pts) > max_points:
        pts = pts[np.linspace(0, len(pts) - 1, max_points, dtype=int)]
    return pts


def _solid_signature(solid):
    """Rigid-motion invariants plus a right-handed principal-frame mesh for chirality checking."""
    from build123d import CenterOf
    import trimesh
    vals, vecs = np.linalg.eigh(np.array(solid.matrix_of_inertia, float))
    if np.linalg.det(vecs) < 0:
        vecs[:, 2] = -vecs[:, 2]
    com = np.array(list(solid.center(CenterOf.MASS)), float)
    m = _mesh(solid, 0.2)
    local_v = (m.vertices - com) @ vecs
    local_mesh = trimesh.Trimesh(local_v, m.faces.copy(), process=False)
    size = float(np.linalg.norm(m.extents)) if len(m.vertices) else 0.0
    return {
        'volume': float(solid.volume),
        'area': float(solid.area),
        'moments': [float(v) for v in vals],
        'local_mesh': local_mesh,
        'local_pts': _sample_points(local_mesh),
        'size': size,
    }


def signature(shape):
    """What a rigid move keeps: volume, surface area, principal moments, and per-solid signatures."""
    moments = sorted(float(v) for v in np.linalg.eigvalsh(np.array(shape.matrix_of_inertia, float)))
    return {'volume': float(shape.volume), 'area': float(shape.area), 'moments': moments,
            'solids': [_solid_signature(s) for s in _solids(shape)]}


def _moments_close(a, b):
    if abs(a['volume'] - b['volume']) > SAME_SHAPE * b['volume'] + 1.0:
        return False
    if abs(a['area'] - b['area']) > SAME_SHAPE * b['area'] + 1.0:
        return False
    floor = 1e-6 * max(b['moments'][-1], 1.0)
    return all(abs(x - y) <= SAME_SHAPE * abs(y) + floor for x, y in zip(a['moments'], b['moments']))


def _rot_axis(axis, angle):
    """Proper 3x3 rotation matrix by angle radians about a unit axis."""
    u = np.asarray(axis, float)
    u = u / max(float(np.linalg.norm(u)), 1e-12)
    c, s = math.cos(angle), math.sin(angle)
    ux, uy, uz = u
    K = np.array([[0.0, -uz, uy], [uz, 0.0, -ux], [-uy, ux, 0.0]])
    return c * np.eye(3) + s * K + (1.0 - c) * np.outer(u, u)


def _align_vectors(src, dst):
    """A proper rotation R (det +1) mapping unit vector src onto unit vector dst."""
    a = src / max(float(np.linalg.norm(src)), 1e-12)
    b = dst / max(float(np.linalg.norm(dst)), 1e-12)
    dot = float(np.clip(a @ b, -1.0, 1.0))
    if dot > 1.0 - 1e-9:
        return np.eye(3)
    if dot < -1.0 + 1e-9:
        perp = np.cross(a, [1.0, 0.0, 0.0] if abs(a[0]) < 0.9 else [0.0, 1.0, 0.0])
        return _rot_axis(perp, math.pi)
    v = np.cross(a, b)
    return _rot_axis(v, math.acos(dot))


def _rigid_fit_ok(a, b, mirror=False):
    """Whether solid b aligns onto solid a under a proper rotation (mirror=False) or reflection (mirror=True)."""
    import trimesh
    pts_a, pts_b = a['local_pts'], b['local_pts']
    mesh_a, mesh_b = a['local_mesh'], b['local_mesh']
    if not len(pts_a) or not len(pts_b):
        return True
    tol = max(0.5, 0.03 * max(a['size'], b['size'], 1.0))
    sign = np.diag([-1.0, 1.0, 1.0]) if mirror else np.eye(3)
    coarse_b = pts_b[::max(1, len(pts_b) // 48)]

    def full_err(R):
        M = R @ sign
        d1 = trimesh.proximity.closest_point(mesh_a, pts_b @ M.T)[1]
        d2 = trimesh.proximity.closest_point(mesh_b, pts_a @ M)[1]
        return max(float(d1.max()), float(d2.max()))

    def coarse_err(R):
        M = R @ sign
        return float(trimesh.proximity.closest_point(mesh_a, coarse_b @ M.T)[1].max())

    m = a['moments']
    gap = 0.05 * max(m[2], 1.0)
    low_deg = (m[1] - m[0]) <= gap
    high_deg = (m[2] - m[1]) <= gap

    if not low_deg and not high_deg:
        for d in ((1, 1, 1), (1, -1, -1), (-1, 1, -1), (-1, -1, 1)):
            if full_err(np.diag(d)) <= tol:
                return True
        return False

    if low_deg != high_deg:
        # One unique principal axis k (2 if I0 ~= I1, 0 if I1 ~= I2); spin around it with both +/- flips of k.
        k = 2 if low_deg else 0
        axis = np.zeros(3); axis[k] = 1.0
        flip_rot = np.diag([1.0, -1.0, -1.0]) if k == 2 else np.diag([-1.0, -1.0, 1.0])
        scored = []
        for base in (np.eye(3), flip_rot):
            for deg in range(0, 360, 10):
                R = _rot_axis(axis, math.radians(deg)) @ base
                e = coarse_err(R)
                if e <= 0.25 * tol and full_err(R) <= tol:
                    return True
                scored.append((e, base, deg))
        scored.sort(key=lambda item: item[0])
        for _, base, deg0 in scored[:3]:
            for step in range(-6, 7):
                R = _rot_axis(axis, math.radians(deg0 + step * 1.5)) @ base
                if full_err(R) <= tol:
                    return True
        return False

    # All three moments nearly equal: try octahedral rotations first, then align farthest surface vertex + spin.
    for p in ((0, 1, 2), (1, 2, 0), (2, 0, 1), (0, 2, 1), (2, 1, 0), (1, 0, 2)):
        P = np.zeros((3, 3))
        for r, c in enumerate(p):
            P[r, c] = 1.0
        parity = int(round(np.linalg.det(P)))
        for s0 in (1.0, -1.0):
            for s1 in (1.0, -1.0):
                s2 = parity * s0 * s1
                R = np.diag([s0, s1, s2]) @ P
                if full_err(R) <= tol:
                    return True

    va = mesh_a.vertices
    vb = mesh_b.vertices @ sign.T
    ra = np.linalg.norm(va, axis=1)
    rb = np.linalg.norm(vb, axis=1)
    if not len(ra) or float(rb.max()) <= 1e-6:
        return True
    u_b = vb[int(np.argmax(rb))]
    u_b = u_b / float(np.linalg.norm(u_b))
    cand_dirs = []
    for idx in np.flatnonzero(ra >= 0.96 * float(ra.max())):
        u = va[idx] / max(float(ra[idx]), 1e-12)
        if all(float(u @ prev) < 0.995 for prev in cand_dirs):
            cand_dirs.append(u)
            if len(cand_dirs) >= 16:
                break
    scored = []
    for u_a in cand_dirs:
        R0 = _align_vectors(u_b, u_a)
        for deg in range(0, 360, 15):
            R = _rot_axis(u_a, math.radians(deg)) @ R0
            e = coarse_err(R)
            if e <= 0.25 * tol and full_err(R) <= tol:
                return True
            scored.append((e, u_a, R0, deg))
    scored.sort(key=lambda item: item[0])
    for _, u_a, R0, deg0 in scored[:3]:
        for step in range(-6, 7):
            R = _rot_axis(u_a, math.radians(deg0 + step * 2.0)) @ R0
            if full_err(R) <= tol:
                return True
    return False


def _bipartite_match(adj, n_right):
    match_r = [-1] * n_right
    def dfs(u, seen):
        for v in adj[u]:
            if not seen[v]:
                seen[v] = True
                if match_r[v] == -1 or dfs(match_r[v], seen):
                    match_r[v] = u
                    return True
        return False
    return sum(1 for u in range(len(adj)) if dfs(u, [False] * n_right))


def _overlap(a, b, part_mesh=None):
    """The volume two solids share and the maximum penetration depth (mm) of a into b (0, 0 where they only touch)."""
    import trimesh
    common = a.intersect(b)
    raw = [] if common is None else list(common) if isinstance(common, (list, tuple)) or hasattr(common, 'sort_by') else [common]
    pieces = [s for p in raw for s in _solids(p)]
    inside = sum(float(p.volume) for p in pieces)
    skin = sum(float(p.area) for p in pieces)
    if inside <= INSIDE_MM3:
        return inside, 0.0
    depth = 2 * inside / skin if skin > 0 else 0.0
    for p in pieces:
        pv, pa = float(p.volume), float(p.area)
        if pv > INSIDE_MM3 and pa > 0:
            depth = max(depth, 2 * pv / pa)
        if part_mesh is not None:
            cm = _mesh(p, 0.2)
            if len(cm.vertices):
                parts = [cm.vertices]
                if len(cm.edges_unique):
                    parts.append(cm.vertices[cm.edges_unique].mean(axis=1))
                if len(cm.triangles_center):
                    parts.append(cm.triangles_center)
                pts = np.concatenate(parts)
                if len(pts) > 20_000:
                    pts = pts[np.linspace(0, len(pts) - 1, 20_000, dtype=int)]
                depth = max(depth, float(trimesh.proximity.closest_point(part_mesh, pts)[1].max()))
    return inside, depth


def _manifold(mesh):
    """A mesh for boolean work, or None where it does not close."""
    import manifold3d as mf
    m = mf.Manifold(mf.Mesh64(np.asarray(mesh.vertices, np.float64), np.asarray(mesh.faces, np.uint64)))
    return m if m.status() == mf.Error.NoError else None


def _near(a, b, reach):
    """Whether the boxes of two bodies come within reach of each other."""
    return bool(((a['mesh'].bounds[0] <= b['mesh'].bounds[1] + reach) & (a['mesh'].bounds[1] >= b['mesh'].bounds[0] - reach)).all())


def _touch(a, b):
    """Whether two bodies come within TOUCH_MM of each other: screened on their meshes, measured where those cannot say."""
    if not _near(a, b, TOUCH_MM):
        return False
    if a['closed'] and b['closed']:
        gap = a['closed'].min_gap(b['closed'], 2 * TOUCH_MM)
        if abs(gap - TOUCH_MM) > 0.1:           # further off than two tessellations can err
            return gap < TOUCH_MM
    return float(a['solid'].distance_to(b['solid'])) <= TOUCH_MM


def _sunk(a, b):
    """The volume two printed pieces share and how deep one is in the other, where that is more than a press fit; or None."""
    if not _near(a, b, 0) or (a['closed'] and b['closed'] and (a['closed'] ^ b['closed']).volume() <= INSIDE_MM3 / 2):
        return None
    inside, depth = _overlap(a['solid'], b['solid'], b['mesh'])
    if inside > INSIDE_MM3 and depth <= INSIDE_MM:
        depth = _overlap(b['solid'], a['solid'], a['mesh'])[1]
    least = min(float(a['solid'].volume), float(b['solid'].volume))
    return (inside, depth) if inside > INSIDE_MM3 and (depth > INSIDE_MM or inside > INSIDE_SHARE * least) else None


def _lies(body, under, reach=TOUCH_MM):
    """Where one body lies on another; None where they share no more than an edge or a corner."""
    p = _patch([body['mesh']], under['mesh'], reach, most=120)
    return p if p and p['area'] >= FACE_MM2 else None


def _grips(p):
    """Whether a contact holds a body on every side, so that it can leave to none: a clamp, a socket, a pin in its hole."""
    ways = np.array([[math.cos(k * math.pi / 8), math.sin(k * math.pi / 8), 0] for k in range(16)])
    return p is not None and bool(((ways @ p['normals'].T) > 0.5).any(axis=1).all())


def _hangs(pieces, held, standing, one=()):
    """What carries what in use(), from the pieces standing on a mount outwards: the pieces and held bodies something
    real carries, the structures that share a load, and what is taken on trust. By number, held bodies after pieces;
    standing gives the directions in which each piece that stands on a mount meets it.

    A held body is carried by any carried piece it touches (a clamp holds it by its sides). A piece is carried by one it
    lies on, is held in or is joined to face to face (glue and screws are the designer's), and by a held body (a bought
    pin, a jar under its lid) only where that bears it: what merely leans on the load it helps to hold hangs in the air.
    A structure is what such contacts tie together. Two pieces that each stand on a mount and only lie side by side, or
    one above the other on a wall, are two: only a piece between another and the mount carries that one to it. So are the
    pieces that hold a body up and one that only touches it, at its side or from above: neither lends the other its tape
    or its footprint. Only what bears a body, under it or closely round it, shares it. Where nothing does and pieces of
    several structures touch it, nothing shows which of them has it: it is in each of those, with what hangs on it, and
    in doubt there. The pairs in one print as one piece."""
    n, bodies = len(pieces), pieces + held
    touching = [set() for _ in bodies]
    for i in range(n):
        for j in range(i + 1, len(bodies)):
            if _touch(bodies[i], bodies[j]):
                touching[i].add(j); touching[j].add(i)
    faces, bears = {}, {}

    def lies(j, i):
        if (j, i) not in faces:
            faces[j, i] = _lies(bodies[j], bodies[i])
        return faces[j, i]

    def how(i, j):
        """How body i carries j by itself: 'rests' where j lies on top of it, 'grips' where one fits closely round the other."""
        if (i, j) not in bears:
            p = lies(j, i)
            bears[i, j] = None if p is None else 'rests' if p['areas'][p['normals'][:, 2] < -0.5].sum() >= FACE_MM2 else \
                'grips' if _grips(p) and _grips(_lies(bodies[j], bodies[i], PATCH_MM)) else None
        return bears[i, j]
    joined = lambda i, j: (min(i, j), max(i, j)) in one or lies(max(i, j), min(i, j)) is not None

    unsupported = set()

    def under(j, able):
        """Only count a lower contact when the load could tip onto it. If even the full set of
        upward contacts cannot balance gravity, it provides no basis for pooling mounts."""
        from shapely.geometry import MultiPoint, Point
        rests = sorted(i for i in able if how(i, j) == 'rests')
        if len(rests) < 2:
            return rests
        centre = Point(*bodies[j]['com'][:2])
        def holds(patches):
            points = [q for corners in patches.values() for q in corners]
            return bool(points) and MultiPoint(points).convex_hull.buffer(1e-6).contains(centre)

        def patches(reach):
            sites = {}
            for i in rests:
                p = lies(j, i) if reach == TOUCH_MM else _lies(bodies[j], bodies[i], reach)
                if p is None:
                    continue
                up = p['normals'][:, 2] < -0.5
                if p['areas'][up].sum() >= FACE_MM2:
                    sites[i] = p['tri'][up][:, :, :2].reshape(-1, 2).tolist()
            return sites

        actual = patches(PATCH_MM)
        if holds(actual):
            # A separate shelf outside the footprint needed to balance this body is not a counterweight.
            alone = [i for i, points in actual.items() if holds({i: points})]
            return alone if len(alone) == 1 else list(actual)
        possible = patches(TOUCH_MM)
        if actual and holds(possible):
            # A rigid load tipping onto lower, horizontal shelves contacts the upper hull
            # at the projected centre of mass. A third shelf on the other side of the
            # pivot, or below the supporting plane, has no share. Only resolve this when
            # the same flat underside is above the contacts, within the measured gap.
            from scipy.optimize import linprog
            points, owners = [], []
            bottom = bodies[j]['mesh'].bounds[0, 2]
            for i in possible:
                p = lies(j, i)
                up = p['normals'][:, 2] < -0.5
                if not np.all(p['normals'][up, 2] < -0.999999):
                    break
                corners = np.unique(p['tri'][up].reshape(-1, 3), axis=0)
                if np.any(np.abs(corners[:, 2] - bottom) > TOUCH_MM + 1e-6):
                    break
                points.extend(corners)
                owners.extend([i] * len(corners))
            else:
                q = np.asarray(points) - bodies[j]['com']
                # Vertical reactions sum to one and have zero net moment about the
                # load. Maximize the supported height. Only coplanar sites may carry.
                fit = linprog(-q[:, 2], A_eq=np.vstack([np.ones(len(q)), q[:, :2].T]),
                              b_eq=[1, 0, 0], method='highs', options={'maxiter': 500})
                if fit.success:
                    contacts = {i for i, slack in zip(owners, fit.lower.marginals) if slack <= 1e-6}
                    if holds({i: possible[i] for i in contacts}):
                        return sorted(contacts)
        if not any(how(i, j) == 'grips' for i in able):
            unsupported.add(j)
        return []

    def between(i, j):
        """Whether piece i, itself on a mount, has j lying on it on the side away from that mount; where both stand on
        mounts that face one way, away from each of those: a bracket's foot on a desk lends the wall no tape."""
        if how(i, j) != 'rests':
            return False
        p, both = lies(j, i), [w for w in standing[i] if any(w @ v > FLAT for v in standing[j])]
        away = [p['areas'][np.abs(p['normals'] @ w) > FLAT].sum() >= FACE_MM2 for w in both or standing[i]]
        return all(away) if both else any(away)

    def flanks(i, j):
        """Whether body i has a face to body j anywhere but on top of it."""
        p = lies(j, i)
        return p is not None and p['areas'][p['normals'][:, 2] < 0.5].sum() >= FACE_MM2

    def reached(without=None):
        """What the mounts carry, from the pieces standing on them outwards; as if one body were not there."""
        some, todo = set(standing), list(standing)
        while todo:
            i = todo.pop()
            for j in touching[i] - some - {without}:
                if j >= n or (how(i, j) if i >= n else joined(i, j)):
                    some.add(j); todo.append(j)
        return some
    carried = reached()
    tied, joints, beside = [set() for _ in bodies], [], []
    for i in range(n):
        for j in sorted(k for k in touching[i] if i < k < n and joined(i, k)):
            if (i, j) in one:
                tied[i].add(j); tied[j].add(i)
            elif not (i in standing and j in standing) or between(i, j) or between(j, i) or _grips(lies(j, i)):
                tied[i].add(j); tied[j].add(i); joints.append((i, j))
            else:
                beside.append((i, j))
    # An independently anchored piece above a load cannot support it just because the load would support that piece.
    anchored, todo = set(standing), list(standing)
    while todo:
        neighbours = tied[todo.pop()] - anchored
        anchored.update(neighbours)
        todo.extend(neighbours)
    doubt = {}                          # the held bodies nothing bears: the pieces that touch each
    for j in range(n, len(bodies)):
        # What holds it up is what it rests on, else what grips it, else what has it by a side. A piece above it holds it
        # only where nothing else does, and one that hangs on the body itself holds nothing.
        able = touching[j] & reached(j) or touching[j]
        bearing = under(j, able) or [i for i in able if how(i, j) == 'grips']
        if not bearing and able:
            doubt[j] = [i for i in able if flanks(i, j)] or sorted(able)
        carried_by_load = {i for i in touching[j] if i not in anchored and how(j, i)}
        for i in set(bearing) | carried_by_load or (() if able else {min(range(n), key=lambda i: float(bodies[j]['solid'].distance_to(bodies[i]['solid'])))}):
            tied[i].add(j); tied[j].add(i)          # one that floats, which is reported, weighs on the piece it is nearest to

    def together(start, shut):
        """What is tied to one of the bodies, directly or through others, going into none of those shut."""
        some, todo = set(), [start]
        while todo:
            k = todo.pop()
            if k not in some:
                some.add(k); todo += tied[k] - shut
        return some
    while (sure := next((j for j, by in doubt.items() if set(by) <= together(by[0], set(doubt))), None)) is not None:
        for i in doubt.pop(sure):                   # one structure has it, by however many of its pieces
            tied[i].add(sure); tied[sure].add(i)
    left, structures, doubts = set(range(n)), [], []
    for i in range(n):
        if i in left:
            sure = together(i, set(doubt))
            left -= sure
            some, maybe, waiting = set(sure), [], dict(doubt)
            while (j := next((j for j, by in waiting.items() if some & set(by)), None)) is not None:
                maybe.append(together(j, set(doubt) | anchored) - sure)
                some |= maybe[-1]
                del waiting[j]
            structures.append(sorted(some)); doubts.append(maybe)
    gripped = [(j, i) for (j, i), v in bears.items() if v == 'grips' and j >= n > i and i in carried - set(standing) and not any(how(k, i) == 'rests' or (k < n and joined(k, i)) for k in touching[i] & carried)]
    return {'touching': touching, 'carried': carried, 'structures': structures, 'doubts': doubts, 'unsupported': unsupported, 'joints': joints, 'beside': beside, 'gripped': gripped}


def _exact(solid, bodies=()):
    """A solid's mass properties and exact points on its surface: its corners, and points along every edge. Whatever sets
    two solids of one volume apart, a recess or a dot however small, has edges. With the bodies it was fused from, also
    their corners and points (inner), and all their faces (made_of): where one material ends and the next begins."""
    from build123d import CenterOf, Compound
    vals, vecs = np.linalg.eigh(np.array(solid.matrix_of_inertia, float))
    corners = np.array([tuple(v) for v in solid.vertices()], float).reshape(-1, 3)
    along = np.array([tuple(e.position_at(t)) for e in solid.edges() for t in (0.25, 0.5, 0.75)], float).reshape(-1, 3)
    out = {'solid': solid, 'volume': float(solid.volume), 'area': float(solid.area), 'moments': vals, 'axes': vecs,
           'com': np.array(list(solid.center(CenterOf.MASS)), float), 'corners': corners, 'points': np.concatenate([corners, along])}
    out['made_of'], out['inner'] = out, None
    if len(bodies) > 1:
        within = [_exact(b) for b in bodies]
        out['corners'] = np.unique(np.concatenate([corners] + [w['corners'] for w in within]).round(5), axis=0)
        out['inner'] = np.concatenate([w['points'] for w in within])
        out['made_of'] = {'solid': Compound(list(bodies))}
        out['bodies'] = [{'solid': b} for b in bodies]
    return out


def _fine(body):
    if 'mesh' not in body:
        body['mesh'] = _mesh(body['solid'], 0.005, 0.05)
    return body['mesh']


def _closed(body):
    """A body's fine mesh for boolean work, or None where it does not close."""
    if 'closed' not in body:
        body['closed'] = _manifold(_fine(body))
    return body['closed']


def _on_surface(points, body):
    """Whether every one of the points lies on a body's surface, within EXACT_MM: screened on a fine mesh, whose facets
    may stand a few hundredths off a curved face, and measured on the exact faces where the screen cannot say."""
    import trimesh
    from build123d import Compound, Vertex
    unsure = []
    for some in (points[k:k + 256] for k in range(0, len(points), 256)):       # in batches: the screen's memory grows with them
        off = trimesh.proximity.closest_point(_fine(body), some)[1]
        unsure += some[off > EXACT_MM].tolist()
        if (off > 10 * EXACT_MM).any() or len(unsure) > 500:
            return False
    skin = Compound(body['solid'].faces()) if unsure else None      # a solid has no distance inside it
    return all(skin.distance_to(Vertex(*q)) <= EXACT_MM for q in unsure)


def _turns(a, b, mirror):
    """Turns about the centre of mass that may lay solid a on solid b: by their principal axes, then, for a shape too
    regular for those (a round or square plate with one small dot), by pairs of corners equally far from the centre and
    from each other, one corner for each distance, the rarest first. With mirror, the same with a reflected."""
    for signs in np.ndindex(2, 2, 2):
        turn = b['axes'] @ np.diag(1.0 - 2.0 * np.array(signs)) @ a['axes'].T
        if (np.linalg.det(turn) < 0) == mirror:
            yield turn
    flip = np.diag([-1.0 if mirror else 1.0, 1.0, 1.0])
    A, B = (a['corners'] - a['com']) @ flip, b['corners'] - b['com']
    if len(A) < 2 or len(B) < 2:
        return
    ra, rb = np.linalg.norm(A, axis=1), np.linalg.norm(B, axis=1)
    alike = np.abs(ra[:, None] - rb[None]) <= 1e-3
    order = [i for i in np.lexsort((-ra, alike.sum(axis=1))) if alike[i].any() and ra[i] > 0.1 * ra.max()]

    def unlike(corners, *distances):
        kept = []
        for i in corners:
            if all(max(abs(d[i] - d[k]) for d in distances) > 1e-3 for k in kept):
                kept.append(i)
        return kept[:4]

    def frame(p, q):
        e1, e3 = p / np.linalg.norm(p), np.cross(p, q)
        e3 = e3 / np.linalg.norm(e3)
        return np.stack([e1, np.cross(e3, e1), e3], axis=1)
    tried = 0
    for i in unlike(order, ra):
        from_i = np.linalg.norm(A - A[i], axis=1)
        for j in unlike([j for j in order if np.linalg.norm(np.cross(A[i], A[j])) > 0.2 * ra[i] * ra[j]], ra, from_i):
            for k in np.flatnonzero(alike[i]):
                apart = np.linalg.norm(B - B[k], axis=1) - from_i[j]
                for m in np.flatnonzero(alike[j] & (np.abs(apart) <= 1e-3)):
                    tried += 1
                    if tried > 150:
                        return
                    yield frame(B[k], B[m]) @ frame(A[i], A[j]).T @ flip


def _slack(volume):
    return EXACT_MM3 + 1e-7 * volume


def _matching_properties(a, b):
    return (abs(a['volume'] - b['volume']) <= _slack(b['volume']) and abs(a['area'] - b['area']) <= 1e-5 * b['area']
            and np.abs(a['moments'] - b['moments']).max() <= 1e-5 * b['moments'][-1])


def _same_solid(a, b, mirror=False):
    """Whether a rigid move (with mirror, a reflection) lays solid a exactly on solid b, and the bodies a was fused from,
    where it was, along the surfaces of those b is made of, each of them once."""
    if not _matching_properties(a, b):
        return False
    failed = []
    for turn in _turns(a, b, mirror):
        if any(np.abs(turn - other).max() < 1e-5 for other in failed):      # the corners of a regular shape give one turn many times
            continue
        failed.append(turn)
        lay = lambda points: (points - a['com']) @ turn.T + b['com']
        pairs = [(lay(a['points']), b), ((b['points'] - b['com']) @ turn + a['com'], a)] + ([(lay(a['inner']), b['made_of'])] if a['inner'] is not None else [])
        if all(_on_surface(q[::len(q) // 12 + 1], c) for q, c in pairs) and all(_on_surface(q, c) for q, c in pairs) and _once(a, b, turn):
            return True
    return False


def _deep(rest):
    """Points inside what one closed mesh has beyond another, wherever that is about EXACT_MM thick or more: the corners of
    what is left where it meets itself moved to the corners of a cube that wide. Each place answers for itself: held to
    its whole volume and surface, a dot is lost beside a large body's skin of mesh error, or beside another overlap."""
    left = rest
    for corner in np.ndindex(2, 2, 2):
        if left.volume() <= EXACT_MM3:
            return np.zeros((0, 3))
        left = left ^ rest.translate((np.array(corner) - 0.5) * EXACT_MM)
    return np.asarray(left.to_mesh64().vert_properties)[:, :3] if left.volume() > EXACT_MM3 else np.zeros((0, 3))


def _once(a, b, turn):
    """Whether the bodies solid a was fused from, laid on b, are each accounted for by parts of b of their own. Bodies
    that share no place fill a exactly once. Where they overlap, the parts must too: every body is a part, or several
    fused, or one of the cuts left over from the rest; one more body in the overlap of two parts is one too many. Every
    place answers for itself: a sum over a whole body, or a share of it, has room for a dot shown twice."""
    import manifold3d as mf
    bodies, parts = a.get('bodies', []), b.get('bodies') or [b]
    if not bodies:
        return True
    apart = sum(float(x['solid'].volume) for x in bodies) <= a['volume'] + _slack(a['volume'])      # but for what that slack may hide
    if any(_closed(x) is None for x in bodies):
        return len(set(b.get('filaments', []))) <= 1 and apart and all(_overlap(x['solid'], y['solid'])[0] <= EXACT_MM3 for k, x in enumerate(bodies) for y in bodies[:k])
    move = np.column_stack([turn, b['com'] - turn @ a['com']])
    lay = lambda x: {'closed': _closed(x).transform(move), 'holds': lambda q: x['solid'].is_inside(tuple((q - b['com']) @ turn + a['com']))}
    stay = lambda x: {'closed': _closed(x), 'holds': lambda q: x['solid'].is_inside(tuple(q))}
    join = lambda some: mf.Manifold.batch_boolean([x['closed'] for x in some], mf.OpType.Add)

    # The meshes say where to look; the exact solids decide, for two meshes of one curved face may stand further apart
    # than a layer is thick.
    def over(rest, some, others):
        """Whether some bodies fill a place in the rest more often than others do."""
        times = lambda x, q: sum(y['holds'](q) for y in x)
        return any(times(some, q) > times(others, q) for q in _deep(rest))

    def within(some, others):
        """Whether the others fill every place that some bodies fill."""
        whole = join(some)
        rest = whole - join(others)
        return rest.volume() <= 0.01 * whole.surface_area() and not any(any(x['holds'](q) for x in some) and not any(y['holds'](q) for y in others) for q in _deep(rest))

    def layers(some):
        """The regions two or more of the bodies fill, three or more, and so on."""
        levels = []
        for solid in (x['closed'] for x in some):
            for i, covered in enumerate(levels):
                overlap = covered ^ solid
                levels[i] = covered + solid
                if overlap.volume() <= EXACT_MM3:
                    break
                solid = overlap
            else:
                levels.append(solid)
        return levels[1:]

    shown, whole = [lay(x) for x in bodies], [{'holds': lambda q: b['solid'].is_inside(tuple(q))}]
    # A split of one material may be recut anywhere inside that material. A body
    # crossing a material boundary must be made of complete printed parts. Rim
    # samples alone miss a moved insert flush with two existing layer planes.
    channels = b.get('filaments', [])
    if len(set(channels)) > 1:
        if any(_closed(x) is None for x in parts):
            return False
        printed = [stay(x) for x in parts]
        stock = [[y for y, number in zip(printed, channels) if number == channel] for channel in sorted(set(channels))]
        for x in shown:
            if any(within([x], group) for group in stock):
                continue
            entire = [y for y in printed if within([y], [x])]
            if not entire or not within([x], entire):
                return False
    shared = layers(shown)
    if apart and not any(over(x, shown, whole) for x in shared):
        return True
    if any(_closed(x) is None for x in parts):
        return False
    free = [stay(x) for x in parts]
    # A fused base can contain a tiny pad that is also shown separately: no place may be filled more often than b's parts fill it.
    available = layers(free)
    if any(over(x - available[k] if k < len(available) else x, shown, free) for k, x in enumerate(shared)):
        return False
    left = []
    for x in shown:
        part = next((k for k, y in enumerate(free) if within([x], [y]) and within([y], [x])), None)
        if part is None:
            left.append(x)
        else:
            del free[part]
    cuts = []
    for x in left:
        mine = sorted((y for y in free if within([y], [x])), key=lambda y: -y['closed'].volume())
        if not mine or not within([x], mine):
            cuts.append(x)
            continue
        for y in mine[::-1]:                    # a part the body does not need may be shown by another one
            others = [z for z in mine if z is not y]
            if others and within([x], others):
                mine = others
        free = [y for y in free if not any(y is z for z in mine)]
    if not cuts:
        return True
    mine = [y for y in free if within([y], cuts)]       # what is left has to fill whole parts, once
    return bool(mine) and within(cuts, mine) and not any(over(x, cuts, whole) for x in layers(cuts))


def _pieces(step, project):
    """What a 3MF project prints: every separate solid of each object in build()'s STEP, with the names and the total
    volume of the parts it is made of (more than its own volume where they overlap)."""
    from build123d import import_step
    objects = json.loads(Path(str(project) + '.project.json').read_text())['objects']
    parts = import_step(str(Path(str(project) + '.parts') / 'parts.step')).children      # by order: STEP gives copies of one shape one label
    if len(step.children) != len(objects) or len(parts) != sum(len(o['parts']) for o in objects):
        raise ValueError('the STEP files do not hold one body per object and part of the 3MF project')
    pieces = []
    for obj, body in zip(objects, step.children):
        solids = _solids(body)
        solids = list(solids[0].fuse(*solids[1:]).solids()) if len(solids) > 1 else solids
        members = [(p['name'], s, p['filament']) for p in obj['parts'] for s in _solids(parts[p['stl']])]
        for solid in solids:
            mine = members if len(solids) == 1 else [m for m in members if _overlap(m[1], solid)[0] > 0.5 * m[1].volume]
            pieces.append({**_exact(solid, [m[1] for m in mine]), 'object': obj['name'],
                           'filaments': [m[2] for m in mine], 'parts': [m[:2] for m in mine], 'most': max(float(solid.volume), sum(float(m[1].volume) for m in mine))})
    return pieces


def _as_printed(solids, pieces):
    """use()'s part bodies as the pieces a 3MF project prints: ([(object, solid)], None), or (bodies, what is wrong). use() may show
    an object's parts one by one, some of them fused, or as one body, and separate objects may touch in it, so the
    bodies are sorted by what they make: a set of touching bodies that fuses into exactly one printed piece may be that
    piece, and every body and every piece must be taken once. Nothing is let through on a likeness: a second colour
    left out, slipped or shown twice is far smaller than SAME_SHAPE. What use() has fused has no inner boundary left to
    check: a flush second colour is held to its place only where use() shows it as a body."""
    kinds, kind_of = [], []                 # pieces that are the same solid are told apart by nothing
    for p in pieces:
        kind = next((k for k, q in enumerate(kinds) if abs(p['most'] - q['most']) <= _slack(q['most']) and _same_solid(p, q) and _same_solid(q, p)), len(kinds))
        kinds += [p] if kind == len(kinds) else []
        kind_of.append(kind)
    volume = [float(s.volume) for s in solids]
    weigh = lambda bodies: sum(volume[i] for i in bodies)
    fits = lambda bodies: [k for k, q in enumerate(kinds) if q['volume'] - _slack(q['volume']) <= weigh(bodies) <= q['most'] + _slack(q['volume'])]
    most = max(q['most'] + _slack(q['volume']) for q in kinds)
    lo, hi = (np.array([tuple(getattr(s.bounding_box(), end)) for s in solids], float) for end in ('min', 'max'))
    # Which bodies may touch, on fine meshes: a near miss only costs a try, the fuse decides.
    touch, closed = [set() for _ in solids], {}
    def manifold(i):
        if i not in closed:
            closed[i] = _manifold(_fine({'solid': solids[i]}))
        return closed[i]
    def touching(i, j):
        a, b = manifold(i), manifold(j)
        return a is None or b is None or a.min_gap(b, 0.2) < 0.1 or (a ^ b).volume() > 0
    for i in range(len(solids)):
        for j in np.flatnonzero(((lo[:i] <= hi[i] + 1e-3) & (hi[:i] >= lo[i] - 1e-3)).all(axis=1)).tolist():
            if touching(i, j):
                touch[i].add(j); touch[j].add(i)
    # A body that is no piece by itself and touches one other (a letter let into a plate) prints with that one.
    nodes = [frozenset([i]) for i in range(len(solids))]
    beside = lambda node: [n for n in nodes if n != node and any(touch[i] & n for i in node)]
    while (lone := next(((n, by[0]) for n in nodes if not fits(n) and len(by := beside(n)) == 1), None)) is not None:
        nodes = [n for n in nodes if n not in lone] + [lone[0] | lone[1]]
    near = {n: beside(n) for n in nodes}
    fuse = lambda bodies: list(bodies[0].fuse(*bodies[1:]).solids()) if len(bodies) > 1 else bodies
    made = {}                               # a set of bodies: the one solid they fuse into, or None

    def gather(joining):
        """Fuse every set of touching bodies that weighs as much as a piece, joining only these; whether all were tried."""
        seen, todo = set(), [frozenset([n]) for n in joining]
        while todo:
            group = todo.pop()
            bodies = frozenset().union(*group)
            if group in seen or weigh(bodies) > most:
                continue
            if len(seen) >= GROUPS or len(made) >= FUSED + len(solids):
                return False
            seen.add(group)
            if bodies not in made and fits(bodies):
                one = fuse([solids[i] for i in sorted(bodies)])
                made[bodies] = _exact(one[0], [solids[i] for i in sorted(bodies)]) if len(one) == 1 else None
            todo += [group | {n} for g in group for n in near[g] if n in joining and n not in group]
        return True

    def cover(mirror=False):
        """The solids that make up every piece and use every body, or None, and every set that makes a piece."""
        places = [(bodies, k, body['solid']) for bodies, body in made.items() if body is not None
                  for k in fits(bodies) if _same_solid(body, kinds[k]) or (mirror and _same_solid(body, kinds[k], True))]
        want, tries = [kind_of.count(k) for k in range(len(kinds))], [GROUPS]

        def rest(free):
            tries[0] -= 1
            if not free or tries[0] < 0:
                return None if any(want) or free else []
            first = min(free)
            for bodies, k, solid in places:
                if first in bodies and bodies <= free and want[k]:
                    want[k] -= 1
                    found = rest(free - bodies)
                    want[k] += 1
                    if found is not None:
                        return [(k, solid)] + found
            return None
        return rest(frozenset(range(len(solids)))), places

    for i in range(len(solids)):
        if fits([i]):
            made[frozenset([i])] = _exact(solids[i])
    # First only bodies that are no piece themselves are joined; whole pieces join into others (dominoes) if that fails.
    gather([n for n in nodes if not fits(n)] + [n for n in nodes if len(n) > 1 and fits(n)])
    found, places = cover()
    all_tried = True
    if found is None:
        all_tried = gather(nodes)
        found, places = cover()
    if found is not None:
        called = [[p['object'] for p, kind in zip(pieces, kind_of) if kind == k] for k in range(len(kinds))]
        return [(called[k].pop(0), solid) for k, solid in found], None
    whole = [('the part', solid) for solid in fuse(solids)]                    # one skin, so that no contact is measured twice
    same = '(the same bodies, moved into the pose it is used in)'
    if cover(mirror=True)[0] is not None:
        return whole, ('the part in use() is a mirror image of the part build() exports, which no rigid move can produce', 'using only translations and rotations (do not mirror it)')
    if not all_tried:
        return whole, ('too many bodies touch in use() to tell which of them print as one piece', same)
    # What to say: the pieces that are there, then what is left of the bodies and of the pieces.
    free, gone = set(range(len(solids))), list(range(len(pieces)))
    for bodies, k, _ in sorted(places, key=lambda place: -len(place[0])):
        piece = next((g for g in gone if kind_of[g] == k), None)
        if piece is not None and bodies <= free:
            free -= bodies; gone.remove(piece)
    names = lambda items: ', '.join(dict.fromkeys(items))[:200]
    if not gone:
        return whole, (f'use() shows {len(free)} more bod{"y" if len(free) == 1 else "ies"} than build() prints', same)
    absent, known = [(name, _exact(s)) for g in gone for name, s in pieces[g]['parts']], 0
    for i in free:
        body = _exact(solids[i])
        part = next((n for n, (_, q) in enumerate(absent) if _same_solid(body, q)), None)
        if part is not None:
            del absent[part]; known += 1
    if known == len(free) and absent:
        return whole, (f'use() leaves out {names(name for name, _ in absent)}', same)
    return whole, (f'use() does not show {names(pieces[g]["object"] for g in gone)} as printed', same)


def _one_print(bodies, shape):
    """The pairs of bodies that touch or overlap in use() just as two solids of build()'s own shape do: one print."""
    def met(a, b):
        if not _near(a, b, 0.01):
            return None
        shared = float((a['closed'] ^ b['closed']).volume()) if a['closed'] and b['closed'] else _overlap(a['solid'], b['solid'])[0]
        p = _patch([b['mesh']], a['mesh'], 0.01)
        area = p['area'] if p else 0.0
        return np.array([*sorted(float(q['solid'].volume) for q in (a, b)), shared, area]) if shared > INSIDE_MM3 or area >= FACE_MM2 else None
    pairs = lambda some: {(i, j): m for i, a in enumerate(some) for j, b in enumerate(some) if i < j and (m := met(a, b)) is not None}
    found = pairs(bodies)
    printed = list(pairs([_body('', q) for q in _solids(shape)]).values()) if found else []
    out = set()
    for pair, m in found.items():
        same = next((k for k, q in enumerate(printed) if (np.abs(m - q) <= SAME_SHAPE * q + 1.0).all()), None)
        if same is not None:
            out.add(pair)
            del printed[same]
    return out


def _body(name, solid, tol=0.05):
    mesh = _mesh(solid, tol)
    return {'name': name, 'solid': solid, 'mesh': mesh, 'closed': _manifold(mesh)}


def evaluate(use_step, compiled, built=None, pieces=None):
    """Each requirement's status on the use() assembly, the computed loads at the mounts, and what blocks ready. The part
    in use() is held to built, the signature() of build()'s shape, or to pieces, what build()'s 3MF project prints."""
    from build123d import Compound, import_step, CenterOf
    results, loads, notes = [], [], []
    for name, problem in compiled['requirements']:
        results.append({'requirement': name, 'status': 'fail' if problem else 'pass', 'says': problem or 'stated', **({'fix': problem} if problem else {})})
    needs = compiled['holds'] or compiled['mounts'] or compiled['user'] is not None
    failed = Path(str(use_step)[:-len('.use.step')] + '.use.error')
    if failed.exists():
        results.append({'requirement': 'use', 'status': 'not_modelled', 'says': 'use() failed: ' + failed.read_text()[:300],
                        'fix': 'Fix use() (it raised ' + failed.read_text()[:200] + '); it must return a Compound of the part with labelled held:<name> and world:<name> solids'})
        return results, loads, notes
    if not use_step.exists():
        if needs:
            results.append({'requirement': 'use', 'status': 'not_modelled', 'says': 'no use(): the loads cannot be computed',
                            'fix': 'Define use() beside build(): return Compound(children=[...]) of the part as it is used (Z up, gravity -Z) with each held object as held:<name> and each surface it meets as world:<name>, touching where they really touch, so the loads can be computed'})
        return results, loads, notes
    shape = import_step(str(use_step))
    kids = list(shape.children) if isinstance(shape, Compound) else []
    role = lambda c: (c.label or '').split(':', 1)
    held = {role(c)[1]: c for c in kids if role(c)[0] == 'held' and len(role(c)) == 2}
    world = {role(c)[1]: c for c in kids if role(c)[0] == 'world' and len(role(c)) == 2}
    called = lambda c, k: c.label if c.label and c.label not in ('COMPOUND', 'SOLID') else f'part body {k}'     # what STEP calls one with no label
    part = [(called(c, k), s) for k, c in enumerate(kids, 1) if role(c)[0] not in ('held', 'world') for s in c.solids()] or ([] if kids else [('the part', s) for s in shape.solids()])
    if not part:
        results.append({'requirement': 'use', 'status': 'not_modelled', 'says': 'use() returned no part bodies besides held: and world: ones',
                        'fix': 'Return the part itself in use() too, beside its held: and world: bodies (label it anything else)'})
        return results, loads, notes
    if pieces is not None:
        part, wrong = _as_printed([s for _, s in part], pieces)
        if wrong:
            results.append({'requirement': 'use is the built part', 'status': 'fail', 'says': wrong[0],
                            'fix': f'Build the part in use() from the parts build() adds to project_3mf(), each object\'s parts fused into one body {wrong[1]}: {wrong[0]}, so nothing checked in use() is the part that prints'})
    names = [name for name, _ in part]
    bodies = [_body(name if names.count(name) == 1 else f'{name} ({names[:k + 1].count(name)})', s) for k, (name, s) in enumerate(part)]
    part = [s for _, s in part]
    part_shape = Compound(children=part) if len(part) > 1 else part[0]
    part_mesh = _mesh(part_shape)
    vol = sum(s.volume for s in part)
    build_volume = built['volume'] if built else None
    if build_volume and abs(vol - build_volume) > SAME_SHAPE * build_volume + 1.0:
        results.append({'requirement': 'use is the built part', 'status': 'fail', 'says': f'the part in use() is {vol:.0f} mm^3, the part build() exports {build_volume:.0f} mm^3',
                        'fix': f'Build the part in use() from build() (the same bodies, moved into the pose it is used in): its {vol:.0f} mm^3 is not the {build_volume:.0f} mm^3 build() exports, so nothing checked in use() is the part that prints'})
    elif build_volume:
        # Match solids one by one so multi-solid parts (e.g. two wall brackets) may move independently into their used
        # spacing, while still verifying every solid's volume, area, principal moments and chiral handedness (no mirror).
        mine = signature(part_shape)
        b_solids = built.get('solids')
        u_solids = mine.get('solids')
        if b_solids is not None and u_solids is not None:
            if len(u_solids) != len(b_solids):
                results.append({'requirement': 'use is the built part', 'status': 'fail',
                                'says': f'the part in use() has {len(u_solids)} solid(s) against {len(b_solids)} in build()',
                                'fix': f'Build the part in use() from build() (the same bodies, moved into the pose it is used in): its shape is not the shape build() exports ({len(u_solids)} solid(s) instead of {len(b_solids)}), so nothing checked in use() is the part that prints'})
            else:
                proper_adj, any_adj = [], []
                for us in u_solids:
                    p_edges, a_edges = [], []
                    for j, bs in enumerate(b_solids):
                        if not _moments_close(us, bs):
                            continue
                        if _rigid_fit_ok(bs, us, mirror=False):
                            p_edges.append(j)
                            a_edges.append(j)
                        elif _rigid_fit_ok(bs, us, mirror=True):
                            a_edges.append(j)
                    proper_adj.append(p_edges)
                    any_adj.append(a_edges)
                if _bipartite_match(proper_adj, len(b_solids)) < len(b_solids):
                    if _bipartite_match(any_adj, len(b_solids)) == len(b_solids):
                        results.append({'requirement': 'use is the built part', 'status': 'fail',
                                        'says': 'the part in use() is a mirror image of the part build() exports, which no rigid move can produce',
                                        'fix': 'Build the part in use() from build() using only translations and rotations (do not mirror it): a mirrored chiral part is not the shape build() exports, so nothing checked in use() is the part that prints'})
                    else:
                        results.append({'requirement': 'use is the built part', 'status': 'fail',
                                        'says': f'the part in use() has {vol:.0f} mm^3 like the part build() exports, but {mine["area"]:.0f} mm^2 of surface against {built["area"]:.0f} mm^2 and other moments of inertia',
                                        'fix': f'Build the part in use() from build() (the same bodies, moved into the pose it is used in): its shape is not the shape build() exports ({mine["area"]:.0f} mm^2 of surface, not {built["area"]:.0f} mm^2, though both are {vol:.0f} mm^3), so nothing checked in use() is the part that prints'})
        else:
            off = lambda a, b: abs(a - b) > SAME_SHAPE * abs(b) + 1e-6 * max(built['moments'][-1], 1.0)
            if abs(mine['area'] - built['area']) > SAME_SHAPE * built['area'] + 1.0 or any(off(a, b) for a, b in zip(mine['moments'], built['moments'])):
                results.append({'requirement': 'use is the built part', 'status': 'fail',
                                'says': f'the part in use() has {vol:.0f} mm^3 like the part build() exports, but {mine["area"]:.0f} mm^2 of surface against {built["area"]:.0f} mm^2 and other moments of inertia',
                                'fix': f'Build the part in use() from build() (the same bodies, moved into the pose it is used in): its shape is not the shape build() exports ({mine["area"]:.0f} mm^2 of surface, not {built["area"]:.0f} mm^2, though both are {vol:.0f} mm^3), so nothing checked in use() is the part that prints'})
    as_built = all(r['requirement'] != 'use is the built part' for r in results)
    one = _one_print(bodies, built['shape']) if built else set()
    for i, j in [(i, j) for i in range(len(bodies)) for j in range(i + 1, len(bodies)) if (i, j) not in one] if as_built else ():
        sunk = _sunk(bodies[i], bodies[j])
        if sunk:                        # no two pieces fill one place: their contact and their weight would count twice
            a, b, volume, depth = bodies[i]['name'], bodies[j]['name'], *sunk
            results.append({'requirement': f'{a} and {b} are apart', 'status': 'fail', 'says': f'{volume:.0f} mm^3 of {a} and {b} is the same space in use(), about {depth:.1f} mm deep',
                            'fix': f'Move {a} and {b} apart in use(), to where the two printed pieces really sit: {volume:.0f} mm^3 of them is the same space (about {depth:.1f} mm deep), and no two pieces can fill one place'})
    part_com = np.array(list(part_shape.center(CenterOf.MASS)), float) if vol > 0 else part_mesh.center_mass
    things = []                         # the held bodies use() shows
    for h in compiled['holds']:
        body = held.get(h['body']) or held.get(h['body'].replace(' ', '_'))      # STEP writes a space so
        if body is None:
            results.append({'requirement': f'holds {h["body"]}', 'status': 'not_modelled', 'says': f'use() has no held:{h["body"]} body',
                            'fix': f'Model the {h["body"]} at its real size where it sits on the part, as held:{h["body"]} in use(), so its weight is carried through the part'})
            continue
        gap = float(body.distance_to(part_shape))
        ok = gap <= TOUCH_MM
        results.append({'requirement': f'holds {h["body"]}', 'status': 'pass' if ok else 'fail',
                        'says': f'held:{h["body"]} sits on the part ({gap:.2f} mm)' if ok else f'held:{h["body"]} is {gap:.1f} mm from the part: nothing carries it',
                        **({} if ok else {'fix': f'Put held:{h["body"]} where it really rests on the part in use() (it is {gap:.1f} mm away), or make the part reach it'})})
        if ok:
            # distance_to() is 0 for a body inside the part too: a phone sunk into its cradle's back touches nothing it rests on.
            try:
                inside, depth = _overlap(body, part_shape, part_mesh)
            except Exception as e:   # a measurement that failed proves nothing: it blocks ready
                results.append({'requirement': f'held {h["body"]} is outside the part', 'status': 'not_modelled', 'says': f'the overlap of held:{h["body"]} and the part could not be measured ({type(e).__name__})',
                                'fix': f'Model held:{h["body"]} as one closed solid resting on the part in use(); the engine could not measure whether it is inside the part'})
            else:
                # Maximum penetration depth catches a local deep spike diluted by a wide shallow contact; share-of-body
                # catches a thin body buried whole inside a slab. No real resting contact comes near half.
                buried = inside > INSIDE_SHARE * float(body.volume)
                if inside > INSIDE_MM3 and (depth > INSIDE_MM or buried):
                    results.append({'requirement': f'held {h["body"]} is outside the part', 'status': 'fail',
                                    'says': f'{inside:.0f} mm^3 of held:{h["body"]} is inside the part ({"most of it" if buried else f"about {depth:.1f} mm deep"})',
                                    'fix': f'Move held:{h["body"]} out of the part in use() so it rests on the part\'s surface: {inside:.0f} mm^3 of it is inside the part ({"most of it" if buried else f"about {depth:.1f} mm deep"}), and a part cannot carry what it overlaps'})
        cm3 = float(body.volume) / 1000.0
        density = float(h['mass_g']) / cm3 if cm3 > 0 else float('inf')
        if not HELD_DENSITY[0] <= density <= HELD_DENSITY[1]:
            results.append({'requirement': f'held {h["body"]} size and mass', 'status': 'fail', 'says': f'{h["mass_g"]:g} g in {cm3:.1f} cm^3 of held:{h["body"]} is {density:.2f} g/cm^3',
                            'fix': f'Model the {h["body"]} at its real size and mass: {h["mass_g"]:g} g in the {cm3:.1f} cm^3 held:{h["body"]} is {density:.2f} g/cm^3, outside {HELD_DENSITY[0]} to {HELD_DENSITY[1]:g} g/cm^3 for real objects'})
        n, face, com = _held_face(body, part_com)
        things.append({**_body(h['body'], body), 'mass': float(h['mass_g']), 'com': com, 'normal': n, 'face': face})
    held_faces = [(t['name'], t['normal'], t['face']) for t in things]
    surfaces = {name: _mesh(world[name], 0.1) for m in compiled['mounts'] for name in {m['body'], m['body'].replace(' ', '_')} if name in world}
    stood = {k: [p['normal'] / max(p['flat'], 1e-9) for surface in surfaces.values() if (p := _patch([b['mesh']], surface))] for k, b in enumerate(bodies)}
    standing = {k: ways for k, ways in stood.items() if ways}
    hangs = _hangs(bodies, things, standing, one) if standing else None
    structures, doubts = (hangs['structures'], hangs['doubts']) if standing else ([list(range(len(bodies)))], [[]])
    patches = []                        # (mount, patch, structure)
    for mnt in compiled['mounts']:
        body = world.get(mnt['body']) or world.get(mnt['body'].replace(' ', '_'))
        if body is None:
            results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'not_modelled', 'says': f'use() has no world:{mnt["body"]} body',
                            'fix': f'Model the {mnt["body"]} as world:{mnt["body"]} in use(): a solid slab where it really is, touching the part where it {"is taped" if mnt["by"] == "tape" else "rests" if mnt["by"] == "rests" else "meets it"}, so the {mnt["by"]} mount can be checked'})
            continue
        surface = surfaces[mnt['body'] if mnt['body'] in world else mnt['body'].replace(' ', '_')]
        met = [(g, _patch([bodies[k]['mesh'] for k in group if k < len(bodies)], surface, taken=[q for m, q, _ in patches if m['by'] == mnt['by']])) for g, group in enumerate(structures)]
        met = [(g, p) for g, p in met if p]
        if not met:
            if any(_patch([b['mesh']], surface) for b in bodies):       # one contact named twice carries once
                results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'pass', 'says': f'the part touches world:{mnt["body"]} only where another {mnt["by"]} mount already counts'})
                continue
            results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'not_modelled', 'says': f'the part does not touch world:{mnt["body"]} in use(): no contact, so no load path',
                            'fix': f'Move the part or world:{mnt["body"]} in use() so they touch where the part is {"taped" if mnt["by"] == "tape" else "held"} to it (within {PATCH_MM} mm)'})
            continue
        area = sum(p['area'] for _, p in met)
        results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'pass', 'says': f'{area:.0f} mm^2 of the part touches world:{mnt["body"]} ({mnt["by"]})'})
        if mnt['by'] in ('tape', 'rests'):
            level = [p for _, p in met if p['flat'] >= FLAT]
            if len(level) < len(met) and mnt['by'] == 'tape':     # tape fails closed: a curved or folded contact has no stress the engine can compute
                results.append({'requirement': f'tape on {mnt["body"]}', 'status': 'not_modelled', 'says': f'the taped contact on world:{mnt["body"]} is not one flat patch',
                                'fix': f'Model the taped contact as one flat patch per mount, on a flat world body: the part meets world:{mnt["body"]} on surfaces that are not one plane, so the tape cannot be checked'})
                continue
            if level:
                q = min((_surface(surface, p) for p in level), key=lambda q: q['area'])
                if q['area'] < WORLD_AREA * area or q['depth'] < WORLD_DEPTH_MM:
                    results.append({'requirement': f'world {mnt["body"]} is a surface', 'status': 'fail',
                                    'says': f'world:{mnt["body"]} spans {q["area"]:.0f} mm^2 in the contact plane and {q["depth"]:.1f} mm behind it, for a {area:.0f} mm^2 contact',
                                    'fix': f'Model the {mnt["body"]} as one slab where it really is, not a block shaped to the part: it spans {q["area"]:.0f} mm^2 in the contact\'s plane (needs at least {WORLD_AREA:g} times the {area:.0f} mm^2 contact) and {q["depth"]:.1f} mm behind it (needs {WORLD_DEPTH_MM:g})'})
        patches += [(mnt, p, g) for g, p in met]
    # A load does not cross a gap, and a piece in the air is no counterweight: each needs something real that carries it.
    if standing and as_built:
        n, carried, touching = len(bodies), hangs['carried'], hangs['touching']
        mounts = ' or '.join(dict.fromkeys(f'world:{m["body"]}' for m, _, _ in patches))
        words = lambda some: ' and '.join(dict.fromkeys(some))
        lost = [i for i in range(n) if i not in carried]
        while lost:
            some, todo = [], [lost[0]]
            while todo:                 # the pieces in the air that touch each other, as one
                i = todo.pop()
                if i in lost:
                    lost.remove(i); some.append(i); todo += touching[i]
            name = words(bodies[i]['name'] for i in some)
            gap, to = min((float(bodies[i]['solid'].distance_to(bodies[k]['solid'])), bodies[k]['name']) for i in some for k in carried if k < n)
            held_by = {j for i in some for j in touching[i] if j >= n}
            leans, on_it = (words('held:' + things[j - n]['name'] for j in sorted(held_by) if (j in carried) is ok) for ok in (True, False))
            unlisted = next((w for w, b in world.items() if w not in surfaces and any(_patch([bodies[i]['mesh']], _mesh(b, 0.1)) for i in some)), None)
            why = f'nothing carries {name}: {gap:.1f} mm from {to}, the nearest piece that reaches {mounts}' + (f', and only leaning on {leans}' if leans else '') + (f', so nothing carries {on_it} either' if on_it else '')
            results.append({'requirement': f'{name} carried', 'status': 'fail', 'says': why,
                            'fix': f'List world:{unlisted} in PURPOSE["mounts"], since it carries {name}' if unlisted else
                            f'Show {name} in use() where it really sits, face to face with the piece or mount that carries it, or model the bought pin, rod or screw that does as a held:<name> body with its mass in PURPOSE["holds"]: {why}'})
        pairs = lambda some: ', '.join(dict.fromkeys(f'{bodies[i]["name"]} and {bodies[j]["name"]}' for i, j in some))[:300]
        if hangs['joints']:
            notes.append(f'how the printed pieces that touch are joined, and whether the joints hold: {pairs(hangs["joints"])}')
        if hangs['beside']:
            notes.append(f'whether pieces that only lie side by side are joined; each was checked on its own contacts: {pairs(hangs["beside"])}')
        for j in sorted(hangs['unsupported']):
            name = 'held:' + things[j - n]['name']
            results.append({'requirement': f'support of {name}', 'status': 'not_modelled',
                            'says': 'the centre of mass is outside the support area or no bearing surface is reached',
                            'fix': f'Show how {name} is supported in use(): place contacts under its centre of mass or model the grip that prevents tipping'})
        for j, i in hangs['gripped']:
            notes.append(f'whether held:{things[j - n]["name"]} grips {bodies[i]["name"]}: only the close fit round it keeps the piece up')
    # The faces requirement: the held object's exposed face turned toward the person's eye.
    if compiled['user'] is not None:
        eye = np.array(compiled['user'], float)
        want = (compiled['faces'] or {}).get('body')
        if compiled['faces'] is not None and want is not None and want not in [h['body'] for h in compiled['holds']]:
            results.append({'requirement': f'faces user ({want})', 'status': 'not_modelled', 'says': f'faces names {want}, which is not in PURPOSE["holds"]',
                            'fix': f'Name in PURPOSE["faces"] the held body that must face the user ({", ".join(h["body"] for h in compiled["holds"]) or "none is listed"}), or list {want} in PURPOSE["holds"] and model it as held:{want}'})
        for name, n, face in held_faces:
            if compiled['faces'] is not None and want not in (None, name):
                continue
            to = eye - face
            dist = float(np.linalg.norm(to))
            if compiled['faces'] is not None:
                ang = math.degrees(math.acos(max(-1.0, min(1.0, float(n @ to) / max(dist, 1e-9)))))
                ok = ang <= compiled['within_deg']
                results.append({'requirement': f'faces user ({name})', 'status': 'pass' if ok else 'fail', 'angle_deg': round(ang, 1),
                                'says': f'{name}\'s exposed face is {ang:.0f} deg off the line to the user\'s eye (allowed {compiled["within_deg"]:.0f})',
                                **({} if ok else {'fix': f'Turn the {name} toward the user: its face is {ang:.0f} deg off the line to their eye (allowed {compiled["within_deg"]:.0f}). Aim it the way the bought products do, with a joint or an angled base, and show it aimed in use()'})})
            if isinstance(compiled['reach_mm'], (int, float)):
                ok = dist <= compiled['reach_mm']
                results.append({'requirement': f'reach ({name})', 'status': 'pass' if ok else 'fail', 'distance_mm': round(dist),
                                'says': f'{name} is {dist:.0f} mm from the user (allowed {compiled["reach_mm"]})',
                                **({} if ok else {'fix': f'Bring the {name} within reach: it is {dist:.0f} mm from the user (allowed {compiled["reach_mm"]})'})})
    if not patches or not compiled['mounts']:
        return results, loads, notes
    # Loads: gravity on everything, jolts along each axis, and a hand pressing each held object's exposed face.
    jolts = [('gravity', np.array([0, 0, -G]), None)]
    j = compiled['jolt_g']
    if j > 0:
        for k, axis in enumerate('XYZ'):
            for s in (1, -1):
                d = np.zeros(3); d[k] = s * j * G
                jolts.append((f'gravity + {j:g} g along {"+" if s > 0 else "-"}{axis}', np.array([0, 0, -G]) + d, None))
    def group(items):
        area = sum(p['area'] for _, p in items)
        return {'tri': np.concatenate([p['tri'] for _, p in items]), 'area': area,
                'centroid': sum(p['centroid'] * p['area'] for _, p in items) / area,
                'normal': sum(p['normal'] * p['area'] for _, p in items) / area}

    def rows(g, kind, loadings):
        """The reaction at one group of contacts, carried by that group alone, in every case of every loading: under
        gravity alone, then in the others."""
        c, area = g['centroid'], g['area']
        plane = _plane(g) if float(np.linalg.norm(g['normal'])) >= FLAT else None
        steady, brief = [], []
        for k, (label, gv, press), masses in ((k, case, masses) for masses, cases in loadings for k, case in enumerate(cases)):
            F, M = np.zeros(3), np.zeros(3)
            for _, mass, com in masses:
                f = gv * mass / 1000.0                                      # N
                F += f; M += np.cross(com - c, f) / 1000.0                  # N m
            if press is not None:
                F += press[1]; M += np.cross(press[0] - c, press[1]) / 1000.0
            R, MR = -F, -M * 1000.0                                         # the mount's reaction on the part (N, N mm)
            row = {'case': label, 'force_n': round(float(np.linalg.norm(F)), 2), 'moment_nm': round(float(np.linalg.norm(M)), 3)}
            if plane is not None:
                n, e1, e2, x, y, ixx, iyy, ixy = plane
                N = float(R @ n)                                            # + pulls the part onto the surface: the tape in tension
                shear = float(np.linalg.norm(R - N * n))
                if kind == 'tape':
                    det = ixy * ixy - iyy * ixx
                    a, b = ((np.linalg.solve([[ixy, iyy], [ixx, ixy]], [MR @ e1, -(MR @ e2)])) if abs(det) > 1e-9 else (0.0, 0.0))
                    peak = (N / area + a * x + b * y).max() * 1000.0          # kPa
                    twist = abs(float(MR @ n)) * float(np.sqrt(x * x + y * y).max()) / max(ixx + iyy, 1e-9) * 1000.0
                    row.update(peak_tension_kpa=round(float(max(peak, 0.0)), 1), shear_kpa=round(shear / area * 1000.0 + twist, 1))
                elif kind == 'rests':
                    press_in = -N                                           # the surface pushes back: positive when resting
                    if press_in <= 1e-9:
                        row.update(lifts=True)
                    else:
                        from shapely.geometry import MultiPoint, Point
                        xc, yc = -float(MR @ e2) / N, float(MR @ e1) / N
                        hull = MultiPoint(list(zip(x.tolist(), y.tolist()))).convex_hull
                        inside = hull.buffer(1e-6).contains(Point(xc, yc))
                        margin = hull.exterior.distance(Point(xc, yc)) if hasattr(hull, 'exterior') else 0.0
                        row.update(tips=not inside, tip_margin_mm=round(float(margin if inside else -margin), 1),
                                   slides=bool(shear > FRICTION * press_in + 1e-9))
            (brief if k else steady).append(row)
        return steady, brief, plane is not None

    def load(some, off):
        """The masses of some of a structure's bodies and the cases they are in, with what is off it held elsewhere."""
        mine, holds = [bodies[k] for k in sorted(some) if k < len(bodies)], [things[k - len(bodies)] for k in sorted(some) if k >= len(bodies)]
        weight = sum(float(b['solid'].volume) for b in mine)
        com = sum(np.array(list(b['solid'].center(CenterOf.MASS)), float) * float(b['solid'].volume) for b in mine) / weight
        masses = [('the part', weight * compiled['density'] / 1000.0, com)] + [(t['name'], t['mass'], t['com']) for t in holds]
        cases = jolts + ([(f'gravity + {compiled["press_n"]:g} N pressing {t["name"]}', np.array([0, 0, -G]), (t['face'], -t['normal'] * compiled['press_n'])) for t in holds] if compiled['press_n'] > 0 else [])
        elsewhere = ' and '.join(things[k - len(bodies)]['name'] for k in sorted(off) if k >= len(bodies))
        return masses, [(label + f' with {elsewhere} held elsewhere', *case) for label, *case in cases] if elsewhere else cases

    # A structure that touches no other carries its own weight and what it holds on its own contacts only.
    evaluated = set()
    loaded = [g for g in range(len(structures)) if any(q == g for _, _, q in patches)]
    for g in loaded:
        contacts = [(m, p) for m, p, q in patches if q == g]
        title = ' + '.join(dict.fromkeys(bodies[k]['name'] for k in structures[g] if k < len(bodies)))[:120]
        if len(doubts[g]) > DOUBTS:
            results.append({'requirement': f'what {title} carries', 'status': 'not_modelled', 'says': f'{len(doubts[g])} held bodies only touch {title} at a side, and other pieces too',
                            'fix': f'Show in use() what carries the held bodies that touch {title}: a piece each rests on, or one that fits closely round it (within {PATCH_MM} mm); {len(doubts[g])} of them only touch it at a side, and other pieces too'})
            continue
        # What nothing shows this structure to bear counts in full, and not at all: it may be the weight that keeps it down.
        every = set(structures[g])
        borne = [every.difference(*doubts[g]).union(*on) for some in range(len(doubts[g]), -1, -1) for on in itertools.combinations(doubts[g], some)]
        loadings = [load(some, every - some) for some in borne]
        of = f' ({title})' if len(loaded) > 1 else ''
        carry = lambda got: loads.extend(dict(r, part=title) if of else r for r in got)
        by, before = {}, len(loads)
        for m, p in contacts:
            by.setdefault(m['by'], []).append((m, p))
        alone = len(by) > 1             # other kinds share the load in reality; each kind checked here carries all of it
        tape = by.get('tape', [])
        if tape:
            sets = [tape] if float(np.linalg.norm(group(tape)['normal'])) >= FLAT else [[t] for t in tape]   # mounts in different planes: each alone
            for items in sets:
                names = ', '.join(m['body'] for m, _ in items)
                steady, brief, _ = rows(group(items), 'tape', loadings)
                carry(steady + brief if len(sets) == 1 else [dict(r, mount=names) for r in steady + brief])
                area = sum(p['area'] for _, p in items)
                stress = lambda r: max(r['peak_tension_kpa'], r['shear_kpa'])
                sustained, short = max(steady, key=stress), max(brief, key=stress, default=None)
                whole = ' (the whole load on the tape: the other mounts are not counted)' if alone or len(sets) > 1 else ''
                for row, limit, word in ((sustained, TAPE_SUSTAINED_KPA[compiled['environment']], 'sustained'), (short, TAPE_SHORT_KPA, 'short-term')):
                    if row is None:
                        continue
                    ok = stress(row) <= limit
                    results.append({'requirement': f'tape on {names}, {word}{of}', 'status': 'pass' if ok else 'fail',
                                    'says': f'{row["case"]}: peak tension {row["peak_tension_kpa"]} kPa, shear {row["shear_kpa"]} kPa over {area:.0f} mm^2 (allowed {limit:g} kPa {word}; 3M VHB){whole}',
                                    **({} if ok else {'fix': f'Spread the tape or bring the load closer to it: {row["case"]} puts {stress(row)} kPa on the tape (allowed {limit:g} kPa {word}). A broader or taller pad, a shorter stand-off or a lighter part lowers it'})})
        if 'rests' in by and not alone:
            names = ', '.join(m['body'] for m, _ in by['rests'])
            steady, brief, flat = rows(group(by['rests']), 'rests', loadings)
            got = steady + brief
            carry(got)
            if flat:
                bad = [f'{row["case"]}: ' + ' and '.join(w for w, flag in (('lifts off', row.get('lifts')), ('tips over', row.get('tips')), ('slides', row.get('slides'))) if flag)
                       for row in got if row.get('lifts') or row.get('tips') or row.get('slides')][:12]
                least = min((row.get('tip_margin_mm', 0) for row in got), default=0)
                results.append({'requirement': f'rests on {names}{of}', 'status': 'fail' if bad else 'pass',
                                'says': '; '.join(bad) if bad else f'stays put in every case, the load at least {least} mm inside its footprint',
                                **({'fix': 'Widen or lengthen the base under the load, move the load over it, or add weight: ' + '; '.join(bad)} if bad else {})})
            else:
                notes.append(f'whether the part tips on {names}: it rests on surfaces that are not one plane')
        elif 'rests' in by:
            notes.append('whether the part tips or slides where it rests: it also has other kinds of mount, which share the load')
        for kind in [k for k in by if k not in ('tape', 'rests')]:
            names = ', '.join(m['body'] for m, _ in by[kind])
            if len(loads) == before:
                steady, brief, _ = rows(group(by[kind]), kind, loadings)
                carry(steady + brief)
            notes.append(f'the strength of the {kind} interface on {names}: its loads are computed (purpose.loads), its capacity is not')
        if len(loads) > before:
            evaluated.add(g)
    for j in sorted({k for units in doubts for unit in units for k in unit if k >= len(bodies)}):
        maybe = {i for i, units in enumerate(doubts) if any(j in unit for unit in units)}
        if maybe <= evaluated:
            name = 'held:' + things[j - len(bodies)]['name']
            notes.append(f'which of the pieces that touch {name} carries it: each possible carrier was checked with all of it and with none')
    return results, loads, notes


def inspect_purpose(request, built=None):
    """The purpose block of a solid result, or None where applies() says there is nothing to hold the run to."""
    base = Path(request['output']) / request['name']
    project = Path(str(base) + '.project.json').exists()
    if not applies(request, project):
        return None
    p, error = read(request['script'])
    if p is None:
        why = (f'Fix PURPOSE: {error}' if error else 'Add PURPOSE = {"for": ..., "modelled_on": ...} beside P: what the part is for in the person\'s words and the bought product it follows (plus holds, mounts and use() when it carries something), so its use can be checked')
        return {'declared': False, 'requirements': [{'requirement': 'purpose', 'status': 'not_modelled', 'says': error or 'no PURPOSE', 'fix': why}],
                'loads': [], 'not_checked': [], 'blocked': [why + '.'], 'ready': False}
    compiled = compile_purpose(p)
    try:
        use_step = Path(str(base) + '.use.step')
        printed = _pieces(built, base) if project and use_step.exists() else None      # the parts are exported only for a use()
        results, loads, notes = evaluate(use_step, compiled, None if project or built is None else {**signature(built), 'shape': built}, printed)
    except Exception as e:   # a measurement that failed proves nothing: reported, and it blocks ready
        loads, notes = [], []
        results = [{'requirement': n, 'status': 'fail' if pr else 'pass', 'says': pr or 'stated'} for n, pr in compiled['requirements']]
        results.append({'requirement': 'use', 'status': 'not_modelled', 'says': f'the use() assembly could not be measured ({type(e).__name__}: {e})'[:300],
                        'fix': 'Return use() as a Compound of closed solids labelled with the part, held:<name> and world:<name>; the engine could not measure it as returned'})
    # Each entry is an instruction the designer can act on, as a sentence: cad_run's next quotes the first ones.
    blocked = [(lambda t: t if t.endswith('.') else t + '.')(r.get('fix') or f'{r["requirement"]}: {r["says"]}') for r in results if r['status'] != 'pass']
    return {'declared': True, 'for': str(p.get('for') or ''), 'modelled_on': str(p.get('modelled_on') or ''),
            'classes': compiled['classes'], 'user': compiled['user'], 'material': compiled['material'], 'jolt_g': compiled['jolt_g'], 'press_n': compiled['press_n'],
            'within_deg': compiled['within_deg'],
            'requirements': results, 'loads': loads, 'not_checked': notes, 'blocked': blocked, 'ready': not blocked}
