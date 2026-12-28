"""Independent geometry checks, six orthographic views, a perspective view and triangle-exact surface separation."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import math
import numpy as np
import trimesh
import manifold3d as mf
from PIL import Image, ImageDraw, ImageFont


def _tri_dist_sq(triangles, points):
    """Exact squared Euclidean distance from each point[i] to triangles[i] (float64, Ericson §5.1.5)."""
    triangles = np.asarray(triangles, dtype=float)
    points = np.asarray(points, dtype=float)
    a = triangles[:, 0]
    ab = triangles[:, 1] - a
    ac = triangles[:, 2] - a
    ap = points - a
    # A degenerate or near-collinear triangle is the union of its three segments.
    # Use a relative squared-area threshold so rotated collinear faces do not
    # suffer catastrophic cancellation in the Voronoi cross-terms below.
    cross = np.cross(ab, ac)
    flat = np.einsum('ij,ij->i', cross, cross) <= 1e-24 * np.maximum(
        np.einsum('ij,ij->i', ab, ab), np.einsum('ij,ij->i', ac, ac)
    ) ** 2
    if flat.any():
        out = np.full(len(points), np.inf)
        t, q = triangles[flat], points[flat]
        for edge in range(3):
            delta = t[:, edge] - t[:, edge - 1]
            rel = q - t[:, edge - 1]
            length2 = np.einsum('ij,ij->i', delta, delta)
            u = np.divide(np.einsum('ij,ij->i', rel, delta), length2,
                          out=np.zeros_like(length2), where=length2 > 0)
            diff = rel - np.clip(u, 0, 1)[:, None] * delta
            out[flat] = np.minimum(out[flat], np.einsum('ij,ij->i', diff, diff))
        out[~flat] = _tri_dist_sq(triangles[~flat], points[~flat])
        return out

    dot = lambda u, v: np.einsum('ij,ij->i', u, v)
    d1, d2 = dot(ab, ap), dot(ac, ap)
    bp, cp = points - triangles[:, 1], points - triangles[:, 2]
    d3, d4 = dot(ab, bp), dot(ac, bp)
    d5, d6 = dot(ab, cp), dot(ac, cp)

    vc = d1 * d4 - d3 * d2
    vb = d5 * d2 - d1 * d6
    va = d3 * d6 - d5 * d4

    # Default: vertex A (d1 <= 0 and d2 <= 0)
    closest = a.copy()
    done = (d1 <= 0.0) & (d2 <= 0.0)

    # Vertex B
    m = (~done) & (d3 >= 0.0) & (d4 <= d3)
    closest[m] = triangles[m, 1]
    done |= m

    # Edge AB
    m = (~done) & (vc <= 0.0) & (d1 >= 0.0) & (d3 <= 0.0)
    if m.any():
        v = d1[m] / np.maximum(d1[m] - d3[m], 1e-300)
        closest[m] = a[m] + v[:, None] * ab[m]
        done |= m

    # Vertex C
    m = (~done) & (d6 >= 0.0) & (d5 <= d6)
    closest[m] = triangles[m, 2]
    done |= m

    # Edge AC
    m = (~done) & (vb <= 0.0) & (d2 >= 0.0) & (d6 <= 0.0)
    if m.any():
        w = d2[m] / np.maximum(d2[m] - d6[m], 1e-300)
        closest[m] = a[m] + w[:, None] * ac[m]
        done |= m

    # Edge BC
    m = (~done) & (va <= 0.0) & ((d4 - d3) >= 0.0) & ((d5 - d6) >= 0.0)
    if m.any():
        num = d4[m] - d3[m]
        den = num + (d5[m] - d6[m])
        w = num / np.maximum(den, 1e-300)
        closest[m] = triangles[m, 1] + w[:, None] * (triangles[m, 2] - triangles[m, 1])
        done |= m

    # Face interior
    m = ~done
    if m.any():
        denom = 1.0 / np.maximum(va[m] + vb[m] + vc[m], 1e-300)
        v = vb[m] * denom
        w = vc[m] * denom
        closest[m] = a[m] + v[:, None] * ab[m] + w[:, None] * ac[m]

    diff = points - closest
    return dot(diff, diff)


class _Proximity:
    """One immutable snapshot. Only a motion part or a single inspection owns it."""
    def __init__(self, mesh):
        from scipy.spatial import cKDTree
        tri = self.tri = np.asarray(mesh.vertices, float)[mesh.faces]
        tri.flags.writeable = False
        if not len(tri):
            return
        self.vertices = cKDTree(np.asarray(mesh.vertices, float)[mesh.referenced_vertices])
        self.centres = cKDTree(tri.mean(axis=1))
        lo, hi = tri.min(axis=1), tri.max(axis=1)
        self.axis = int(np.argmax(hi.max(axis=0) - lo.min(axis=0)))
        # A few long faces would otherwise force every query to scan most of the mesh.
        spans = hi[:, self.axis] - lo[:, self.axis]
        count = min(256, (len(tri) + 11) // 12)
        order = np.argsort(spans)
        self.wide = order[-count:]
        self.wlo, self.whi = lo[self.wide].T.copy(), hi[self.wide].T.copy()
        narrow = order[:-count]
        self.order = narrow[np.argsort(lo[narrow, self.axis])]
        self.span = spans[narrow].max(initial=0)
        self.left = lo[self.order, self.axis]
        self.lower, self.upper = lo[self.order].T.copy(), hi[self.order].T.copy()

    def _bounds(self, points):
        near = self.centres.query(points)[1]
        return np.sqrt(_tri_dist_sq(self.tri[near], points))

    def _refine(self, points, upper):
        # Refine wide faces first, then binary-search narrow intervals.
        # Round the search boxes outwards, retaining float64 throughout.
        radius = upper[:, None] + 1e-9
        lo, hi = points - radius, points + radius
        w = self.wide
        a, b = self.wlo, self.whi
        hit = ((a[0] <= hi[:, 0:1]) & (b[0] >= lo[:, 0:1]) &
               (a[1] <= hi[:, 1:2]) & (b[1] >= lo[:, 1:2]) &
               (a[2] <= hi[:, 2:3]) & (b[2] >= lo[:, 2:3]))
        pi, wi = np.nonzero(hit)
        best = upper ** 2
        if len(pi):
            np.minimum.at(best, pi, _tri_dist_sq(self.tri[w[wi]], points[pi]))
        radius = np.sqrt(best)[:, None] + 1e-9
        lo, hi = points - radius, points + radius
        x = self.axis
        starts = np.searchsorted(self.left, lo[:, x] - self.span)
        ends = np.searchsorted(self.left, hi[:, x], side='right')
        # Bound candidate storage even when every triangle spans a query point.
        indices, faces = [], []
        queued = 0

        def flush():
            pi, ti = np.concatenate(indices), np.concatenate(faces)
            np.minimum.at(best, pi, _tri_dist_sq(self.tri[ti], points[pi]))
            indices.clear()
            faces.clear()

        for i in np.flatnonzero(ends > starts):
            for start in range(starts[i], ends[i], 32768):
                end = min(start + 32768, ends[i])
                a, b = self.lower[:, start:end], self.upper[:, start:end]
                hit = ((a[0] <= hi[i, 0]) & (b[0] >= lo[i, 0]) &
                       (a[1] <= hi[i, 1]) & (b[1] >= lo[i, 1]) &
                       (a[2] <= hi[i, 2]) & (b[2] >= lo[i, 2]))
                ids = np.flatnonzero(hit)
                if len(ids):
                    faces.append(self.order[start + ids])
                    indices.append(np.full(len(ids), i))
                    queued += len(ids)
                    if queued >= 32768:
                        flush()
                        queued = 0
        if queued:
            flush()
        return np.sqrt(best)

    def distances(self, points):
        points = np.asarray(points, float).reshape(-1, 3)
        out = np.full(len(points), np.inf)
        if len(self.tri):
            for start in range(0, len(points), 256):
                q = points[start:start + 256]
                out[start:start + len(q)] = self._refine(q, self._bounds(q))
        return out

    def maximum(self, points):
        """Only an already refined maximum can eliminate another point."""
        points = np.asarray(points, float).reshape(-1, 3)
        if not len(points):
            return 0.0
        if not len(self.tri):
            return math.inf
        upper = self._bounds(points)
        # Establish an exact lower bound, then tighten the remaining upper
        # bounds against neighbouring faces before doing more box searches.
        first = np.argpartition(-upper, min(31, len(upper) - 1))[:32]
        best = float(self._refine(points[first], upper[first]).max())
        upper[first] = best
        far = np.flatnonzero(upper > best)
        for count in (2, 4):
            if not len(far) or count > len(self.tri):
                break
            ranks = list(range(count // 2 + 1, count + 1))
            for start in range(0, len(far), 4096):
                ids = far[start:start + 4096]
                near = self.centres.query(points[ids], ranks)[1].ravel()
                d2 = _tri_dist_sq(self.tri[near], np.repeat(points[ids], len(ranks), axis=0))
                upper[ids] = np.minimum(upper[ids], np.sqrt(d2.reshape(-1, len(ranks)).min(axis=1)))
            far = far[upper[far] > best]
        order = far[np.argsort(-upper[far])]
        for start in range(0, len(order), 64):
            ids = order[start:start + 64]
            ids = ids[upper[ids] > best]
            if not len(ids):
                break
            best = max(best, float(self._refine(points[ids], upper[ids]).max()))
        return best

    def outside(self, points, tolerance):
        """Boolean screen only. A close vertex or centroid's triangle proves a pass."""
        points = np.asarray(points, float).reshape(-1, 3)
        if not len(self.tri):
            return np.ones(len(points), bool)
        far = ~(self.vertices.query(points)[0] <= tolerance)
        ids = np.flatnonzero(far)
        for start in range(0, len(ids), 256):
            some = ids[start:start + 256]
            upper = self._bounds(points[some])
            need = ~(upper <= tolerance)
            far[some] = False
            if need.any():
                far[some[need]] = ~(self._refine(points[some[need]], upper[need]) <= tolerance)
        return far


