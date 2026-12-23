"""What a design is for, compiled into requirements the engine evaluates on the design as it is used (scan-to-make #608).

The council of 2026-11-11 found that the engine verified only what the designer wrote down: nothing could say "faces
the driver" or "the mount carries the phone's moment", so a phone holder square to the cabin on a 30 mm strip passed.
Here the script states its purpose as a literal PURPOSE = {...} (read from the source, never run, never overridden by
parameters); a small product-class table adds the requirements its words imply; and use() returns the part as it is
used, with what it holds (held:<name>) and what it meets (world:<name>). The forces and moments at each mount are
computed from that geometry, never supplied. cad_run records final only when every requirement passes.
"""
import ast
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
TOUCH_MM = 0.5          # a held object within this of the part sits on it
PATCH_MM = 0.2          # part surface within this of a world body is in contact with it
SPLIT_MM = 1.0          # a face straddling a world body's edge is split to pieces this long, and the pieces on the body count
SPLIT_PIECES = 200_000  # at most this many pieces over the body at once, so a huge contact stays bounded (the rest is left out)
INSIDE_MM = TOUCH_MM     # a held body may sink this far into the part (its volume inside over half its surface there) and still sit on it
INSIDE_MM3 = 1.0        # and an overlap below this is a boolean sliver where faces meet, not a body inside the part
INSIDE_SHARE = 0.5      # more than this share of a held body inside the part is buried, however thin (a 0.3 mm photo in a slab)
SAME_SHAPE = 0.02       # use()'s part matches build()'s within this fraction: volume, surface area and each principal moment
EXACT_MM = 0.03         # a 3MF project's use() shows its printed pieces themselves: every edge within this of the piece's surface (a layer is 0.08 mm or more)
EXACT_MM3 = 0.001       # and the volume within this and 1e-7 of it (the kernel repeats a volume to 1e-9; the least dot a nozzle prints is about 0.01 mm^3)
GROUPS = 20_000         # at most this many sets of touching bodies weighed when telling which of them print as one piece
FUSED = 200             # and this many of them, those that weigh as much as a piece, fused and compared with it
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


def _patch(part, world):
    """Part triangles lying on a world body: area, centroid, outward normal (part into world) and plane moments."""
    import trimesh
    tri = part.triangles
    lo, hi = world.bounds[0] - PATCH_MM - 1e-6, world.bounds[1] + PATCH_MM + 1e-6
    near = np.flatnonzero(((part.vertices >= lo) & (part.vertices <= hi)).all(axis=1))    # only vertices by the surface
    d = np.full(len(part.vertices), np.inf)
    if len(near):
        d[near] = trimesh.proximity.closest_point(world, part.vertices[near])[1]
    within = d[part.faces] <= PATCH_MM
    on = within.all(axis=1)
    t, n, a = [tri[on]], [part.face_normals[on]], [part.area_faces[on]]
    # A face partly on the world body (a base over a desk's edge, or across a shelf with no corner on it) is found by
    # where it is, not by its corners: every other triangle whose box meets the body's box (grown by PATCH_MM) is
    # split, and its pieces keep splitting while they still meet that box, down to SPLIT_MM. A piece wholly within
    # PATCH_MM of the body and facing it counts; the rest are dropped. Only pieces over the body are ever split.
    meets = lambda p: ((p.min(axis=1) <= hi) & (p.max(axis=1) >= lo)).all(axis=1)
    cand = np.flatnonzero(~on & meets(tri))
    pieces, normals = tri[cand], part.face_normals[cand]
    while len(pieces) and len(pieces) <= SPLIT_PIECES:
        pts = pieces.reshape(-1, 3)
        dist, facing = np.full(len(pts), np.inf), np.zeros((len(pts), 3))
        inbox = ((pts >= lo) & (pts <= hi)).all(axis=1)
        if inbox.any():
            _, dist[inbox], hit = trimesh.proximity.closest_point(world, pts[inbox])
            facing[inbox] = world.face_normals[hit]
        close = (dist <= PATCH_MM).reshape(-1, 3).all(axis=1)
        # A piece counts only where it faces the body (a base on a desk, not the thin strip of a side wall beside it).
        whole = close & (np.einsum('ij,ij->i', normals, facing.reshape(-1, 3, 3)[:, 0]) < -0.5)
        t.append(pieces[whole]); n.append(normals[whole])
        a.append(np.linalg.norm(np.cross(pieces[whole, 1] - pieces[whole, 0], pieces[whole, 2] - pieces[whole, 0]), axis=1) / 2)
        edges = np.linalg.norm(pieces - np.roll(pieces, 1, axis=1), axis=2).max(axis=1)
        split = ~close & (edges > SPLIT_MM)                                       # pieces already small judged their corners
        pieces, normals = pieces[split], normals[split]
        if not len(pieces):
            break
        m = (pieces + np.roll(pieces, -1, axis=1)) / 2                             # midpoints of edges 01, 12, 20
        pieces = np.concatenate([np.stack([pieces[:, 0], m[:, 0], m[:, 2]], 1), np.stack([m[:, 0], pieces[:, 1], m[:, 1]], 1),
                                 np.stack([m[:, 2], m[:, 1], pieces[:, 2]], 1), np.stack([m[:, 0], m[:, 1], m[:, 2]], 1)])
        normals = np.concatenate([normals] * 4)
        keep = meets(pieces)
        pieces, normals = pieces[keep], normals[keep]
    t, n, a = np.concatenate(t), np.concatenate(n), np.concatenate(a)
    if not len(t) or a.sum() <= 0:
        return None
    area = float(a.sum())
    c = (t.mean(axis=1) * a[:, None]).sum(axis=0) / area
    mean = (n * a[:, None]).sum(axis=0) / area
    return {'tri': t, 'area': area, 'centroid': c, 'normal': mean, 'flat': float(np.linalg.norm(mean))}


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
    return out


