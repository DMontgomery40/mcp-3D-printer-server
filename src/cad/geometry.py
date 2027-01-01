"""Independent geometry checks, six orthographic views, a perspective view and triangle-exact surface separation."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import hashlib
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


def _winding_number(vertices, faces, point):
    """Exact generalized winding number of a closed triangle shell at `point` (Van Oosterom & Strackee 1983).
    +1 inside an outward-wound shell, -1 inside an inward-wound cavity shell, 0 outside."""
    a = vertices[faces[:, 0]] - point
    b = vertices[faces[:, 1]] - point
    c = vertices[faces[:, 2]] - point
    la = np.linalg.norm(a, axis=1)
    lb = np.linalg.norm(b, axis=1)
    lc = np.linalg.norm(c, axis=1)
    num = np.einsum('ij,ij->i', a, np.cross(b, c))
    den = (la * lb * lc
           + np.einsum('ij,ij->i', a, b) * lc
           + np.einsum('ij,ij->i', b, c) * la
           + np.einsum('ij,ij->i', c, a) * lb)
    return float(np.sum(2.0 * np.arctan2(num, den)) / (4.0 * math.pi))


_MAX_WINDING_FACE_EVALS = 2_000_000


def _shell_volume(vertices, faces):
    """Signed volume of a closed triangle shell (positive = outward, negative = inward cavity)."""
    # Translate the closed shell before summing signed tetrahedra. For
    # large survey coordinates the origin terms otherwise almost cancel.
    tri = vertices[faces] - vertices[faces[0, 0]]
    return float(np.einsum('ij,ij->i', tri[:, 0], np.cross(tri[:, 1], tri[:, 2])).sum() / 6.0)


def _shell_probes(vertices, faces, *, single=False):
    """Representative sample points on a shell: largest-triangle centroid, plus up to 6 AABB-extremal vertices."""
    tri = vertices[faces]
    areas2 = np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1)
    centroid = tri[int(np.argmax(areas2))].mean(axis=0)
    if single:
        return np.asarray([centroid], dtype=float)
    uniq_idx = np.unique(faces)
    pts = vertices[uniq_idx]
    ext = [centroid]
    for axis in range(3):
        ext.append(pts[int(np.argmin(pts[:, axis]))])
        ext.append(pts[int(np.argmax(pts[:, axis]))])
    return np.unique(np.asarray(ext, dtype=float), axis=0)


def _crossing_faces(a, b, na, nb, eps):
    """A positive-length intersection through the interiors of two faces.
    Adjacent triangles, grazing edges and coplanar patches do not qualify.
    Both triangles must straddle the other's plane. Then their sections
    on the planes' common line must overlap in its dominant coordinate.
    """
    da = np.einsum('ijk,ik->ij', a - b[:, :1], nb)
    db = np.einsum('ijk,ik->ij', b - a[:, :1], na)
    ids = np.flatnonzero((da.min(1) < -eps) & (da.max(1) > eps) &
                         (db.min(1) < -eps) & (db.max(1) > eps))
    if not len(ids):
        return False
    axis = np.abs(np.cross(na[ids], nb[ids])).argmax(1)

    def section(tri, dist):
        d = dist[ids]
        # Treat an on-plane vertex as nonnegative so each triangle has
        # exactly two sign changes, even when the line meets a vertex.
        row, i = np.nonzero((d < 0) != (np.roll(d, -1, axis=1) < 0))
        j = (i + 1) % 3
        t = d[row, i] / (d[row, i] - d[row, j])
        x, y = tri[ids[row], i, axis[row]], tri[ids[row], j, axis[row]]
        cuts = (x + (y - x) * t).reshape(-1, 2)
        return cuts.min(1), cuts.max(1)

    lo, hi = section(a, da)
    start, end = section(b, db)
    return bool(np.any(np.minimum(hi, end) - np.maximum(lo, start) > eps))


def surface_crossings(m, max_pairs=10_000_000):
    """Screen raw meshes for folds through another face, even in one closed
    shell. Balanced edge counts and positive signed volume cannot detect this.
    None means the broad-phase budget was exhausted, never a clear result.
    """
    faces = np.asarray(m.triangles)
    lo, hi = faces.min(1), faces.max(1)
    tree, normals = m.triangles_tree, np.asarray(m.face_normals)
    eps = 1e-9 + 64 * np.finfo(float).eps * np.max(np.abs(m.bounds))
    # Even an adversarial mesh of coincident boxes must not make a query
    # allocate more than about a million candidate indices at a time.
    batch = min(2048, max(1, 1_000_000 // len(faces)))
    for start in range(0, len(faces), batch):
        end = min(start + batch, len(faces))
        others, counts = tree.intersection_v(lo[start:end], hi[start:end])
        if len(others) > max_pairs:
            return None
        max_pairs -= len(others)
        here = np.repeat(np.arange(start, end), counts.astype(np.int64))
        keep = here < others
        here, others = here[keep], others[keep]
        for k in range(0, len(here), 8192):
            i, j = here[k:k+8192], others[k:k+8192]
            if _crossing_faces(faces[i], faces[j], normals[i], normals[j], eps):
                return True
    return False


def _shell_crossing(verts, origin, a, b):
    """Closed shells must be disjoint or nested. A partial volume intersection
    catches crossing bars even when none of the winding probes is inside.
    Orient cavities outward only for this comparison. A full enclosure is
    left to signed winding, so an island inside a hollow body remains valid.
    """
    def enclosed(shell):
        if 'enclosed' not in shell:
            faces = shell['faces']
            indices, mapped = np.unique(faces.reshape(-1), return_inverse=True)
            local = mapped.reshape(-1, 3)
            if shell['volume'] < 0:
                local = local[:, ::-1]
            volume = mf.Manifold(mf.Mesh64(verts[indices] - origin, np.ascontiguousarray(local, dtype=np.uint64)))
            if volume.status() != mf.Error.NoError or volume.is_empty():
                raise ValueError('shell_boolean_failed')
            shell['enclosed'] = volume
        return shell['enclosed']

    left, right = enclosed(a), enclosed(b)
    cut = left ^ right
    shared, smaller = float(cut.volume()), min(float(left.volume()), float(right.volume()))
    if (cut.status() != mf.Error.NoError or not math.isfinite(shared) or not math.isfinite(smaller)
            or smaller <= 0 or shared < -1e-9 or shared > smaller + max(1e-9, smaller * 1e-10)):
        raise ValueError('shell_boolean_failed')
    # Ignore numerical residue at a tangency or a complete enclosure.
    return shared > 1e-9 and smaller - shared > max(1e-9, smaller * 1e-10)


def mesh_regions(m, *, watertight=None, consistent=None, touching=None, max_winding_face_evals=_MAX_WINDING_FACE_EVALS):
    """Classify connected surface shells into material bodies vs enclosed internal cavities using
    verified watertight winding and 3D solid-angle containment parity.

    - Preserves `mesh_components` as the true surface shell count.
    - Fast-paths single-shell meshes and disjoint multi-body plates via vectorized AABB culling.
    - Bounds aggregate solid-angle face evaluations (`max_winding_face_evals`) so pathological
      high-triangle porous meshes skip classification quickly as unknown (`complexity_cap_exceeded`)
      without blocking or timing out.
    - A valid outer material shell has positive signed volume and net enclosing depth == 0
      (including a detached body floating inside an enclosed void where outer +1 and cavity -1 cancel).
    - A valid internal cavity boundary has negative signed volume and net enclosing depth == 1.
    - Erroneously nested positive solids (depth != 0), inverted free-space shells (vol < 0, depth != 1),
      degenerate shells, or probes disagreeing on containment set `mesh_solids = None,
      internal_cavities = None` with `invalid_shells > 0` and `mesh_regions_reason = 'invalid_shell_nesting'`.
    - Non-watertight or inconsistently wound meshes leave `mesh_solids`, `internal_cavities`, and
      `invalid_shells` as `None` with an explicit `mesh_regions_reason`.
    - Compare overlapping shell pairs by enclosed volume too. Neither this nor winding
      proves the absence of self-intersection within a single connected surface.
    """
    if watertight is None or consistent is None:
        watertight, consistent = closed(m)
    if touching is None and watertight and not m.is_watertight:
        touching = int(_surfaces(m, _edges(m)[1]).max()) + 1

    if touching:
        labels = _surfaces(m, _edges(m)[1])
        shell_count = int(labels.max()) + 1 if len(labels) else 0
    else:
        labels = trimesh.graph.connected_component_labels(m.face_adjacency, node_count=len(m.faces))
        shell_count = int(labels.max()) + 1 if len(labels) else 0

    if shell_count == 0:
        return {
            'mesh_components': 0,
            'mesh_solids': None,
            'internal_cavities': None,
            'invalid_shells': None,
            'mesh_regions_reason': 'empty_mesh',
        }
    if not watertight or not consistent:
        return {
            'mesh_components': shell_count,
            'mesh_solids': None,
            'internal_cavities': None,
            'invalid_shells': None,
            'mesh_regions_reason': 'non_watertight' if not watertight else 'inconsistent_winding',
        }

    # O(1) fast path for ordinary single-shell watertight meshes (zero submesh or winding work).
    if shell_count == 1:
        vol = float(m.volume)
        if vol > 1e-9:
            return {
                'mesh_components': 1,
                'mesh_solids': 1,
                'internal_cavities': 0,
                'invalid_shells': 0,
                'mesh_regions_reason': None,
            }
        return {
            'mesh_components': 1,
            'mesh_solids': None,
            'internal_cavities': None,
            'invalid_shells': 1,
            'mesh_regions_reason': 'invalid_shell_nesting',
        }

    verts = np.asarray(m.vertices, dtype=float)
    all_faces = np.asarray(m.faces, dtype=np.int64)
    # Single O(F) grouping pass instead of N scans of `labels`.
    order = np.argsort(labels, kind='mergesort')
    counts = np.bincount(labels, minlength=shell_count)
    offsets = np.cumsum(counts)
    starts = np.empty(shell_count, dtype=np.int64)
    starts[0] = 0
    starts[1:] = offsets[:-1]

    verify_sub = bool(touching)  # when m.is_watertight & consistent, every adjacency component is already closed
    shells = []
    los = np.empty((shell_count, 3), dtype=float)
    his = np.empty((shell_count, 3), dtype=float)

    for k in range(shell_count):
        sub_faces = all_faces[order[starts[k]:offsets[k]]]
        if verify_sub:
            sub_wt, sub_wc = closed(trimesh.Trimesh(verts, sub_faces, process=False))
            is_closed = sub_wt and sub_wc
        else:
            is_closed = True
        vol = _shell_volume(verts, sub_faces) if is_closed else 0.0
        pts = verts[np.unique(sub_faces)]
        lo, hi = pts.min(axis=0), pts.max(axis=0)
        los[k] = lo
        his[k] = hi
        shells.append({
            'faces': sub_faces,
            'closed': is_closed,
            'volume': vol,
            'probes': None,  # lazily computed only if AABB overlaps another shell
        })

    mesh_solids = 0
    internal_cavities = 0
    invalid_shells = 0
    face_evals = 0
    boolean_faces, boolean_pairs, crossed = 0, 0, set()
    origin = (los.min(axis=0) + his.max(axis=0)) / 2
    # Avoid a quadratic scan for a plate containing thousands of islands.
    tree = trimesh.util.bounds_tree(np.hstack([los, his])) if shell_count > 512 else None

    def unknown(reason):
        return {'mesh_components': shell_count, 'mesh_solids': None, 'internal_cavities': None,
                'invalid_shells': None, 'mesh_regions_reason': reason}

    for k, sk in enumerate(shells):
        if not sk['closed'] or abs(sk['volume']) <= 1e-9:
            invalid_shells += 1
            continue
        # Vectorized AABB overlap cull against all other shells (zero winding calls for disjoint plates).
        if tree is None:
            overlap = ((los[k] <= his + 1e-6) & (his[k] >= los - 1e-6)).all(axis=1)
            overlap[k] = False
            cand_ids = np.flatnonzero(overlap)
        else:
            cand_ids = [j for j in tree.intersection(np.r_[los[k] - 1e-6, his[k] + 1e-6]) if j != k]
        if not len(cand_ids):
            if sk['volume'] > 1e-9:
                mesh_solids += 1
            else:
                invalid_shells += 1
            continue

        for j in cand_ids:
            if j <= k or not shells[j]['closed'] or abs(shells[j]['volume']) <= 1e-9:
                continue
            if np.any(los[k] >= his[j]) or np.any(his[k] <= los[j]):
                continue
            boolean_faces += len(sk['faces']) + len(shells[j]['faces'])
            boolean_pairs += 1
            if boolean_faces > 2_000_000 or boolean_pairs > 4096:
                return unknown('complexity_cap_exceeded')
            try:
                if _shell_crossing(verts, origin, sk, shells[j]):
                    crossed.update((k, int(j)))
            except (ValueError, RuntimeError):
                return unknown('shell_boolean_failed')
        if k in crossed:
            invalid_shells += 1
            continue
        if sk['probes'] is None:
            sk['probes'] = _shell_probes(verts, sk['faces'])
        probes = sk['probes']
        wn_sum = 0.0
        bad = False
        for j in cand_ids:
            sj = shells[int(j)]
            if not sj['closed']:
                continue
            jlo, jhi = los[int(j)], his[int(j)]
            in_box = ((probes >= jlo - 1e-6) & (probes <= jhi + 1e-6)).all(axis=1)
            if not in_box.any():
                continue
            # Use a single centroid probe when testing a small negative cavity against a large outer shell,
            # keeping extremal probes for positive-vs-positive overlap checks; always enforce aggregate cap.
            use_probes = probes[in_box][:1] if (sk['volume'] < 0 and len(sj['faces']) > 4096) else probes[in_box]
            need_evals = len(use_probes) * len(sj['faces'])
            if face_evals + need_evals > max_winding_face_evals:
                return unknown('complexity_cap_exceeded')
            face_evals += need_evals
            wns = []
            for p in use_probes:
                w = _winding_number(verts, sj['faces'], p)
                if abs(w - round(w)) > 0.15:
                    bad = True
                    break
                wns.append(int(round(w)))
            if bad:
                break
            if not in_box.all():
                wns.append(0)
            if len(set(wns)) > 1:
                bad = True
                break
            wn_sum += wns[0]

        if bad:
            invalid_shells += 1
            continue
        depth = int(round(wn_sum))
        if sk['volume'] > 1e-9 and depth == 0:
            mesh_solids += 1
        elif sk['volume'] < -1e-9 and depth == 1:
            internal_cavities += 1
        else:
            invalid_shells += 1

    if invalid_shells > 0:
        return {
            'mesh_components': shell_count,
            'mesh_solids': None,
            'internal_cavities': None,
            'invalid_shells': invalid_shells,
            'mesh_regions_reason': 'invalid_shell_nesting',
        }
    return {
        'mesh_components': shell_count,
        'mesh_solids': mesh_solids,
        'internal_cavities': internal_cavities,
        'invalid_shells': 0,
        'mesh_regions_reason': None,
    }


def _step_surfaces_agree(mesh, step):
    """Compare both exports in their shared frame. A bounding box and equal
    volume cannot catch a misplaced bore. Check vertices AND face interiors:
    rim vertices of a missing through hole may all sit on the solid faces.

    As with the project part checks this is a finite geometric screen. Chord
    error and different triangulations preclude comparing vertex lists.
    """
    from purpose import _mesh
    reference = _mesh(step, .01, .1)
    def sample(points):
        if len(points) <= 8192:
            return points
        return points[np.linspace(0, len(points) - 1, 8192, dtype=int)]
    for source, target in ((mesh, reference), (reference, mesh)):
        other = _Proximity(target)
        if (other.outside(sample(source.vertices), .15).any()
                or other.outside(sample(source.triangles_center), .30).any()):
            return False
    return True


def inspect(request):
    import os
    base = Path(request['output']) / request['name']
    m = mesh(str(base) + '.stl')
    # Strip collapsed degenerate STL triangles consistently before manifold/region checks
    # (matching closed(m) so float32 rounding slivers do not trigger false manifold failures).
    flat = (m.faces == np.roll(m.faces, 1, axis=1)).any(axis=1)
    if flat.any() and (~flat).any():
        m = trimesh.Trimesh(m.vertices, m.faces[~flat], process=False)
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
    try:
        regions = mesh_regions(m, watertight=watertight, consistent=consistent, touching=touching)
    except Exception:
        regions = {
            'mesh_components': touching or len(trimesh.graph.connected_components(m.face_adjacency, nodes=np.arange(len(m.faces)))),
            'mesh_solids': None,
            'internal_cavities': None,
            'invalid_shells': None,
            'mesh_regions_reason': 'classification_error',
        }
    # If STEP and confident mesh body counts disagree (e.g. a ball touching a cavity floor merges
    # surface shells in the STL), report the mesh material count as inconclusive while preserving STEP solid_count.
    if step_solids is not None and regions['mesh_solids'] is not None and regions['mesh_solids'] != len(step_solids):
        regions = {
            **regions,
            'mesh_solids': None,
            'internal_cavities': None,
            'mesh_regions_reason': (
                f'step_mesh_count_mismatch: STEP has {len(step_solids)} solid(s) vs '
                f'{regions["mesh_solids"]} mesh material region(s) (e.g. touching shells or tangent cavity contact)'
            ),
        }
    checks = {'watertight': watertight, 'winding_consistent': consistent, 'positive_volume': encloses,
              'manifold': mm.status() == mf.Error.NoError, 'step_valid': bool(step.is_valid) if step is not None else None,
              # A solid design whose STEP holds only shells (seen after rounding a sketch by offsetting it out and
              # back) is not the B-rep it claims to be, however good its mesh looks.
              'step_solids': bool(len(step_solids) >= 1) if step is not None else None,
              'stl_step_bounds_agree': bool(np.max(np.abs(m.bounds - np.array(step_bounds))) <= 0.2) if step_bounds is not None else None}
    step_details = {}
    if step is not None:
        with open(str(base) + '.step', 'rb') as f:
            step_details['step_sha256'] = hashlib.file_digest(f, "sha256").hexdigest()
        step_volume = float(step.volume)
        checks['stl_step_volume_agree'] = bool(step_volume > 0 and abs(float(m.volume) - step_volume) <= max(.2, .005 * step_volume))
        try:
            checks['stl_step_surfaces_agree'] = bool(step_solids and _step_surfaces_agree(m, step))
        except Exception as e:
            checks['stl_step_surfaces_agree'] = False
            step_details['step_comparison_error'] = f'{type(e).__name__}: {e}'[:240]
    # A raw STL has no separate CAD bodies to explain overlapping shells.
    # Require coherent material and voids where classification is decisive.
    # STEP assemblies intentionally keep separate components for the slicer.
    crossings = None
    if step is None and not os.path.lexists(str(base) + '.project.json'):
        checks['shell_nesting'] = regions['invalid_shells'] == 0
        if checks['shell_nesting'] and encloses:
            crossings = surface_crossings(m)
            checks['no_surface_crossings'] = crossings is False
    try:
        assembly = bodies(step, request, step_solids=step_solids) if step is not None else None
    except Exception as e:   # a failed measurement must not cost the person the export; it is reported, not passed
        assembly = {'error': f'{type(e).__name__}: {e}'[:300]}
    # What the part is for, evaluated on the design as it is used (purpose.py): ready, and why not.
    from purpose import _Inspection, _verify_project_part_stls, inspect_purpose
    run = _Inspection()
    try:
        purpose = inspect_purpose(request, step, run)
    except Exception as e:
        why = f'the purpose could not be evaluated: {type(e).__name__}: {e}'[:300]
        purpose = {'declared': None, 'requirements': [], 'loads': [], 'not_checked': [], 'blocked': [why], 'ready': False}
    part_stl_hashes, part_stls_verified, stl_err = None, None, None
    if isinstance(purpose, dict) and ('_part_stl_sha256' in purpose or '_part_stls_verified' in purpose):
        part_stl_hashes = purpose.pop('_part_stl_sha256', None)
        part_stls_verified = purpose.pop('_part_stls_verified', None)
    elif os.path.lexists(str(base) + '.project.json'):
        try:
            hashes, stl_err = _verify_project_part_stls(base, None, built=step)
            part_stl_hashes, part_stls_verified = (hashes, True) if not stl_err else (None, False)
        except Exception as e:
            part_stl_hashes, part_stls_verified = None, False
            stl_err = f'{type(e).__name__}: {e}'[:240]
    if part_stls_verified is not None:
        checks['printable_part_meshes'] = part_stls_verified
    assembly_preview = {}
    if purpose and purpose.get('ready') and run.use_mesh is not None and all(v for v in checks.values() if v is not None):
        # Display-only STL. Publish the digest only after an exclusive write.
        # A design script cannot nominate a file as the inspected assembly.
        try:
            visual = run.use_mesh
            try:
                from assembly import from_inspection
                groups = from_inspection(run)
            except Exception:
                groups = None  # colour boundaries are optional
            if groups:
                visual = trimesh.util.concatenate([mesh for mesh, _ in groups])
            if 0 < len(visual.faces) <= 1_250_000 and np.isfinite(visual.vertices).all():
                blob = visual.export(file_type='stl')
                with Path(str(base) + '.use.stl').open('xb') as output:
                    output.write(blob)
                assembly_preview['use_stl_sha256'] = hashlib.sha256(blob).hexdigest()
                assembly_preview['use_subjects'] = run.use_subjects
                if groups and all(slot>0 for _,slot in groups):
                    assembly_preview['use_groups'] = [{'filament':slot, 'triangles':len(mesh.faces)} for mesh,slot in groups]
        except Exception as e:
            purpose['not_checked'].append(f'could not export the assembled preview: {type(e).__name__}')
    if 'use_stl_sha256' in assembly_preview and 'use_groups' not in assembly_preview:
        assembly_preview['use_colour_unavailable'] = 'Unknown or ambiguous material placement.'
    elif 'use_stl_sha256' not in assembly_preview and request.get('role') != 'check':
        assembly_preview['use_unavailable'] = ('No checked held body in this use pose.' if run.use_mesh is None else
                                                'Assembly is not ready or exceeds the preview budget.')
    renders = render(m, base.parent / (base.name + '.renders'))
    if purpose is not None and Path(str(base) + '.use.step').exists():
        try:
            renders['use'] = use_view(Path(str(base) + '.use.step'), base.parent / (base.name + '.renders'), purpose.get('user'), run)
        except Exception as e:
            purpose['not_checked'].append(f'the view of the design in use could not be drawn: {type(e).__name__}')
    showcase = None
    try:
        from studio import build_showcase
        manifest_path = str(base) + '.project.json'
        showcase = build_showcase(
            base,
            m,
            base.parent / (base.name + '.renders'),
            script_path=request.get('script'),
            purpose=purpose,
            project_manifest=manifest_path if os.path.lexists(manifest_path) else None,
        )
    except Exception:
        showcase = None
    try:
        from manufacturability import check_manufacturability
        mfg_material = purpose.get('material') if isinstance(purpose, dict) else None
        mfg = check_manufacturability(mm, m, material=mfg_material, assembly=assembly)
    except Exception as e:
        mfg = {'checked': False, 'complete': False, 'reason': f'{type(e).__name__}: {e}'[:200], 'regions': [], 'issues': [], 'seconds': 0.0}
    found = evidence(assembly, motions=bool(purpose and purpose.get('motions')), stiffness=bool(purpose and (purpose.get('structural') or {}).get('status') == 'ok'), manufacturability=mfg)
    if step is not None:
        if checks['stl_step_volume_agree'] and checks['stl_step_surfaces_agree']:
            found['checked'].append('STL and STEP volume and bidirectional surface samples in the exported frame')
        else:
            found['problems'].append('The STL and STEP could not be matched by volume and surface samples. Re-export both from the same solids and inspect the interfaces.')
        found['not_checked'].append('exact STL to STEP equivalence between samples. Up to 8192 vertices and 8192 triangle centres per side, with 0.15 and 0.30 mm tolerances, respectively.')
    if regions.get('mesh_regions_reason'):
        found['not_checked'].append('material regions and cavities: ' + regions['mesh_regions_reason'])
    if part_stls_verified is False:
        found['problems'].append('Printable part verification failed. ' + (stl_err or 'See the printable part meshes requirement.'))
    if 'no_surface_crossings' in checks:
        if crossings is None:
            found['problems'].append('The mesh crossing check exceeded its budget. Simplify the mesh before checking again.')
        elif crossings:
            found['problems'].append('Mesh triangles cross through one another. Repair the fold before checking again.')
        else:
            found['checked'].append('proper crossings through triangle interiors')
        found['not_checked'].append('coplanar folds, tangencies and other degenerate surface contacts')
    if checks.get('shell_nesting') is False:
        found['problems'].append('Could not establish separate material and cavity shells. Check for overlapping pieces, '
                                 'reversed surfaces or a mesh too complex to classify.')
    if purpose and purpose.get('declared') and purpose.get('requirements'):
        found['checked'].append('what PURPOSE says it is for, evaluated only to the extent shown in purpose.requirements. Review failed, unmodelled and unchecked items individually.')
    elif request.get('role') != 'check':
        found['not_checked'].append('in-use requirements: no evaluated PURPOSE. Geometry alone does not establish function.')
    if purpose is not None:
        found['not_checked'] += purpose['not_checked']
    material_volume = encloses and checks.get('shell_nesting', True) and checks.get('no_surface_crossings', True)
    return {'valid': all(v for v in checks.values() if v is not None), 'units': 'mm', 'bounds_mm': bounds,
            'size_mm': m.extents.tolist(), 'volume_mm3': float(m.volume) if material_volume else None,
            'step_volume_mm3': float(step.volume) if step is not None else None,
            'solid_count': len(step_solids) if step is not None else (regions['mesh_solids'] if regions['mesh_solids'] is not None else (touching or len(m.split(only_watertight=True)))),
            'mesh_components': regions['mesh_components'],
            'mesh_solids': regions['mesh_solids'],
            'internal_cavities': regions['internal_cavities'],
            **({'mesh_regions_reason': regions['mesh_regions_reason']} if regions.get('mesh_regions_reason') else {}), 'checks': checks,
            **found, **step_details, **assembly_preview, 'manufacturability': mfg, 'renders': renders,
            **({'showcase': showcase} if showcase is not None else {}),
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
SUPPORT_WINDOW_MM = 0.5  # candidate underlying material, independent of requested part separation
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
    label_problems = []
    if children and all(labelled(c) for c in children):
        labels = [c.label.strip() for c in children]
        if not all(labels) or len(set(labels)) != len(labels):
            label_problems.append('Give each declared body a distinct non-blank label. Repeated labels make contact and clearance reports ambiguous.')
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
    # Heuristic margin for tessellation sag. A local radius of curvature can
    # exceed the part diagonal. Mesh screening is not an exact distance proof.
    sag = lambda i: (boxes[i].diagonal / 2) * SCREEN_ANGLE ** 2 / 8
    window = lambda i, j: max(clearance + 0.2, SUPPORT_WINDOW_MM) + sag(i) + sag(j)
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
                rows.append({'a': names[i], 'b': names[j], 'gap_mm': d, 'at': at, 'exact': exact})
                near_pairs.append((i, j, d))
            except Exception as e:   # one pair that cannot be measured does not cost the others
                errors.append(f'{names[i]} / {names[j]}: {type(e).__name__}: {e}'[:200])
                unmeasured.append((names[i], names[j], 'error'))
    # Never turn a mesh estimate into a confirmed contact or a pass. Even
    # a zero screen result may come from a failed tessellation, not a clash.
    fused = [r for r in rows if r['exact'] and r['gap_mm'] <= 1e-6]
    under = [r for r in rows if r['exact'] and 1e-6 < r['gap_mm'] < clearance - 1e-9]
    unsure = [r for r in rows if not r['exact']]
    closest = min(rows, key=lambda r: r['gap_mm']) if rows else None
    # Classify on the actual distance. Rounding to four decimal places
    # beforehand turned 0.29996 mm into a pass at a requested 0.3 mm.
    for row in rows:
        row['gap_mm'] = round(row['gap_mm'], 9)
    # Trace candidate support up from Z = 0. Processing in height order
    # makes the union independent of body order, including stacked parts.
    below = [{'solid': names[k], 'lowest_z_mm': round(boxes[k].min.Z, 3)} for k in range(len(solids)) if boxes[k].min.Z < -BED_TOLERANCE_MM]
    grounded = {k for k in range(len(solids)) if abs(boxes[k].min.Z) <= BED_TOLERANCE_MM}
    rests, support_unknown = {}, set()
    lower = [[] for _ in solids]
    for i, j, gap in near_pairs:
        for up, low in ((i, j), (j, i)):
            if boxes[low].min.Z < boxes[up].min.Z - 1e-6 or (low in grounded and up not in grounded):
                lower[up].append((low, gap))
    for up in sorted(range(len(solids)), key=lambda k: boxes[k].min.Z):
        box = boxes[up]
        z = box.min.Z
        if z <= BED_TOLERANCE_MM: continue
        # Clip all the sections to one window, in the same XY frame.
        def band(mesh, z0, z1):
            if mesh is None or mesh.status() != mf.Error.NoError:
                raise ValueError("open tessellation")
            window = mf.Manifold.cube((box.size.X + 2, box.size.Y + 2, z1 - z0)).translate((box.min.X - 1, box.min.Y - 1, z0))
            return (mesh ^ window).project()
        footprint, covered, candidates = None, None, []
        for low, gap in lower[up]:
            if low not in grounded: continue
            try:
                if footprint is None: footprint = band(meshes[up], z, z + .2)
                if footprint.area() <= 0: raise ValueError("empty footprint")
                below_band = band(meshes[low], z - SUPPORT_WINDOW_MM, z + BED_TOLERANCE_MM)
                overlap = footprint ^ below_band
                area = overlap.area()
                if area > 1e-3:
                    covered = overlap if covered is None else covered + overlap
                    candidates.append((area, low, gap))
            except Exception as e:
                support_unknown.add(up)
                errors.append(f'support of {names[up]} on {names[low]}: {type(e).__name__}: {e}'[:200])
        if candidates:
            grounded.add(up)
            candidates.sort(key=lambda item: (-item[0], names[item[1]]))
            rests[up] = (candidates, min(1., covered.area()/footprint.area()))
    above = []
    for k in range(len(solids)):
        z = boxes[k].min.Z
        if z <= BED_TOLERANCE_MM: continue
        row = {'solid': names[k], 'starts_mm_above_bed': round(z, 3), 'at': r3(((boxes[k].min.X + boxes[k].max.X) / 2, (boxes[k].min.Y + boxes[k].max.Y) / 2, z))}
        row['bounds_xy_mm'] = [boxes[k].min.X, boxes[k].min.Y, boxes[k].max.X, boxes[k].max.Y]
        if k in rests:
            candidates, fraction = rests[k]
            _, low, gap = candidates[0]
            row.update(rests_on=names[low], projection_fraction=fraction, support_verified=False,
                       support_candidates=[names[i] for _, i, _ in candidates],
                       support_search_mm=SUPPORT_WINDOW_MM, minimum_pair_gap_mm=round(gap, 9))
            # The closest point can be on the side. It does not then measure the vertical gap.
            if abs(z - boxes[low].max.Z - gap) < 1e-6:
                row['gap_below_mm'] = round(gap, 9)
        if k in support_unknown: row['support_not_measured'] = True
        above.append(row)
    floating = [r for r in above if 'rests_on' not in r]
    severed = [d for d in declared if d['solids'] != 1]
    def capped(items, say, kind):
        out = [say(x) for x in items[:8]]
        if len(items) > 8: out.append(f'... and {len(items) - 8} more {kind} (see bodies)')
        return out
    contact = 'may print as one piece' if in_place else 'check that contact is intentional in the assembled pose'
    problems = label_problems + (capped(fused, lambda r: f'{r["a"]} and {r["b"]} touch or overlap at {r["at"]}: {contact}', 'touching or overlapping pairs') +
                (capped(under, lambda r: f'{r["a"]} and {r["b"]} are {r["gap_mm"]} mm apart at {r["at"]}, under the {clearance} mm print-in-place clearance. Check the intended separation and actual toolpaths.', 'pairs under the clearance') if in_place else []) +
                capped(unsure, lambda r: f'{r["a"]} and {r["b"]} were only screened ({r["gap_mm"]} mm estimate) and not measured exactly (exact cap or time budget). Contact and separation remain unresolved', 'unconfirmed pairs') +
                [f'body "{d["body"]}" is {d["solids"]} separate solids: something cuts it apart' if d['solids'] > 1 else f'body "{d["body"]}" has no solid' for d in severed] +
                capped(below, lambda r: f'{r["solid"]} reaches {r["lowest_z_mm"]} mm, below the print plate (Z = 0): the plate cuts it off', 'solids below the plate') +
                capped(floating, lambda r: f'{r["solid"]} starts {r["starts_mm_above_bed"]} mm above the print plate (Z = 0) and whether a solid under it reaches the plate could not be measured (a tessellation that does not close)' if r.get('support_not_measured') else f'{r["solid"]} starts {r["starts_mm_above_bed"]} mm above the print plate (Z = 0) with no nearby underlying solid traced to the plate. Check whether its first layer would be printed on air', 'floating solids'))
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
    checked = ['mesh closure, winding, signed volume and manifold status. For solids, STEP validity and agreement of overall bounds (see checks)',
               'bounds, size, volumes and solid count of the exported files']
    mfg_issues = list(manufacturability.get('issues') or []) if isinstance(manufacturability, dict) else []
    mfg_checked = isinstance(manufacturability, dict) and manufacturability.get('checked') is True
    mfg_complete = mfg_checked and manufacturability.get('complete', True) is True
    not_checked = ['fit to the real object or a mating part (use cad_check_fit per state)',
                   'strength, fatigue and dynamic behaviour' if stiffness else 'strength, stiffness or how it holds under load',
                   'motion between sampled poses, snap and flex behaviour' if motions else 'motion, articulated poses and snap or flex behaviour',
                   'printing: inspect the actual toolpaths and supports after slicing. Bed adhesion is unverified (horizontal unsupported roofs and open-mouth bridges were screened geometrically in manufacturability)' if mfg_checked else 'printing: inspect the slice for supports and bridges. Bed adhesion is unverified']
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
    checked.append('position of each solid relative to the print plate (Z = 0 of the exported frame) and nearby projected material below its first 0.2 mm (bodies)')
    if any('rests_on' in row for row in assembly.get('above_bed', [])):
        not_checked.append(f'actual first-layer support for elevated bodies. rests_on means material projects beneath some of the footprint within {SUPPORT_WINDOW_MM:g} mm. Inspect the slice for gaps, overhang and bridging.')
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
    # Keep the transformed coordinates at double precision. Recasting to
    # STL float32 here can turn a real interference into coincident faces.
    # Recenter both together to preserve the relative placement.
    origin = a.bounds.mean(axis=0)
    for item in (a, b):
        item.apply_translation(-origin)

    def fit_solid(item):
        result = mf.Manifold(mf.Mesh64(np.asarray(item.vertices, dtype=np.float64), np.asarray(item.faces, dtype=np.uint64)))
        if not solid(item) or result.status() != mf.Error.NoError or result.is_empty():
            raise ValueError('Fit checks require positively wound watertight manifold STL meshes; repair open scans explicitly before checking.')
        regions = mesh_regions(item, watertight=True, consistent=True)
        if regions['invalid_shells'] != 0:
            raise ValueError('Cannot establish solid and cavity shell nesting for fit: ' + str(regions['mesh_regions_reason']))
        crossings = surface_crossings(item)
        if crossings is None:
            raise ValueError('Fit surface crossing check exceeds its pair budget. Simplify the mesh before checking.')
        if crossings:
            raise ValueError('Fit requires non-crossing surfaces. Repair folds before checking.')
        return result

    ma, mb = fit_solid(a), fit_solid(b)
    overlap = ma ^ mb
    if overlap.status() != mf.Error.NoError: raise ValueError('Mesh interference Boolean failed.')
    volume = float(overlap.volume())
    if not math.isfinite(volume) or volume < 0:
        raise ValueError('Mesh intersection has no reliable finite volume.')
    gap = 0.0 if volume > 0 else minimum_gap(a, b)
    clearance = request.get('clearance_mm', 0)
    return {'units': 'mm', 'interference_volume_mm3': volume, 'minimum_gap_mm': gap,
            'clearance_mm': clearance, 'clear': volume == 0 and gap + 1e-10 >= clearance,
            'transform': {'translation_mm': translation.tolist(), 'rotation_deg': rotation.tolist()},
            'method': 'Manifold3D float64 interference and triangle surface distance (vertex/face and edge/edge). One rigid pose. No tolerance, deformation or insertion-path allowance.',
            'reference_rescaled': False}