def fast_closest_distance(mesh, points):
    return _Proximity(mesh).distances(points)


def fast_max_distance(mesh, points, floor=0.0):
    """A floor may never change the ranking of two poses."""
    index = mesh if isinstance(mesh, _Proximity) else _Proximity(mesh)
    return index.maximum(points)


def mesh(file):
    m = trimesh.load(file, force='mesh', file_type='stl')
    m.merge_vertices()
    if not len(m.faces) or len(m.faces) > 250000 or not np.isfinite(m.vertices).all():
        raise ValueError('Mesh must have finite vertices and 1..250000 triangles.')
    return m


def manifold(m, face_id=None):
    return mf.Manifold(mf.Mesh(np.asarray(m.vertices, dtype=np.float32), np.asarray(m.faces, dtype=np.uint32), face_id=face_id))


# A piece that touches a body along an edge is a chip of it, not a second body, when its surface is under this share of
# the body's, or under this many mm2: a cube as wide as a 0.4 mm nozzle has that much.
CHIP, SPECK = .01, 1.0


def _edges(m):
    """Each face's three directed edges, which undirected edge each is, and how many faces use that one."""
    ends = np.asarray(m.edges, dtype=np.int64)
    _, edge, uses = np.unique(ends.min(axis=1) * len(m.vertices) + ends.max(axis=1), return_inverse=True, return_counts=True)
    return ends, edge, uses


def _surfaces(m, edge):
    """Which separate surface each face is part of, a surface that touches itself being one."""
    count = len(m.faces)
    links = np.stack([np.repeat(np.arange(count), 3), count + edge], axis=1)
    labels = trimesh.graph.connected_component_labels(links, node_count=count + int(edge.max()) + 1)
    return np.unique(labels[:count], return_inverse=True)[1]


def closed(m):
    """Whether the surface is watertight, and whether its faces agree on which side is out. trimesh wants exactly two
    faces on every edge, which refuses a sound body that touches itself along an edge (four faces there, as a fused scan
    has) or whose thinnest triangles the STL's rounding folded flat. Here an edge may have more, as many running one way
    as the other. A hole still leaves an edge with an odd face, and two bodies that touch still do not close."""
    if m.is_watertight:
        return True, bool(m.is_winding_consistent)
    flat = (m.faces == np.roll(m.faces, 1, axis=1)).any(axis=1)
    if flat.any():
        m = trimesh.Trimesh(m.vertices, m.faces[~flat], process=False)
        if not len(m.faces) or m.is_watertight:
            return bool(len(m.faces)), bool(m.is_winding_consistent)
    ends, edge, uses = _edges(m)
    if (uses % 2).any():
        return False, bool(m.is_winding_consistent)
    agree = bool((2 * np.bincount(edge, ends[:, 0] < ends[:, 1]) == uses).all())
    # Which piece each face is part of, going over the edges with two faces only: an edge with more may join two bodies.
    piece = trimesh.graph.connected_component_labels(m.face_adjacency, node_count=len(m.faces))
    area, surface = np.bincount(piece, m.area_faces)[piece], _surfaces(m, edge)
    largest = np.zeros(surface.max() + 1)
    np.maximum.at(largest, surface, area)
    of = np.repeat(piece, 3)
    crowded = (uses[edge] > 2) & np.repeat(area > np.maximum(CHIP * largest[surface], SPECK), 3)
    low, high = np.full(len(uses), len(m.faces)), np.full(len(uses), -1)
    np.minimum.at(low, edge[crowded], of[crowded])
    np.maximum.at(high, edge[crowded], of[crowded])
    return not (low < high).any(), agree


def solid(m):
    """Whether the mesh encloses a volume, its faces outward."""
    return all(closed(m)) and float(m.volume) > 0