def _fine(body):
    if 'mesh' not in body:
        body['mesh'] = _mesh(body['solid'], 0.005, 0.05)
    return body['mesh']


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


def _same_solid(a, b, mirror=False):
    """Whether a rigid move (with mirror, a reflection) lays solid a exactly on solid b, and the bodies a was fused from,
    where it was, along the surfaces of those b is made of."""
    if abs(a['volume'] - b['volume']) > _slack(b['volume']) or abs(a['area'] - b['area']) > 1e-5 * b['area'] or np.abs(a['moments'] - b['moments']).max() > 1e-5 * b['moments'][-1]:
        return False
    for turn in _turns(a, b, mirror):
        lay = lambda points: (points - a['com']) @ turn.T + b['com']
        pairs = [(lay(a['points']), b), ((b['points'] - b['com']) @ turn + a['com'], a)] + ([(lay(a['inner']), b['made_of'])] if a['inner'] is not None else [])
        if all(_on_surface(q[::len(q) // 12 + 1], c) for q, c in pairs) and all(_on_surface(q, c) for q, c in pairs):
            return True
    return False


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
        members = [(p['name'], s) for p in obj['parts'] for s in _solids(parts[p['stl']])]
        for solid in solids:
            mine = members if len(solids) == 1 else [m for m in members if _overlap(m[1], solid)[0] > 0.5 * m[1].volume]
            pieces.append({**_exact(solid, [m[1] for m in mine]), 'object': obj['name'], 'parts': mine, 'most': max(float(solid.volume), sum(float(s.volume) for _, s in mine))})
    return pieces


def _as_printed(solids, pieces):
    """use()'s part bodies as the pieces a 3MF project prints: (bodies, None), or (bodies, what is wrong). use() may show
    an object's parts one by one, some of them fused, or as one body, and separate objects may touch in it, so the
    bodies are sorted by what they make: a set of touching bodies that fuses into exactly one printed piece may be that
    piece, and every body and every piece must be taken once. Nothing is let through on a likeness: a second colour
    left out, slipped or shown twice is far smaller than SAME_SHAPE. What use() has fused has no inner boundary left to
    check: a flush second colour is held to its place only where use() shows it as a body."""
    import manifold3d as mf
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
            m = _fine({'solid': solids[i]})
            closed[i] = mf.Manifold(mf.Mesh(np.asarray(m.vertices, np.float32), np.asarray(m.faces, np.uint32)))
        return closed[i]
    def touching(i, j):
        a, b = manifold(i), manifold(j)
        return any(m.status() != mf.Error.NoError for m in (a, b)) or a.min_gap(b, 0.2) < 0.1 or (a ^ b).volume() > 0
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
                        return [solid] + found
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
        return found, None
    whole = fuse(solids)                    # one skin, so that no contact is measured twice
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
    part = [s for c in kids if role(c)[0] not in ('held', 'world') for s in c.solids()] or ([] if kids else list(shape.solids()))
    if not part:
        results.append({'requirement': 'use', 'status': 'not_modelled', 'says': 'use() returned no part bodies besides held: and world: ones',
                        'fix': 'Return the part itself in use() too, beside its held: and world: bodies (label it anything else)'})
        return results, loads, notes
    if pieces is not None:
        part, wrong = _as_printed(part, pieces)
        if wrong:
            results.append({'requirement': 'use is the built part', 'status': 'fail', 'says': wrong[0],
                            'fix': f'Build the part in use() from the parts build() adds to project_3mf(), each object\'s parts fused into one body {wrong[1]}: {wrong[0]}, so nothing checked in use() is the part that prints'})
    part_shape = Compound(children=part) if len(part) > 1 else part[0]
    part_mesh = _mesh(part_shape)
    vol = sum(s.volume for s in part)
    part_mass = vol * compiled['density'] / 1000.0                     # g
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
    part_com = np.array(list(part_shape.center(CenterOf.MASS)), float) if vol > 0 else part_mesh.center_mass
    masses = [('the part', part_mass, part_com)]
    held_faces = []
    for h in compiled['holds']:
        body = held.get(h['body'])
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
        masses.append((h['body'], float(h['mass_g']), com))
        held_faces.append((h['body'], n, face))
    patches = []
    for mnt in compiled['mounts']:
        body = world.get(mnt['body'])
        if body is None:
            results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'not_modelled', 'says': f'use() has no world:{mnt["body"]} body',
                            'fix': f'Model the {mnt["body"]} as world:{mnt["body"]} in use(): a solid slab where it really is, touching the part where it {"is taped" if mnt["by"] == "tape" else "rests" if mnt["by"] == "rests" else "meets it"}, so the {mnt["by"]} mount can be checked'})
            continue
        p = _patch(part_mesh, _mesh(body, 0.1))
        if p is None:
            results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'not_modelled', 'says': f'the part does not touch world:{mnt["body"]} in use(): no contact, so no load path',
                            'fix': f'Move the part or world:{mnt["body"]} in use() so they touch where the part is {"taped" if mnt["by"] == "tape" else "held"} to it (within {PATCH_MM} mm)'})
            continue
        results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'pass', 'says': f'{p["area"]:.0f} mm^2 of the part touches world:{mnt["body"]} ({mnt["by"]})'})
        if mnt['by'] in ('tape', 'rests'):
            if p['flat'] < FLAT:
                if mnt['by'] == 'tape':     # tape fails closed: a curved or folded contact has no stress the engine can compute
                    results.append({'requirement': f'tape on {mnt["body"]}', 'status': 'not_modelled', 'says': f'the taped contact on world:{mnt["body"]} is not one flat patch',
                                    'fix': f'Model the taped contact as one flat patch per mount, on a flat world body: the part meets world:{mnt["body"]} on surfaces that are not one plane, so the tape cannot be checked'})
                    continue
            else:
                q = _surface(_mesh(body, 0.1), p)
                if q['area'] < WORLD_AREA * p['area'] or q['depth'] < WORLD_DEPTH_MM:
                    results.append({'requirement': f'world {mnt["body"]} is a surface', 'status': 'fail',
                                    'says': f'world:{mnt["body"]} spans {q["area"]:.0f} mm^2 in the contact plane and {q["depth"]:.1f} mm behind it, for a {p["area"]:.0f} mm^2 contact',
                                    'fix': f'Model the {mnt["body"]} as one slab where it really is, not a block shaped to the part: it spans {q["area"]:.0f} mm^2 in the contact\'s plane (needs at least {WORLD_AREA:g} times the {p["area"]:.0f} mm^2 contact) and {q["depth"]:.1f} mm behind it (needs {WORLD_DEPTH_MM:g})'})
        patches.append((mnt, p))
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
    cases = [('gravity', np.array([0, 0, -G]), None)]
    j = compiled['jolt_g']
    if j > 0:
        for k, axis in enumerate('XYZ'):
            for s in (1, -1):
                d = np.zeros(3); d[k] = s * j * G
                cases.append((f'gravity + {j:g} g along {"+" if s > 0 else "-"}{axis}', np.array([0, 0, -G]) + d, None))
    if compiled['press_n'] > 0:
        for name, n, face in held_faces:
            cases.append((f'gravity + {compiled["press_n"]:g} N pressing {name}', np.array([0, 0, -G]), (face, -n * compiled['press_n'])))

    def group(items):
        area = sum(p['area'] for _, p in items)
        return {'tri': np.concatenate([p['tri'] for _, p in items]), 'area': area,
                'centroid': sum(p['centroid'] * p['area'] for _, p in items) / area,
                'normal': sum(p['normal'] * p['area'] for _, p in items) / area}

    def rows(g, kind):
        """The reaction at one group of contacts for every case, carried by that group alone."""
        c, area = g['centroid'], g['area']
        plane = _plane(g) if float(np.linalg.norm(g['normal'])) >= FLAT else None
        out = []
        for label, gv, press in cases:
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
            out.append(row)
        return out, plane is not None

    by = {}
    for m, p in patches:
        by.setdefault(m['by'], []).append((m, p))
    alone = len(by) > 1             # other kinds share the load in reality; each kind checked here carries all of it
    tape = by.get('tape', [])
    if tape:
        g = group(tape)
        sets = [tape] if float(np.linalg.norm(g['normal'])) >= FLAT else [[t] for t in tape]   # mounts in different planes: each alone
        for items in sets:
            names = ', '.join(m['body'] for m, _ in items)
            got, _ = rows(group(items), 'tape')
            loads.extend(got if len(sets) == 1 else [dict(r, mount=names) for r in got])
            area = sum(p['area'] for _, p in items)
            stress = lambda r: max(r['peak_tension_kpa'], r['shear_kpa'])
            sustained, short = got[0], max(got[1:], key=stress, default=None)
            whole = ' (the whole load on the tape: the other mounts are not counted)' if alone or len(sets) > 1 else ''
            for row, limit, word in ((sustained, TAPE_SUSTAINED_KPA[compiled['environment']], 'sustained'), (short, TAPE_SHORT_KPA, 'short-term')):
                if row is None:
                    continue
                ok = stress(row) <= limit
                results.append({'requirement': f'tape on {names}, {word}', 'status': 'pass' if ok else 'fail',
                                'says': f'{row["case"]}: peak tension {row["peak_tension_kpa"]} kPa, shear {row["shear_kpa"]} kPa over {area:.0f} mm^2 (allowed {limit:g} kPa {word}; 3M VHB){whole}',
                                **({} if ok else {'fix': f'Spread the tape or bring the load closer to it: {row["case"]} puts {stress(row)} kPa on the tape (allowed {limit:g} kPa {word}). A broader or taller pad, a shorter stand-off or a lighter part lowers it'})})
    if 'rests' in by and not alone:
        names = ', '.join(m['body'] for m, _ in by['rests'])
        got, flat = rows(group(by['rests']), 'rests')
        loads.extend(got)
        if flat:
            bad = [f'{row["case"]}: ' + ' and '.join(w for w, flag in (('lifts off', row.get('lifts')), ('tips over', row.get('tips')), ('slides', row.get('slides'))) if flag)
                   for row in got if row.get('lifts') or row.get('tips') or row.get('slides')]
            least = min((row.get('tip_margin_mm', 0) for row in got), default=0)
            results.append({'requirement': f'rests on {names}', 'status': 'fail' if bad else 'pass',
                            'says': '; '.join(bad) if bad else f'stays put in every case, the load at least {least} mm inside its footprint',
                            **({'fix': 'Widen or lengthen the base under the load, move the load over it, or add weight: ' + '; '.join(bad)} if bad else {})})
        else:
            notes.append(f'whether the part tips on {names}: it rests on surfaces that are not one plane')
    elif 'rests' in by:
        notes.append('whether the part tips or slides where it rests: it also has other kinds of mount, which share the load')
    for kind in [k for k in by if k not in ('tape', 'rests')]:
        names = ', '.join(m['body'] for m, _ in by[kind])
        if not loads:
            loads.extend(rows(group(by[kind]), kind)[0])
        notes.append(f'the strength of the {kind} interface on {names}: its loads are computed (purpose.loads), its capacity is not')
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
        results, loads, notes = evaluate(use_step, compiled, None if project or built is None else signature(built), printed)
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