def inspect(request):
    base = Path(request['output']) / request['name']
    m = mesh(str(base) + '.stl')
    step = None
    if request.get('mode', 'solid') == 'solid':
        from build123d import import_step
        step = import_step(str(base) + '.step')
    step_solids = list(step.solids()) if step is not None else None
    mm = manifold(m)
    bounds = m.bounds.tolist()
    sb = step.bounding_box() if step is not None else None
    step_bounds = [list(sb.min), list(sb.max)] if sb is not None else None
    watertight, consistent = closed(m)
    encloses = watertight and consistent and float(m.volume) > 0
    # A sound body that touches itself has edges trimesh's own piece counts stop at.
    touching = int(_surfaces(m, _edges(m)[1]).max()) + 1 if watertight and not m.is_watertight else None
    checks = {'watertight': watertight, 'winding_consistent': consistent, 'positive_volume': encloses,
              'manifold': mm.status() == mf.Error.NoError, 'step_valid': bool(step.is_valid) if step is not None else None,
              # A solid design whose STEP holds only shells (seen after rounding a sketch by offsetting it out and
              # back) is not the B-rep it claims to be, however good its mesh looks.
              'step_solids': bool(len(step_solids) >= 1) if step is not None else None,
              'stl_step_bounds_agree': bool(np.max(np.abs(m.bounds - np.array(step_bounds))) <= 0.2) if step_bounds is not None else None}
    try:
        assembly = bodies(step, request, step_solids=step_solids) if step is not None else None
    except Exception as e:   # a failed measurement must not cost the person the export; it is reported, not passed
        assembly = {'error': f'{type(e).__name__}: {e}'[:300]}
    # What the part is for, evaluated on the design as it is used (purpose.py): ready, and why not.
    import os
    from purpose import _Inspection, _verify_project_part_stls, inspect_purpose
    run = _Inspection()
    try:
        purpose = inspect_purpose(request, step, run)
    except Exception as e:
        why = f'the purpose could not be evaluated: {type(e).__name__}: {e}'[:300]
        purpose = {'declared': None, 'requirements': [], 'loads': [], 'not_checked': [], 'blocked': [why], 'ready': False}
    part_stl_hashes, part_stls_verified = None, None
    if isinstance(purpose, dict) and ('_part_stl_sha256' in purpose or '_part_stls_verified' in purpose):
        part_stl_hashes = purpose.pop('_part_stl_sha256', None)
        part_stls_verified = purpose.pop('_part_stls_verified', None)
    elif os.path.lexists(str(base) + '.project.json'):
        try:
            hashes, stl_err = _verify_project_part_stls(base, None, built=step)
            part_stl_hashes, part_stls_verified = (hashes, True) if not stl_err else (None, False)
        except Exception:
            part_stl_hashes, part_stls_verified = None, False
    renders = render(m, base.parent / (base.name + '.renders'))
    if purpose is not None and Path(str(base) + '.use.step').exists():
        try:
            renders['use'] = use_view(Path(str(base) + '.use.step'), base.parent / (base.name + '.renders'), purpose.get('user'), run)
        except Exception as e:
            purpose['not_checked'].append(f'the view of the design in use could not be drawn: {type(e).__name__}')
    try:
        from manufacturability import check_manufacturability
        mfg_material = purpose.get('material') if isinstance(purpose, dict) else None
        mfg = check_manufacturability(mm, m, material=mfg_material, assembly=assembly)
    except Exception as e:
        mfg = {'checked': False, 'complete': False, 'reason': f'{type(e).__name__}: {e}'[:200], 'regions': [], 'issues': [], 'seconds': 0.0}
    found = evidence(assembly, motions=bool(purpose and purpose.get('motions')), stiffness=bool(purpose and (purpose.get('structural') or {}).get('status') == 'ok'), manufacturability=mfg)
    if purpose is not None:
        found['checked'].append('what PURPOSE says it is for, compiled into requirements and evaluated on use(): the held objects, the mounts, the loads at each mount and whether it faces its user (purpose; anything not passing is in purpose.blocked)')
        found['not_checked'] += purpose['not_checked']
    return {'valid': all(v for v in checks.values() if v is not None), 'units': 'mm', 'bounds_mm': bounds,
            'size_mm': m.extents.tolist(), 'volume_mm3': float(m.volume) if encloses else None,
            'step_volume_mm3': float(step.volume) if step is not None else None, 'solid_count': len(step_solids) if step is not None else touching or len(m.split(only_watertight=True)),
            'mesh_components': touching or len(trimesh.graph.connected_components(m.face_adjacency, nodes=np.arange(len(m.faces)))), 'checks': checks,
            **found, 'manufacturability': mfg, 'renders': renders,
            **({'_part_stl_sha256': part_stl_hashes} if part_stl_hashes is not None else {}),
            **({'_part_stls_verified': part_stls_verified} if part_stls_verified is not None else {}),
            # ready needs sound geometry too; problems (body gaps) stay advisory, as they were
            **({'purpose': purpose, 'ready': purpose['ready'] and all(v for v in checks.values() if v is not None)} if purpose is not None else {})}


def use_view(step, folder, eye=None, run=None):
    """The design as it is used, held objects and the surfaces it meets included, seen from the user's eye when given."""
    user = eye is not None
    from build123d import Box, Compound, Pos, import_step
    from purpose import _mesh
    shape = run.shape if run and run.shape is not None else import_step(str(step))
    kids = list(shape.children) if isinstance(shape, Compound) else []
    world = [c for c in kids if (c.label or '').startswith('world:')]
    if world and len(world) < len(kids):
        # Only the part of a wall, desk or dash near the design: a whole slab would fill the picture.
        rest = Compound(children=[c for c in kids if c not in world]).bounding_box()
        near = Pos(*rest.center()) * Box(rest.size.X + 50, rest.size.Y + 50, rest.size.Z + 50)
        clipped = [c & near for c in world]
        shape = Compound(children=[c for c in kids if c not in world] + [c for c in clipped if c.solids()])
    # Reuse measured bodies only when the display tessellation is unchanged.
    # A curved edge can have different subdivisions at the display chord of 0.1.
    if run and run.meshes and len(world) < len(kids):
        from build123d import GeomType
        parts = []
        for child in shape.children:
            solids = run.children(child)
            for solid in ([child] if id(child) in run.meshes or not solids else solids):
                cached = run.meshes.get(id(solid))
                if cached and all(f.geom_type == GeomType.PLANE for f in solid.faces()) and all(e.geom_type == GeomType.LINE for e in solid.edges()):
                    parts.append(cached[1])
                else:
                    parts.append(_mesh(solid, 0.1))
        m = trimesh.util.concatenate(parts)
        m.merge_vertices()
    else:
        m = _mesh(shape, 0.1)
    az, el = 35.0, 26.0
    if eye is None and world and len(world) < len(kids):
        # No eye given: look from the part's side of the surface it meets, so a wall or armrest never hides it.
        towards = np.array(list(rest.center()), float) - np.array(list(Compound(children=world).bounding_box().center()), float)
        if np.linalg.norm(towards) > 1e-6:
            default = np.array([math.sin(math.radians(az)) * math.cos(math.radians(el)), -math.cos(math.radians(az)) * math.cos(math.radians(el)), math.sin(math.radians(el))])
            eye = m.bounds.mean(axis=0) + 1000 * (towards / np.linalg.norm(towards) + 0.7 * default)
    if eye is not None:
        d = np.asarray(eye, float) - m.bounds.mean(axis=0)
        az, el = math.degrees(math.atan2(d[0], -d[1])), max(-75.0, min(75.0, math.degrees(math.atan2(d[2], math.hypot(d[0], d[1])))))
    im = perspective(m, 1200, az, el)
    label = 'in use' + (', from the user\'s eye' if user else ', from the side it is used from' if eye is not None else ', from the front right and above')
    ImageDraw.Draw(im).text((24, 20), label, fill='black', font=ImageFont.load_default(size=28))
    file = folder / 'use.png'; im.resize((800, 800), Image.LANCZOS).save(file)
    return str(file)


# Starting print-in-place gap between separate bodies: Prusa's first value for movable parts is "at least 0.3 mm"
# (design guidance, fdm_fit [F3]). A script sets its own with a literal P["print_in_place_clearance_mm"], and says
# its bodies are shown assembled (not printed in place) with P["print_in_place"] = False.
PIP_CLEARANCE_MM = 0.3
BED_TOLERANCE_MM = 0.05
SCREEN_ANGLE = 0.1      # tessellation angular deflection (radians) for the gap screen
EXACT_CAP = 32          # exact B-rep distance calls per result


def clearance_setting(request):
    try:
        params = json.loads(Path(request['parameters']).read_text()) if request.get('parameters') else {}
    except (OSError, ValueError):
        params = {}
    params = params if isinstance(params, dict) else {}
    value = params.get('print_in_place_clearance_mm')
    in_place = params.get('print_in_place', True) is not False
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and 0 <= value <= 10:
        return float(value), 'P["print_in_place_clearance_mm"]', in_place
    return PIP_CLEARANCE_MM, 'default: Prusa\'s "at least 0.3 mm" for movable parts (fdm_fit)', in_place


def bodies(step, request, budget_s=20.0, step_solids=None):
    """Every pair of solids in the exported STEP: closest approach (screened on tessellations, measured exactly on the
    B-rep for every pair the screen cannot clear), overlap, whether each labelled body the script returned is still one
    solid, and whether each solid stands on the print plate (Z = 0) or on a solid that does. Council 2026-11-11
    (scan-to-make #734): chainmail links fused at 48 interfaces, a pawl grazing its wheel while a severed bar kept the
    solid count right, discs starting in mid-air, all with valid: true."""
    import time
    from build123d import Compound
    clearance, source, in_place = clearance_setting(request)
    started = time.monotonic()
    over = lambda: time.monotonic() - started > budget_s
    # Declared bodies: the top-level children of a returned Compound, named by their labels.
    declared, names = [], []
    children = list(step.children) if isinstance(step, Compound) else []
    # STEP import names an unlabelled shape after its type ("SOLID", "COMPOUND"): only the script's own labels declare
    labelled = lambda c: bool(c.label) and c.label != type(c).__name__.upper() and c.label.upper() not in ('SOLID', 'COMPOUND', 'COMPSOLID', 'SHELL')
    if children and all(labelled(c) for c in children):
        solids = []
        for child in children:
            pieces = child.solids()
            solids.extend(pieces)
            declared.append({'body': child.label, 'solids': len(pieces)})
            names += [child.label if len(pieces) == 1 else f'{child.label} piece {k + 1}' for k in range(len(pieces))]
    else:
        solids = step_solids if step_solids is not None else list(step.solids())
        names = [f'solid {k + 1}' for k in range(len(solids))]
    boxes = [s.bounding_box() for s in solids]
    r3 = lambda v: [round(v[0], 3), round(v[1], 3), round(v[2], 3)]
    mid = lambda pa, pb: r3(((pa.X + pb.X) / 2, (pa.Y + pb.Y) / 2, (pa.Z + pb.Z) / 2))
    # The screen's error on a curved face is its chord sag, at most R a^2 / 8 per surface for angular deflection a; R is
    # bounded by half the pair's larger box diagonal. Every pair the screen reads within the clearance + 0.2 mm + that
    # sag is measured exactly on the B-rep.
    sag = lambda i: (boxes[i].diagonal / 2) * SCREEN_ANGLE ** 2 / 8
    window = lambda i, j: clearance + 0.2 + sag(i) + sag(j)
    def solid_manifold(s):
        v, f = s.tessellate(0.01, SCREEN_ANGLE)
        t = trimesh.Trimesh(np.array([[p.X, p.Y, p.Z] for p in v], dtype=float), np.array(f, dtype=np.int64), process=True)
        t.merge_vertices()
        return manifold(t)
    meshes = [None] * len(solids)
    rows, unmeasured, errors, exact_calls, screened_only = [], [], [], 0, 0
    near_pairs = []   # (i, j, gap) for every pair within its window: what rests on what
    for i in range(len(solids)):
        for j in range(i + 1, len(solids)):
            a, b = boxes[i], boxes[j]
            gap = math.sqrt(sum(max(0.0, lo2 - hi1, lo1 - hi2) ** 2 for lo1, hi1, lo2, hi2 in
                                ((a.min.X, a.max.X, b.min.X, b.max.X), (a.min.Y, a.max.Y, b.min.Y, b.max.Y), (a.min.Z, a.max.Z, b.min.Z, b.max.Z))))
            w = window(i, j)
            if gap >= w: continue
            if over():
                unmeasured.append((names[i], names[j], 'time budget'))
                continue
            try:
                for k in (i, j):
                    if meshes[k] is None: meshes[k] = solid_manifold(solids[k])
                if meshes[i].status() == mf.Error.NoError and meshes[j].status() == mf.Error.NoError:
                    d = meshes[i].min_gap(meshes[j], w)
                else:   # a tessellation that does not close: only the exact measurement can say
                    d = 0.0
                if d >= w: continue
                exact = exact_calls < EXACT_CAP and not over()
                if exact:
                    exact_calls += 1
                    screened = d
                    d, pa, pb = solids[i].distance_to_with_closest_points(solids[j])
                    if d <= 1e-6 and screened > 1e-3 and not over() and getattr(solids[i] & solids[j], 'volume', 0.0) <= 1e-6:
                        # The B-rep distance can call a shaft in its threaded hole "inside" the other solid and return 0
                        # where the tessellations are apart and the solids share no volume (a printed screw in its nut,
                        # desk_clamp_hook at opening 31): measure the surfaces, which have no inside.
                        d, pa, pb = Compound(solids[i].faces()).distance_to_with_closest_points(Compound(solids[j].faces()))
                    at = mid(pa, pb)
                    holds = lambda x, y: all(getattr(x.min, c) <= getattr(y.min, c) and getattr(y.max, c) <= getattr(x.max, c) for c in 'XYZ')
                    if d > 1e-6 and (holds(a, b) or holds(b, a)) and not over() and getattr(solids[i] & solids[j], 'volume', 0.0) > 1e-6:
                        d = 0.0   # one wholly inside the other: the surfaces never meet
                else:   # past the exact cap or the time budget: the screened gap, marked as such
                    screened_only += 1
                    at = r3([(max(getattr(a.min, c), getattr(b.min, c)) + min(getattr(a.max, c), getattr(b.max, c))) / 2 for c in 'XYZ'])
                rows.append({'a': names[i], 'b': names[j], 'gap_mm': round(d, 4), 'at': at, 'exact': exact})
                near_pairs.append((i, j, d))
            except Exception as e:   # one pair that cannot be measured does not cost the others
                errors.append(f'{names[i]} / {names[j]}: {type(e).__name__}: {e}'[:200])
                unmeasured.append((names[i], names[j], 'error'))
    fused = [r for r in rows if r['gap_mm'] <= 1e-6]
    under = [r for r in rows if 1e-6 < r['gap_mm'] < clearance - 1e-9]
    # a screened-only row read at or past the clearance is still within the screen's error of it: not cleared
    unsure = [r for r in rows if not r['exact'] and r['gap_mm'] >= clearance - 1e-9]
    closest = min(rows, key=lambda r: r['gap_mm']) if rows else None
    # The print plate is Z = 0 of the exported frame. A solid below it is cut off by the plate; one above it prints on
    # air unless it rests on a solid that reaches the plate: material directly under its first layer, within the pair's
    # window (print-in-place stacks).
    below = [{'solid': names[k], 'lowest_z_mm': round(boxes[k].min.Z, 3)} for k in range(len(solids)) if boxes[k].min.Z < -BED_TOLERANCE_MM]
    grounded = {k for k in range(len(solids)) if abs(boxes[k].min.Z) <= BED_TOLERANCE_MM}
    rests, support_unknown, supports = {}, set(), {}
    def held_up(up, low):
        # Support is material of low directly under up's first layer: the footprint of up's lowest 0.2 mm overlaps
        # the footprint of low within the pair's window below it. A neighbour beside the solid is not under it
        # (Codex review, 2026-11-11: a box 10 mm up, 0.4 mm beside a taller grounded box, read as resting on it).
        if (up, low) not in supports:
            z, w = boxes[up].min.Z, window(up, low)
            if meshes[up] is None or meshes[low] is None or meshes[up].status() != mf.Error.NoError or meshes[low].status() != mf.Error.NoError:
                supports[(up, low)] = None
            else:
                lo = [min(boxes[up].min.X, boxes[low].min.X) - 1, min(boxes[up].min.Y, boxes[low].min.Y) - 1]
                size = [max(boxes[up].max.X, boxes[low].max.X) + 1 - lo[0], max(boxes[up].max.Y, boxes[low].max.Y) + 1 - lo[1]]
                band = lambda m, z0, z1: (m ^ mf.Manifold.cube((size[0], size[1], z1 - z0)).translate((lo[0], lo[1], z0))).project()
                supports[(up, low)] = (band(meshes[up], z, z + 0.2) ^ band(meshes[low], z - w, z + BED_TOLERANCE_MM)).area() > 1e-3
        return supports[(up, low)]
    changed = True
    while changed:
        changed = False
        for i, j, d in near_pairs:
            for up, low in ((i, j), (j, i)):
                if up not in grounded and low in grounded and boxes[low].min.Z < boxes[up].min.Z - BED_TOLERANCE_MM:
                    try:
                        held = held_up(up, low)
                    except Exception as e:
                        held = None
                        errors.append(f'support of {names[up]} on {names[low]}: {type(e).__name__}: {e}'[:200])
                    if held is None: support_unknown.add(up)
                    elif held: grounded.add(up); rests[up] = (low, d); changed = True
    above = []
    for k in range(len(solids)):
        z = boxes[k].min.Z
        if z <= BED_TOLERANCE_MM: continue
        row = {'solid': names[k], 'starts_mm_above_bed': round(z, 3), 'at': r3(((boxes[k].min.X + boxes[k].max.X) / 2, (boxes[k].min.Y + boxes[k].max.Y) / 2, z))}
        if k in rests: row.update(rests_on=names[rests[k][0]], gap_below_mm=round(rests[k][1], 4))
        elif k in support_unknown: row['support_not_measured'] = True
        above.append(row)
    floating = [r for r in above if 'rests_on' not in r]
    severed = [d for d in declared if d['solids'] != 1]
    def capped(items, say, kind):
        out = [say(x) for x in items[:8]]
        if len(items) > 8: out.append(f'... and {len(items) - 8} more {kind} (see bodies)')
        return out
    weld = 'they weld when printed' if in_place else 'a fit, not checked against print-in-place (P["print_in_place"] is False)'
    problems = (capped(fused, lambda r: f'{r["a"]} and {r["b"]} touch or overlap at {r["at"]}: they print as one piece', 'touching or overlapping pairs') +
                (capped(under, lambda r: f'{r["a"]} and {r["b"]} are {r["gap_mm"]} mm apart at {r["at"]}{"" if r["exact"] else " (screened, not measured exactly)"}, under the {clearance} mm print-in-place clearance: {weld}; if these bodies are shown assembled rather than printed in place, set P["print_in_place"] = False', 'pairs under the clearance') if in_place else []) +
                capped(unsure, lambda r: f'{r["a"]} and {r["b"]} screen at {r["gap_mm"]} mm, within the screen error of the {clearance} mm clearance, and were not measured exactly (exact cap or time budget)', 'unconfirmed pairs') +
                [f'body "{d["body"]}" is {d["solids"]} separate solids: something cuts it apart' if d['solids'] > 1 else f'body "{d["body"]}" has no solid' for d in severed] +
                capped(below, lambda r: f'{r["solid"]} reaches {r["lowest_z_mm"]} mm, below the print plate (Z = 0): the plate cuts it off', 'solids below the plate') +
                capped(floating, lambda r: f'{r["solid"]} starts {r["starts_mm_above_bed"]} mm above the print plate (Z = 0) and whether a solid under it reaches the plate could not be measured (a tessellation that does not close)' if r.get('support_not_measured') else f'{r["solid"]} starts {r["starts_mm_above_bed"]} mm above the print plate (Z = 0) with no solid under it that reaches the plate: its first layer is printed on air', 'floating solids'))
    if unmeasured:
        problems.append(f'{len(unmeasured)} near pair(s) were not measured ({", ".join(sorted({u[2] for u in unmeasured}))}); see bodies.pairs_not_measured')
    return {'solids': len(solids), 'clearance_mm': clearance, 'clearance_source': source, 'print_in_place': in_place,
            'declared_bodies': declared or None, 'pairs_measured': len(rows), 'exact_measurements': exact_calls, 'screened_only': screened_only,
            'pairs_not_measured': [{'a': u[0], 'b': u[1], 'why': u[2]} for u in unmeasured], 'errors': errors,
            'fused': fused, 'too_close': under, 'unconfirmed': unsure, 'closest': closest,
            'above_bed': above, 'below_bed': below, 'severed': severed, 'problems': problems,
            'seconds': round(time.monotonic() - started, 3)}


def evidence(assembly, motions=False, stiffness=False, manufacturability=None):
    """What this result does and does not establish, so valid geometry is never read as a working part."""
    checked = ['the exported mesh is closed, manifold and consistently wound, and the STEP agrees with it (valid, checks)',
               'bounds, size, volumes and solid count of the exported files']
    mfg_issues = list(manufacturability.get('issues') or []) if isinstance(manufacturability, dict) else []
    mfg_checked = isinstance(manufacturability, dict) and manufacturability.get('checked') is True
    mfg_complete = mfg_checked and manufacturability.get('complete', True) is True
    not_checked = ['fit to the real object or a mating part (use cad_check_fit per state)',
                   'strength, fatigue and dynamic behaviour' if stiffness else 'strength, stiffness or how it holds under load',
                   'motion between sampled poses, snap and flex behaviour' if motions else 'motion, articulated poses and snap or flex behaviour',
                   'printing: exact toolpaths and support placement are verified by slice_stl; bed adhesion is not checked (horizontal unsupported roofs and open-mouth bridges were screened geometrically in manufacturability)' if mfg_checked else 'printing: supports, bridges and bed adhesion are the slicer\'s answer']
    if mfg_checked:
        checked.append('broad horizontal unsupported roofs, cantilevers and open-mouth bridges above the plate (manufacturability; failures are in problems)')
        if not mfg_complete:
            not_checked.append('complete manufacturability coverage: screening was truncated (' + str(manufacturability.get('incomplete_reason') or 'cap reached') + ')')
    if motions:
        checked.append('the requested motions at sampled poses, with measured gaps, stops and spring travel where specified')
    if stiffness:
        checked.append('linear static displacement of the identified component under the declared loads and boundary conditions')
    if assembly is None:
        not_checked.append('gaps between separate bodies and contact with the print plate (mesh mode has no solids)')
        return {'checked': checked, 'not_checked': not_checked, 'problems': mfg_issues}
    if 'error' in assembly:
        not_checked.append('gaps between separate bodies: the measurement failed (' + assembly['error'] + ')')
        return {'bodies': assembly, 'checked': checked, 'not_checked': not_checked, 'problems': ['bodies could not be measured: ' + assembly['error']] + mfg_issues}
    checked.append('whether each solid stands on the print plate (Z = 0 of the exported frame) or rests on a solid that does, and whether any reaches below it (bodies; failures are in problems)')
    if assembly['solids'] > 1:
        pairs = f'the closest approach of each near pair of the {assembly["solids"]} solids'
        rule = (f'against a {assembly["clearance_mm"]} mm print-in-place clearance ({assembly["clearance_source"]})' if assembly['print_in_place']
                else 'for touching or overlap only: the script says its bodies are shown assembled (P["print_in_place"] is False)')
        if assembly['pairs_not_measured'] or assembly['unconfirmed']:
            not_checked.append(f'{pairs} {rule}: {len(assembly["pairs_not_measured"])} pair(s) were not measured and {len(assembly["unconfirmed"])} only screened (bodies)')
        else:
            checked.append(f'{pairs} {rule}, screened on tessellations and measured exactly where the screen could not clear them (bodies; failures are in problems)')
        if not assembly['print_in_place']:
            not_checked.append('print-in-place clearance: the bodies are declared as shown assembled')
    if assembly['declared_bodies']:
        checked.append('whether each labelled body is exactly one solid (bodies.declared_bodies; failures are in problems)')
    elif assembly['solids'] > 1:
        not_checked.append('which solids are meant to be separate bodies: return Compound(children=[...]) with a label on each body so a severed piece cannot pass for one')
    return {'bodies': assembly, 'problems': list(assembly['problems']) + mfg_issues, 'checked': checked, 'not_checked': not_checked}


def _draw_triangles(draw, xy, shades, outlines, order):
    """Batch the NumPy-to-Pillow conversion but keep strokes in the same depth order as their faces."""
    # A dense STL can have 250,000 faces. Limit the number of temporary Python lists per view.
    for start in range(0, len(order), 8192):
        batch = order[start:start + 8192]
        points = xy[batch].reshape(-1, 6).tolist()
        colours = (shades[batch, None] * (79, 166, 186)).astype(np.uint8).tolist()
        for p, colour, (ab, bc, ca) in zip(points, colours, outlines[batch].tolist()):
            draw.polygon(p, fill=tuple(colour))
            if ab: draw.line(p[:4], fill=(27, 62, 70), width=2)
            if bc: draw.line(p[2:], fill=(27, 62, 70), width=2)
            if ca: draw.line(p[4:] + p[:2], fill=(27, 62, 70), width=2)


def render(m, folder):
    folder.mkdir(exist_ok=True)
    tri, normals = np.asarray(m.triangles), np.asarray(m.face_normals)
    centres = tri.mean(axis=1)
    # Keep only boundaries, creases and view silhouettes, not every STL triangle.
    # Each stroke is painted with its triangle so nearer surfaces hide rear edges.
    edges = np.sort(m.faces[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
    # A pair of vertex indices is a single integer key. Sorting scalar keys avoids
    # NumPy's structured row comparison without changing the stable edge order.
    _, inverse, counts = np.unique(edges[:, 0] * len(m.vertices) + edges[:, 1], return_inverse=True, return_counts=True)
    ordered = np.argsort(inverse, kind='stable')
    starts = np.cumsum(counts) - counts
    paired = np.flatnonzero(counts == 2)
    a, b = ordered[starts[paired]] // 3, ordered[starts[paired] + 1] // 3
    feature = counts != 2
    feature[paired] = np.einsum('ij,ij->i', normals[a], normals[b]) < math.cos(math.radians(35))
    views = [('front', 0, 2, 1, 1), ('back', 0, 2, 1, -1), ('left', 1, 2, 0, -1),
             ('right', 1, 2, 0, 1), ('top', 0, 1, 2, 1), ('bottom', 0, 1, 2, -1)]
    extents = m.extents

    def orthographic(view):
        name, u, v, depth, sign = view
        im = Image.new('RGB', (800, 800), '#f5f5f2')
        draw = ImageDraw.Draw(im)
        xy = tri[:, :, [u, v]].copy()
        xy[:, :, 0] *= sign * (-1 if depth == 1 else 1)
        lo, hi = xy.min(axis=(0, 1)), xy.max(axis=(0, 1))
        extent = max(hi - lo)
        if extent <= 0: raise ValueError('Empty mesh extent')
        xy = (xy - (lo + hi) / 2) * (680 / extent) + 400
        xy[:, :, 1] = 800 - xy[:, :, 1]
        light = np.zeros(3); light[depth] = sign * .85; light[v] = .45; light[u] = -.3 * sign * (-1 if depth == 1 else 1)
        light /= np.linalg.norm(light)
        shades = .4 + .6 * np.clip(normals @ light, 0, 1)
        # Parallel interior walls otherwise get exactly the same flat lighting as
        # the near wall, concealing openings that look onto the back of a cavity.
        depths = tri[:, :, depth] * sign
        span = float(np.ptp(depths))
        near = (centres[:, depth] * sign - depths.min()) / span if span > 0 else np.ones(len(tri))
        shades *= .76 + .24 * near
        outlines = feature.copy()
        facing = normals[:, depth] * sign > 1e-8
        outlines[paired] |= facing[a] != facing[b]
        outlines = outlines[inverse].reshape(-1, 3)
        _draw_triangles(draw, xy, shades, outlines, np.argsort(centres[:, depth] * sign, kind='stable'))
        draw.text((24, 22), name + ' | ' + ', '.join(f'{x:.2f}' for x in extents) + ' mm', fill='black')
        im.save(folder / (name + '.png'))
        return im.resize((534, 534), Image.LANCZOS)

    # Workers read only precomputed arrays and own their image and encoding buffers.
    # The calling thread alone accesses the mesh and composes the sheet, in view order.
    with ThreadPoolExecutor(max_workers=2) as pool:
        images = pool.map(orthographic, views)
        big = perspective(m, 1600)
        label = 'perspective, from the front right and above | ' + ' x '.join(f'{x:.1f}' for x in extents) + ' mm'
        ImageDraw.Draw(big).text((28, 24), label, fill='black', font=ImageFont.load_default(size=30))
        big.resize((800, 800), Image.LANCZOS).save(folder / 'perspective.png')
        images = list(images)
    paths = {name: str(folder / (name + '.png')) for name, *_ in views}
    paths['perspective'] = str(folder / 'perspective.png')
    sheet = Image.new('RGB', (1600 + 2 * 534, 1602), 'white')
    sheet.paste(big, (0, 0))
    for i, im in enumerate(images): sheet.paste(im, (1600 + (i % 2) * 534, (i // 2) * 534))
    sheet.save(folder / 'contact.png'); paths['contact'] = str(folder / 'contact.png')
    return paths


def _ahead_of(corners, near):
    """The parts beyond the near plane of triangles that cross it. Each corner is (right, up, depth, light); every
    row comes back with the triangle it is part of."""
    beyond = corners[:, :, 2] > near
    pieces, sources = [], []
    for ahead in (1, 2):
        ids = np.flatnonzero(beyond.sum(axis=1) == ahead)
        # Turn each triangle, keeping its winding, until its odd corner out comes first.
        first = (beyond[ids] == (ahead == 1)).argmax(axis=1)
        a, b, c = (corners[ids, (first + i) % 3] for i in range(3))
        ab, ac = (a + ((near - a[:, 2]) / (o[:, 2] - a[:, 2]))[:, None] * (o - a) for o in (b, c))
        ab[:, 2] = ac[:, 2] = near
        for piece in ([(a, ab, ac)] if ahead == 1 else [(ab, b, c), (ab, c, ac)]):
            pieces.append(np.stack(piece, axis=1))
            sources.append(ids)
    return np.concatenate(pieces), np.concatenate(sources)


def perspective(m, size=1600, azimuth=35.0, elevation=26.0, focus=None, colours=None, creases=True):
    """A three-quarter view in true perspective with a depth buffer (large flat faces defeat depth sorting at an
    angle). Seen from the front (-Y) turned `azimuth` degrees towards +X and raised `elevation` degrees, through a
    28 degree lens, framed to fill the picture. Smooth shading across facets that meet within 40 degrees, so a
    lofted or filleted surface reads as one surface and a real edge stays an edge; outlines where the surface steps
    in depth or creases by more than 35 degrees. Every array operation is over all triangles at once.
    `focus` (centre, radius) frames that ball instead of the whole mesh; `colours` gives each triangle its own RGB;
    `creases` off leaves only the outlines, for a dense scan."""
    V, F, N = np.asarray(m.vertices, float), np.asarray(m.faces), np.asarray(m.face_normals, float)
    centre, radius = focus or (m.bounds.mean(axis=0), max(float(np.linalg.norm(m.extents)) / 2, 1e-9))
    az, el = math.radians(azimuth), math.radians(elevation)
    to_eye = np.array([math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)])
    d = -to_eye
    r = np.cross(d, [0, 0, 1.0])
    # Straight down or up, "right" is what it was on the way there.
    r = r / np.linalg.norm(r) if np.linalg.norm(r) > 1e-6 else np.array([math.cos(az), math.sin(az), 0.0])
    u = np.cross(r, d)
    eye = centre + to_eye * radius / math.sin(math.radians(14)) * 1.06
    q = V - eye
    zc = q @ d
    if focus is None:
        tx, ty = (q @ r) / zc, (q @ u) / zc
        zoom = 0.86 * size / max(float(np.ptp(tx)), float(np.ptp(ty)), 1e-12)
        X = size / 2 + zoom * (tx - (tx.min() + tx.max()) / 2)
        Y = size / 2 - zoom * (ty - (ty.min() + ty.max()) / 2)
        ahead = np.ones(len(F), bool)
    else:                                              # up close, part of the mesh can be beside or behind the eye
        near = 0.05 * radius
        beyond = zc[F] > near
        ahead, crosses = beyond.all(axis=1), beyond.any(axis=1) & ~beyond.all(axis=1)
        zc = np.maximum(zc, near)
        zoom = 0.43 * size / math.tan(math.asin(min(1.0, radius / float(np.linalg.norm(eye - centre)))))
        X, Y = size / 2 + zoom * (q @ r) / zc, size / 2 - zoom * (q @ u) / zc
    W = 1.0 / zc                                       # inverse depth is affine across a triangle on screen
    # light: key from the upper left of the viewer, a weaker fill from the right
    key = -0.55 * r + 0.75 * u - 0.45 * d; key /= np.linalg.norm(key)
    fill = 0.8 * r + 0.15 * u - 0.6 * d; fill /= np.linalg.norm(fill)
    lum = lambda n: 0.26 + 0.58 * np.clip(n @ key, 0, None) + 0.2 * np.clip(n @ fill, 0, None)
    vn = np.asarray(m.vertex_normals, float)
    corner = vn[F]                                     # (T, 3, 3): use the vertex normal only where it is this face's
    smooth = np.einsum('tkj,tj->tk', corner, N) > 0.766
    L = np.where(smooth, lum(corner.reshape(-1, 3)).reshape(-1, 3), lum(N)[:, None])
    facing = np.einsum('ij,ij->i', N, V[F].mean(axis=1) - eye) < 0
    if m.is_watertight:
        front = facing                                 # a closed solid: its back faces are never seen
    else:                                              # an open scan is seen from both sides: light the side that faces the eye
        front = np.ones(len(F), bool)
        L = np.where(facing[:, None], L, np.where(smooth, lum(-corner.reshape(-1, 3)).reshape(-1, 3), lum(-N)[:, None]))
        N = np.where(facing[:, None], N, -N)
    drawn = np.flatnonzero(front & ahead)
    x, y, w, light = X[F][drawn], Y[F][drawn], W[F][drawn], L[drawn]
    if focus is not None:
        cut = np.flatnonzero(front & crosses)          # a large face can run from the detail to behind the eye
        if len(cut):
            corners = q[F[cut]]
            part, source = _ahead_of(np.dstack([corners @ r, corners @ u, corners @ d, L[cut]]), near)
            x = np.concatenate([x, size / 2 + zoom * part[:, :, 0] / part[:, :, 2]])
            y = np.concatenate([y, size / 2 - zoom * part[:, :, 1] / part[:, :, 2]])
            w, light = np.concatenate([w, 1.0 / part[:, :, 2]]), np.concatenate([light, part[:, :, 3]])
            drawn = np.concatenate([drawn, cut[source]])
        # and only what reaches the picture is drawn
        seen = (x.max(axis=1) > 0) & (x.min(axis=1) < size) & (y.max(axis=1) > 0) & (y.min(axis=1) < size)
        x, y, w, light, drawn = x[seen], y[seen], w[seen], light[seen], drawn[seen]
    det = (x[:, 1] - x[:, 0]) * (y[:, 2] - y[:, 0]) - (x[:, 2] - x[:, 0]) * (y[:, 1] - y[:, 0])
    ok = np.abs(det) > 1e-12
    x, y, w, L, drawn, det = x[ok], y[ok], w[ok], light[ok], drawn[ok], det[ok]
    Nf = N[drawn]
    own = None if colours is None else np.asarray(colours, dtype=np.float32)[drawn]
    if not len(x):                                     # nothing faces the eye (a mesh seen exactly edge-on)
        return Image.new('RGB', (size, size), '#f5f5f2')
    # Up close a corner can lie a million pixels outside the picture: measure from the middle, where they are small.
    x0, y0 = (x[:, 0], y[:, 0]) if focus is None else (np.full(len(x), size / 2), np.full(len(y), size / 2))
    def plane(a):                                      # a(px, py) = a0 + gx (px - x0) + gy (py - y0)
        gx = ((a[:, 1] - a[:, 0]) * (y[:, 2] - y[:, 0]) - (a[:, 2] - a[:, 0]) * (y[:, 1] - y[:, 0])) / det
        gy = ((a[:, 2] - a[:, 0]) * (x[:, 1] - x[:, 0]) - (a[:, 1] - a[:, 0]) * (x[:, 2] - x[:, 0])) / det
        return a[:, 0] + gx * (x0 - x[:, 0]) + gy * (y0 - y[:, 0]), gx, gy
    w0, wx, wy = plane(w)
    l0, lx, ly = plane(L)
    # rows each triangle covers (pixel centres at +0.5), then the columns of each row
    r0 = np.clip(np.ceil(y.min(axis=1) - 0.5), 0, size - 1).astype(np.int64)
    r1 = np.clip(np.floor(y.max(axis=1) - 0.5), 0, size - 1).astype(np.int64)
    rows = np.maximum(r1 - r0 + 1, 0)
    t = np.repeat(np.arange(len(x)), rows)
    row = r0[t] + (np.arange(len(t)) - np.repeat(np.cumsum(rows) - rows, rows))
    yc = row + 0.5
    lo, hi = np.full(len(t), np.inf), np.full(len(t), -np.inf)
    for a, b in ((0, 1), (1, 2), (2, 0)):
        ya, yb, xa, xb = y[t, a], y[t, b], x[t, a], x[t, b]
        crosses = ((ya <= yc) & (yc < yb)) | ((yb <= yc) & (yc < ya))
        xi = xa + (yc - ya) * (xb - xa) / np.where(crosses, yb - ya, 1.0)
        lo, hi = np.where(crosses, np.minimum(lo, xi), lo), np.where(crosses, np.maximum(hi, xi), hi)
    c0 = np.clip(np.ceil(np.where(np.isfinite(lo), lo, 0) - 0.5), 0, size - 1).astype(np.int64)
    c1 = np.clip(np.floor(np.where(np.isfinite(hi), hi, -1) - 0.5), -1, size - 1).astype(np.int64)
    cols = np.maximum(c1 - c0 + 1, 0)
    cols[~np.isfinite(lo) | (lo > size)] = 0
    k = np.repeat(np.arange(len(t), dtype=np.int32), cols)
    px = (c0[k] + (np.arange(len(k)) - np.repeat(np.cumsum(cols) - cols, cols))).astype(np.int32)
    tri, py = t[k].astype(np.int32), row[k].astype(np.int32)
    del k
    dx, dy = (px + 0.5 - x0[tri]).astype(np.float32), (py + 0.5 - y0[tri]).astype(np.float32)
    wv = w0[tri] + wx[tri] * dx + wy[tri] * dy
    pix = py.astype(np.int64) * size + px
    del px, py
    zbuf = np.zeros(size * size)
    np.maximum.at(zbuf, pix, wv)
    win = wv >= zbuf[pix]
    tid = np.full(size * size, -1, dtype=np.int32)
    tid[pix[win]] = tri[win]
    shade = np.zeros(size * size, dtype=np.float32)
    shade[pix[win]] = np.clip(l0[tri[win]] + lx[tri[win]] * dx[win] + ly[tri[win]] * dy[win], 0, 1)
    del tri, dx, dy, wv, pix, win
    tid, zbuf, shade = tid.reshape(size, size), zbuf.reshape(size, size), shade.reshape(size, size)
    solid = tid >= 0
    # Each adjacent pair needs just one crease test. Depth steps are directional:
    # extrapolate each face's reciprocal depth toward its neighbour, in both directions.
    # Slices avoid four copies of the full depth and normal buffers and never wrap.
    nrm = Nf[tid].astype(np.float32)
    threshold = 1.6 * zbuf / zoom
    edge = np.zeros_like(solid)
    before, after = slice(None, -1), slice(1, None)
    for slope, a, b in ((wy, before, after), (wx, (slice(None), before), (slice(None), after))):
        gradient = slope[tid]
        crease = np.einsum('ijk,ijk->ij', nrm[a], nrm[b]) < (math.cos(math.radians(35)) if creases else -2)
        forward = np.abs(zbuf[b] - (zbuf[a] + gradient[a])) > threshold[a]
        backward = np.abs(zbuf[a] - (zbuf[b] - gradient[b])) > threshold[b]
        edge[a] |= solid[a] & (~solid[b] | crease | ((zbuf[b] < zbuf[a]) & forward))
        edge[b] |= solid[b] & (~solid[a] | ((zbuf[a] < zbuf[b]) & backward))
    edge |= np.roll(edge, 1, axis=0) & solid | np.roll(edge, 1, axis=1) & solid
    del gradient, threshold, nrm, crease, forward, backward
    rgb = np.empty((size, size, 3), dtype=np.float32)
    ramp = np.linspace(0, 1, size)[:, None]
    for c, (base, dark, top, bottom) in enumerate(((79, 22, 247, 240), (166, 46, 247, 240), (186, 52, 244, 238))):
        if own is not None:
            base = own[tid, c]
            dark = base * .28
        rgb[:, :, c] = np.where(solid, base * shade + dark * (1 - shade), top + (bottom - top) * ramp)
    rgb[edge] = (27, 62, 70)
    return Image.fromarray(rgb.clip(0, 255).astype(np.uint8), 'RGB')


def triangle_distance(a, b):
    """Distance for one A triangle against N B triangles: vertex/face and all 9 edge pairs."""
    n = len(b)
    distances = []
    for i in range(3):
        q = trimesh.triangles.closest_point(b, np.repeat(a[i][None, :], n, axis=0))
        distances.append(np.linalg.norm(q - a[i], axis=1))
        q = trimesh.triangles.closest_point(np.repeat(a[None, :, :], n, axis=0), b[:, i, :])
        distances.append(np.linalg.norm(q - b[:, i, :], axis=1))
    for i in range(3):
        u = a[(i + 1) % 3] - a[i]
        for j in range(3):
            v = b[:, (j + 1) % 3] - b[:, j]
            w = a[i] - b[:, j]
            aa = np.dot(u, u); bb = v @ u; cc = np.einsum('ij,ij->i', v, v)
            dd = w @ u; ee = np.einsum('ij,ij->i', v, w)
            denom = aa * cc - bb * bb
            s = np.clip(np.divide(bb * ee - cc * dd, denom, out=np.zeros(n), where=denom > 1e-20), 0, 1)
            t = np.clip((bb * s + ee) / np.maximum(cc, 1e-30), 0, 1)
            s = np.clip((bb * t - dd) / max(aa, 1e-30), 0, 1)
            distances.append(np.linalg.norm(w + s[:, None] * u - t[:, None] * v, axis=1))
    return float(np.min(distances))


def minimum_gap(a, b):
    # AABB pruning is complete: every candidate closer than the current upper bound has intersecting expanded boxes.
    if len(a.faces) > len(b.faces): a, b = b, a
    best = float(fast_closest_distance(b, a.vertices[:32]).min())
    if best <= 1e-8: return 0.0
    tree = b.triangles_tree
    pairs = 0
    for tri in a.triangles:
        lo, hi = tri.min(0) - best, tri.max(0) + best
        indices = list(tree.intersection(np.r_[lo, hi]))
        pairs += len(indices)
        if pairs > 10000000: raise ValueError('Fit distance exceeds the 10-million triangle-pair budget; simplify the meshes.')
        if indices: best = min(best, triangle_distance(tri, b.triangles[indices]))
        if best <= 1e-8: return 0.0
    return best


def fit(request):
    a, b = mesh(request['model']), mesh(request['reference'])
    transform = request.get('transform', {})
    if not isinstance(transform, dict) or set(transform) - {'translation_mm', 'rotation_deg'}:
        raise ValueError('transform supports only explicit rigid translation_mm and rotation_deg; scaling is never implicit.')
    translation = np.asarray(transform.get('translation_mm', [0, 0, 0]), dtype=float)
    rotation = np.asarray(transform.get('rotation_deg', [0, 0, 0]), dtype=float)
    if translation.shape != (3,) or rotation.shape != (3,) or not np.isfinite(np.r_[translation, rotation]).all():
        raise ValueError('Transform requires finite three-number vectors.')
    matrix = trimesh.transformations.euler_matrix(*np.radians(rotation), axes='sxyz'); matrix[:3, 3] = translation
    b.apply_transform(matrix)
    ma, mb = manifold(a), manifold(b)
    if not solid(a) or not solid(b) or ma.status() != mf.Error.NoError or mb.status() != mf.Error.NoError:
        raise ValueError('Fit checks require positively wound watertight manifold STL meshes; repair open scans explicitly before checking.')
    overlap = ma ^ mb
    if overlap.status() != mf.Error.NoError: raise ValueError('Mesh interference Boolean failed.')
    volume = float(overlap.volume())
    gap = 0.0 if volume > 1e-8 else minimum_gap(a, b)
    clearance = request.get('clearance_mm', 0)
    return {'units': 'mm', 'interference_volume_mm3': volume, 'minimum_gap_mm': gap,
            'clearance_mm': clearance, 'clear': volume <= 1e-8 and gap + 1e-8 >= clearance,
            'transform': {'translation_mm': translation.tolist(), 'rotation_deg': rotation.tolist()},
            'method': 'Manifold3D float32 interference; float64 triangle surface distance (vertex/face and edge/edge)',
            'reference_rescaled': False}
