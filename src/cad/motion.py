"""Motions of a design as it is used: whether its bodies pass each other, stop where they should, stay engaged, and what
its compression springs do on the way.

The script only says what moves where, as literals in its PURPOSE: rigid groups of use()'s bodies (movers), a path of
waypoints in mm from the pose use() shows, and the bought spring's figures. Lengths come from the exported use() STEP
file. Spring forces assume the declared linear rate up to, but excluding, coil bind. compile_motions() reads the
declaration without touching geometry. check_motions() returns rows in the form of purpose.evaluate()'s, one record
of measurements per motion, and what was not checked.

How far a gap can be trusted. A gap changes by no more than the bodies move against each other, so two poses d apart with
gaps a and b leave at least (a + b - d) / 2 between them. Poses are halved until that proves the clearance asked for, or
they are STEP_MM apart: then what could be missed is at most half that deep, and the record says so. Gaps are searched
on meshes, whose distance from the real surfaces is measured, not taken from the mesher, and counted against them. The
least gap is then read from the solids themselves, as far as the mesh bears it out: between two cones the CAD kernel can
miss the nearest points and give too large a distance. Work is bounded, and running out of it never passes.
"""
import heapq
import math
import time

import numpy as np

MESH_MM = 0.012         # how closely a body's mesh should follow its surface
MESHES = ((0.01, 0.5), (0.0125, 0.5), (0.008, 0.4), (0.02, 0.5), (0.01, 0.05))     # chord and angle asked for, in turn, until one does: the kernel meshes some spheres far coarser than asked
FAIR_MM = 0.025         # the last and finest is for a body the others do not follow this closely
ROUGH_MM = 0.1          # and one that none follows this closely is not measured (some lofts are meshed 0.07 mm off, however fine a mesh is asked for)
STEP_MM = 0.2           # poses end this far apart where bodies run close: a contact missed between two is at most half of it deep
FIRST_MM = 8 * STEP_MM  # and start this far apart, halved three times to get there
COARSE_MM = 1.0         # a pair left with poses further apart than this, where it runs close, has not been checked
POSES = 400             # poses measured for one pair of bodies in one motion
SECONDS = 40.0          # for all motions of a run together, inside cad_run's deadline of 120 s
EXACT_SECONDS = 8.0     # of them for one motion's gaps on the exact solids, which take seconds each on some faces; the rest stay as the meshes gave them
SPECK_MM3 = 0.001       # shared volume below this is rounding where faces meet
FACE_MM2 = 1.0          # a stop blocks at least this much area, seen along the motion
SOFT_MM = 0.01          # the push past a contact that tells a stop from a sliding fit
WALL_MM = 0.5           # a bore's wall within this of a pin holds it
SEAT_MM = 0.2           # a spring's end lies this close to its seat
SPARE_MM = 0.3          # a spring keeps this far from solid unless the designer gives margin_mm
CLEAR_MM = 0.2          # the clearance of a motion that gives none
RAYS = 24               # directions looked in round a pin or a spring
MOTIONS, MOVERS, WAYPOINTS, BODIES, TRIANGLES, SHOWN = 8, 8, 32, 100, 1_000_000, 8
REFERENCE = 'screen:'   # a zone drawn to say where something is, not a body anything can run into
ROLES = ('held', 'hardware', 'world')


# --- the declaration

def compile_motions(value):
    """PURPOSE["motions"] as (motions, problems): the motions that can be checked, and for the others what to correct,
    each problem as (requirement, sentence)."""
    if value is None:
        return [], []
    value = value if isinstance(value, list) else [value]
    motions, problems, names = [], [], set()
    if len(value) > MOTIONS:
        problems.append(('motions', f'List at most {MOTIONS} motions in PURPOSE["motions"]: {len(value)} are given and the rest are not checked'))
    for k, m in enumerate(value[:MOTIONS], 1):
        name = str(m['name'])[:60] if isinstance(m, dict) and isinstance(m.get('name'), str) and m['name'].strip() else f'{k}'
        try:
            if name in names:
                raise ValueError('another motion has the same name: give each its own')
            motions.append({'name': name, **_compile(m)})
            names.add(name)
        except ValueError as e:
            problems.append((f'motion {name}', f'Correct motion {name} in PURPOSE["motions"]: {e}'))
    return motions, problems


def _entry(e, where, needs, may=()):
    """A dictionary with exactly the keys it needs and may have: a misspelt one must not be passed over."""
    if not isinstance(e, dict):
        raise ValueError(f'{where} is a dictionary with ' + ', '.join(needs))
    for key in needs:
        if key not in e:
            raise ValueError(f'{where} needs "{key}"')
    odd = [str(key) for key in e if key not in needs and key not in may]
    if odd:
        raise ValueError(f'{where} has no "{odd[0]}": it takes ' + ', '.join([*needs, *may]))
    return e


def _number(v, where, low=-2000.0, high=2000.0):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not low <= v <= high:
        raise ValueError(f'{where} is a number from {low:g} to {high:g}')
    return float(v)


def _numbers(v, count, where):
    if not isinstance(v, (list, tuple)) or len(v) != count:
        raise ValueError(f'{where} is a list of {count} numbers')
    return [_number(x, where) for x in v]


def _list(v, where):
    v = [] if v is None else v
    if not isinstance(v, list) or len(v) > 32:
        raise ValueError(f'{where} is a list of at most 32 entries')
    return v


def _label(v, where):
    if not isinstance(v, str) or not v.strip():
        raise ValueError(f'{where} is the label of a body in use()')
    return v.strip()


def _two(v, where):
    if not isinstance(v, (list, tuple)) or len(v) != 2 or v[0] == v[1]:
        raise ValueError(f'{where} is a list of two different body labels')
    return [_label(x, where) for x in v]


def _compile(m):
    _entry(m, 'a motion', ('name', 'movers', 'path'), ('frame', 'clear_mm', 'pairs', 'engagement', 'springs'))
    frame = []
    for turn in _list(m.get('frame'), '"frame"'):
        if not isinstance(turn, (list, tuple)) or len(turn) != 2 or turn[0] not in ('x', 'y', 'z'):
            raise ValueError('"frame" is a list of turns like ["z", -28], in the order of Rot(0, 0, -28) * Rot(-11, 0, 0)')
        frame.append([turn[0], _number(turn[1], 'a turn of "frame"', -360, 360)])
    if not isinstance(m['movers'], dict) or not 1 <= len(m['movers']) <= MOVERS:
        raise ValueError(f'"movers" is a dictionary of 1 to {MOVERS} named groups of bodies that move as one')
    movers = {}
    for name, g in m['movers'].items():
        where = f'mover {name}'
        g = _entry(g if isinstance(g, dict) else {'bodies': g}, where, ('bodies',), ('axes', 'about'))
        if not isinstance(name, str) or not isinstance(g['bodies'], list) or not g['bodies']:
            raise ValueError(f'{where} is a list of the bodies in use() that move with it')
        axes = [_numbers(a, 3, f'an axis of {where}') for a in _list(g.get('axes'), f'"axes" of {where}')]
        if len(axes) > 3 or any(math.hypot(*a) < 1e-6 for a in axes):
            raise ValueError(f'"axes" of {where} holds one to three directions like [0, 0, 1]')
        if bool(axes) != ('about' in g):
            raise ValueError(f'{where} turns only with both "axes" and "about", a point [x, y, z] on them in use()')
        movers[name] = {'bodies': [_label(b, where) for b in g['bodies']], 'axes': axes, 'about': _numbers(g['about'], 3, f'"about" of {where}') if axes else [0.0, 0.0, 0.0]}
    path = m['path']
    if not isinstance(path, list) or not 2 <= len(path) <= WAYPOINTS:
        raise ValueError(f'"path" is a list of 2 to {WAYPOINTS} waypoints')
    points = []
    for k, p in enumerate(path, 1):
        _entry(p, f'waypoint {k}', tuple(movers))       # a mover left out could mean two things
        points.append({n: _numbers(p[n], 3 + len(g['axes']), f'{n} at waypoint {k} (dx, dy, dz in mm' + (', then degrees about each axis)' if g['axes'] else ')')) for n, g in movers.items()})
    if all(p == points[0] for p in points):
        raise ValueError('nothing moves along its "path"')
    clear = _number(m.get('clear_mm', CLEAR_MM), '"clear_mm"', 0, 100)
    pairs = []
    for e in _list(m.get('pairs'), '"pairs"'):
        _entry(e, 'an entry of "pairs"', ('between',), ('clear_mm', 'stop', 'within_mm'))
        stop = e.get('stop')
        if stop not in (None, 'start', 'end') or ('within_mm' in e and stop is None):
            raise ValueError('"stop" of a pair is "start" or "end", the end of the path it stops, and "within_mm" goes with it')
        pairs.append({'between': _two(e['between'], '"between"'), 'clear_mm': _number(e.get('clear_mm', 0 if stop else clear), '"clear_mm" of a pair', -5, 100),
                      'stop': stop, 'within_mm': _number(e.get('within_mm', 0.2), '"within_mm"', 0.01, 5)})
    engagement = []
    for e in _list(m.get('engagement'), '"engagement"'):
        _entry(e, 'an entry of "engagement"', ('pin', 'in', 'least_mm'))
        pin, bore = _two([e['pin'], e['in']], '"pin" and "in"')
        engagement.append({'pin': pin, 'in': bore, 'least_mm': _number(e['least_mm'], '"least_mm"', 0.1)})
    springs = []
    for e in _list(m.get('springs'), '"springs"'):
        _entry(e, 'an entry of "springs"', ('body', 'between', 'free_mm', 'rate_n_mm', 'solid_mm'), ('least_n', 'most_n', 'margin_mm'))
        s = {'body': _label(e['body'], '"body" of a spring'), 'between': _two(e['between'], '"between" of a spring'), 'free_mm': _number(e['free_mm'], '"free_mm"', 0.1),
             'rate_n_mm': _number(e['rate_n_mm'], '"rate_n_mm"', 1e-6, 1e5), 'solid_mm': _number(e['solid_mm'], '"solid_mm"', 0.01), 'margin_mm': _number(e.get('margin_mm', SPARE_MM), '"margin_mm"', 0),
             **{key: _number(e[key], f'"{key}"', 0, 1e6) for key in ('least_n', 'most_n') if key in e}}
        if s['solid_mm'] >= s['free_mm']:
            raise ValueError('a spring\'s "solid_mm" is less than its "free_mm"')
        if s.get('least_n', 0) > s.get('most_n', math.inf):
            raise ValueError('a spring needs "least_n" no greater than "most_n"')
        springs.append(s)
    return {'frame': frame, 'movers': movers, 'path': points, 'clear_mm': clear, 'pairs': pairs, 'engagement': engagement, 'springs': springs}


# --- the bodies

class NotMeasured(Exception):
    """Why something could not be measured, as an instruction."""


def _tick(deadline):
    if time.monotonic() > deadline:
        raise NotMeasured('Shorten or simplify the motions, or the bodies in use(): they were not all measured in the time there is')


class _Body:
    """One body of use() with a closed mesh of it, off its surface by err at most. A mesh that does not close reads as far
    from everything, so it is refused."""
    def __init__(self, name, shape, deadline):
        self.name, self.shape, self.deadline, self._solid, self.err = name, shape, deadline, None, 0.0

    @property
    def solid(self):
        if self._solid is None:
            import manifold3d as mf
            import trimesh
            made = []
            for s in self.shape.solids():
                best = None
                for chord, angle in MESHES:
                    _tick(self.deadline)
                    skin = _skin(s, chord, angle)
                    best = skin if best is None or skin[2] < best[2] else best
                    if best[2] <= (FAIR_MM if chord == MESHES[-2][0] else MESH_MM):
                        break
                v, f, off = best
                if off > ROUGH_MM:
                    raise NotMeasured(f'Simplify the curved faces of {self.name} in use(): no mesh follows them within {ROUGH_MM:g} mm')
                t = trimesh.Trimesh(v, f, process=False)
                t.merge_vertices()
                m = mf.Manifold(mf.Mesh64(np.asarray(t.vertices, np.float64), np.asarray(t.faces, np.uint64)))
                if m.status() != mf.Error.NoError or m.is_empty() or abs(m.volume() - float(s.volume)) > off * float(s.area) + SPECK_MM3:
                    raise NotMeasured(f'Make {self.name} in use() one closed solid: its surface does not close into a mesh that can be measured')
                self.err = max(self.err, off)
                made.append(m)
            self._solid = made[0] if len(made) == 1 else mf.Manifold.batch_boolean(made, mf.OpType.Add)
        return self._solid


def _off(face, real, pts, uv, floor):
    """The most any of some points is from a face, or a little more. Each is measured to the point there with its
    parameters; where that is more than a mesh may stray, to a nearer one, since on a loft or a blend the two can lie far
    apart; and the few still left, furthest first, by the kernel."""
    from build123d import Vertex
    from OCP.gp import gp_Pnt, gp_Vec
    three = lambda q: (q.X(), q.Y(), q.Z())
    gap = np.linalg.norm(np.array([three(real.Value(*p)) for p in uv.tolist()]) - pts, axis=1)
    limit = max(floor, MESH_MM / 1.2)
    p, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    for k in np.flatnonzero(gap > limit):
        u_cur, v_cur = float(uv[k, 0]), float(uv[k, 1])
        px, py, pz = float(pts[k, 0]), float(pts[k, 1]), float(pts[k, 2])
        gk = float(gap[k])
        for _ in range(4):
            real.D1(u_cur, v_cur, p, du, dv)
            mx, my, mz = px - p.X(), py - p.Y(), pz - p.Z()
            d = math.sqrt(mx * mx + my * my + mz * mz)
            if d < gk:
                gk = d
                if gk <= limit:
                    break
            ux, uy, uz = du.X(), du.Y(), du.Z()
            vx, vy, vz = dv.X(), dv.Y(), dv.Z()
            g00 = ux * ux + uy * uy + uz * uz
            g01 = ux * vx + uy * vy + uz * vz
            g11 = vx * vx + vy * vy + vz * vz
            b0 = ux * mx + uy * my + uz * mz
            b1 = vx * mx + vy * my + vz * mz
            det = g00 * g11 - g01 * g01
            if det > 1e-10 * (g00 + g11) ** 2:
                inv = 1.0 / det
                u_cur += (g11 * b0 - g01 * b1) * inv
                v_cur += (g00 * b1 - g01 * b0) * inv
            else:
                step = np.linalg.lstsq(np.array([[ux, vx], [uy, vy], [uz, vz]]), np.array([mx, my, mz]), rcond=None)[0]
                u_cur += float(step[0])
                v_cur += float(step[1])
        gap[k] = gk
    for _ in range(100):
        k = int(np.argmax(gap))
        if gap[k] <= limit:
            break
        near = float(face.distance_to(Vertex(*pts[k])))
        if near >= gap[k] - 1e-6:
            break
        limit, gap[k] = max(limit, near), near
    return float(gap.max())


def _skin(solid, chord, angle):
    """A mesh of a solid, and how far it strays from the solid's surface: the most found at the middle and the sides of the
    largest triangles of each curved face, a tenth added. Made on a copy, so that no other check gets this mesh for its own."""
    from build123d import GeomType, Solid
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.TopAbs import TopAbs_Orientation
    from OCP.TopLoc import TopLoc_Location
    copy = Solid(BRepBuilderAPI_Copy(solid.wrapped, True, False).Shape())
    BRepMesh_IncrementalMesh(copy.wrapped, chord, False, angle, True)
    verts, faces, count, off = [], [], 0, 0.0
    for face in copy.faces():
        loc = TopLoc_Location()
        mesh = BRep_Tool.Triangulation_s(face.wrapped, loc)
        if mesh is None:
            return np.zeros((0, 3)), np.zeros((0, 3), np.int64), math.inf
        move = loc.Transformation()
        xyz = np.array([(q.X(), q.Y(), q.Z()) for q in (mesh.Node(k).Transformed(move) for k in range(1, mesh.NbNodes() + 1))])
        tri = np.array([mesh.Triangle(k).Get() for k in range(1, mesh.NbTriangles() + 1)], np.int64) - 1
        verts.append(xyz)
        faces.append((tri[:, ::-1] if face.wrapped.Orientation() == TopAbs_Orientation.TopAbs_REVERSED else tri) + count)
        count += len(xyz)
        if face.geom_type == GeomType.PLANE:
            continue
        uv = np.array([(q.X(), q.Y()) for q in (mesh.UVNode(k) for k in range(1, mesh.NbNodes() + 1))])
        long = np.linalg.norm(xyz[tri] - xyz[np.roll(tri, 1, axis=1)], axis=2).max(axis=1)
        tri, real = tri[np.argsort(-long)[:300]], BRepAdaptor_Surface(face.wrapped)
        # Adjacent triangles share edge nodes. Deduplicate by node, not position:
        # different UVs at a seam must still be checked separately.
        edges = np.sort(tri[:, [[0, 1], [1, 2], [0, 2]]].transpose(1, 0, 2).reshape(-1, 2), axis=1)
        _, first = np.unique(edges[:, 0] * len(xyz) + edges[:, 1], return_index=True)
        edges = edges[np.sort(first)]
        def samples(values):
            centres = np.einsum('k,nkj->nj', [1 / 3] * 3, values[tri])
            return np.concatenate([centres, values[edges].mean(axis=1)])
        off = max(off, _off(face, real, samples(xyz), samples(uv), off))
    return np.concatenate(verts), np.concatenate(faces), 1.1 * off + 1e-4


def _bodies(shape, deadline):
    """use()'s bodies by label, the labels more than one of them has, and those that hold no solid."""
    kids = list(getattr(shape, 'children', None) or []) or [shape]
    bodies, shared, hollow = {}, set(), []
    for k, c in enumerate(kids, 1):
        label = c.label if c.label and c.label not in ('COMPOUND', 'SOLID') else f'part body {k}'
        if label.startswith(REFERENCE):
            continue
        if not c.solids():
            hollow.append(label)
            continue
        name, again = label, 2
        while name in bodies:
            shared.add(label)
            name, again = f'{label} ({again})', again + 1
        bodies[name] = _Body(name, c, deadline)
    return bodies, shared, hollow


def _find(bodies, shared, name):
    """A body by its label, or by the label without its role where only one body has it."""
    plain = name.replace(' ', '_')          # STEP writes a space so
    found = next((n for n in (name, plain) if n in bodies), None)
    if found is None:
        some = [n for n in bodies if n.split(':', 1)[0] in ROLES and n.split(':', 1)[-1] in (name, plain)]
        found = some[0] if len(some) == 1 else None
    if name.startswith(REFERENCE):
        raise NotMeasured(f'Name a real body instead of {name}: a {REFERENCE} zone is drawn for reference and takes no part in motions')
    if found is None:
        raise NotMeasured(f'Show {name} in use(), or name it as it is labelled there: use() has ' + (', '.join(list(bodies)[:20]) or 'no bodies'))
    if found in shared:
        raise NotMeasured(f'Give each body in use() its own label: more than one is labelled {found}')
    return found


# --- the motion

def _about(axis, deg):
    x, y, z = np.asarray(axis, float) / np.linalg.norm(axis)
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    k = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
    return c * np.eye(3) + s * k + (1 - c) * np.outer([x, y, z], [x, y, z])


def _affine(linear, shift=(0, 0, 0)):
    m = np.eye(4)
    m[:3, :3], m[:3, 3] = linear, shift
    return m


class _Mover:
    """Where a rigid group is at t along part i of the path (t below 0 or above 1 goes on past it, straight)."""
    rigid = True

    def __init__(self, points, axes=(), about=(0, 0, 0)):
        self.points, self.axes, self.about = np.array(points, float), [np.asarray(a, float) for a in axes], np.asarray(about, float)

    def offsets(self, i, t):
        return self.points[i] + (self.points[i + 1] - self.points[i]) * t

    def matrix(self, i, t):
        v, turn = self.offsets(i, t), np.eye(3)
        for axis, deg in zip(self.axes, v[3:]):
            turn = turn @ _about(axis, deg)
        return _affine(turn, v[:3] + self.about - turn @ self.about)

    def turns(self):
        return bool(np.abs(self.points[:, 3:]).any())

    def reach(self, verts):
        """How far the body reaches from what it turns about."""
        q = verts - self.about
        if len(self.axes) == 1:
            u = self.axes[0] / np.linalg.norm(self.axes[0])
            q = q - np.outer(q @ u, u)
        return float(np.linalg.norm(q, axis=1).max()) if self.axes else 0.0

    def moves(self, i, reach):
        """Its shifts along part i, one of which each point of the body follows or lies between, and what turning adds."""
        d = self.points[i + 1] - self.points[i]
        return [d[:3]], float(np.radians(np.abs(d[3:])).sum()) * reach


class _Coil:
    """A compression spring, stretched along its axis between two seats that slide apart and together."""
    rigid = False

    def __init__(self, seats, axis, low, length):
        self.seats, self.axis, self.low, self.length = seats, axis, low, length

    def at(self, i, t):
        a, b = (s.offsets(i, t)[:3] for s in self.seats)
        return a, b, self.length + float((b - a) @ self.axis)

    def matrix(self, i, t):
        a, _, length = self.at(i, t)
        more = (length / self.length - 1) * self.axis
        return _affine(np.eye(3) + np.outer(more, self.axis), a - more * self.low)

    def reach(self, verts):
        return 0.0

    def moves(self, i, reach):
        return [(s.points[i + 1] - s.points[i])[:3] for s in self.seats], 0.0


class _Part:
    """A body in one motion, in the motion's own axes."""
    def __init__(self, body, group, move, frame):
        self.name, self.shape, self.group, self.move = body.name, body.shape, group, move
        self.solid, self.err = body.solid.transform(_affine(frame.T)[:3]), body.err
        self.verts = np.asarray(self.solid.to_mesh64().vert_properties, float)[:, :3]
        self.arm = move.reach(self.verts)
        lo, hi = np.asarray(self.solid.bounding_box()).reshape(2, 3)
        self.centre, self.radius = (lo + hi) / 2, (hi - lo) / 2
        self._mesh = self._near = None

    @property
    def mesh(self):
        if self._mesh is None:
            import trimesh
            m = self.solid.to_mesh64()
            self._mesh = trimesh.Trimesh(np.asarray(m.vert_properties, float)[:, :3], np.asarray(m.tri_verts, np.int64), process=False)
        return self._mesh

    def within(self, pts, floor):
        """The exact sampled depth, even below the mesh error used for the pass/fail decision."""
        from geometry import _Proximity, fast_max_distance
        if self._near is None:
            self._near = _Proximity(self.mesh)
        return fast_max_distance(self._near, pts, floor)


class _Pair:
    """Two bodies that move against each other. When b is rigid, a is placed as seen from b; when both deform (two
    springs), both are placed in the motion frame so neither body's stretch distorts distances."""
    def __init__(self, a, b, run):
        self.a, self.b, self.run = (a, b, run) if b.move.rigid else (b, a, run)
        self.names, self.err = [self.a.name, self.b.name], a.err + b.err
        self.count = 0

    def lay(self, i, t):
        return np.linalg.inv(self.b.move.matrix(i, t)) @ self.a.move.matrix(i, t)

    def _placed(self, i, t, search=None):
        if self.b.move.rigid:
            lay = self.lay(i, t)
            if abs(float(np.linalg.det(lay[:3, :3]))) < 1e-6:
                raise NotMeasured(f'Body {self.a.name} collapses to zero length along the path')
            if search is not None:
                # Each row's absolute coefficients give the half-width of the
                # transformed box on that axis, including a stretched spring.
                # Pad outwards for roundoff even when large translations cancel.
                linear, offset = lay[:3, :3], lay[:3, 3]
                delta = linear @ self.a.centre + offset - self.b.centre
                radius = np.abs(linear) @ self.a.radius + self.b.radius
                scale = np.abs(linear) @ np.abs(self.a.centre) + np.abs(offset) + np.abs(self.b.centre) + radius
                if np.any(np.abs(delta) > radius + search + 1e-12 * (1 + scale)):
                    return None
            return self.a.solid.transform(lay[:3]), self.b.solid, lay, None
        ma, mb = self.a.move.matrix(i, t), self.b.move.matrix(i, t)
        if abs(float(np.linalg.det(ma[:3, :3]))) < 1e-6 or abs(float(np.linalg.det(mb[:3, :3]))) < 1e-6:
            raise NotMeasured(f'A spring collapses to zero length along the path ({self.a.name} / {self.b.name})')
        return self.a.solid.transform(ma[:3]), self.b.solid.transform(mb[:3]), ma, mb

    def travel(self, i):
        """The most any point of one body moves against the other along part i of the path."""
        (p, turn), (q, turned) = self.a.move.moves(i, self.a.arm), self.b.move.moves(i, self.b.arm)
        return max(float(np.linalg.norm(x - y)) for x in p for y in q) + turn + turned

    def _same_rigid_move(self):
        """Exact algebraic equivalence of two rigid movers across every segment (no mod-360° sampling alias)."""
        ma, mb = self.a.move, self.b.move
        if ma is mb:
            return True
        if ma.points.shape[0] != mb.points.shape[0]:
            return False
        if not np.allclose(ma.points[:, :3], mb.points[:, :3], rtol=0.0, atol=1e-9):
            return False

        def active_rotations(m):
            active = []
            for k, axis in enumerate(m.axes):
                angles = np.asarray(m.points[:, 3 + k], float)
                if not np.any(np.abs(angles) > 1e-9):
                    continue
                norm = float(np.linalg.norm(axis))
                if norm <= 1e-12:
                    continue
                u = np.asarray(axis, float) / norm
                # Canonicalize unit axis sign so (-u, -angles) matches (+u, +angles) without mod-360 aliasing.
                for comp in u:
                    if abs(comp) > 1e-9:
                        if comp < 0:
                            u, angles = -u, -angles
                        break
                active.append((u, angles))
            return active

        ra, rb = active_rotations(ma), active_rotations(mb)
        if len(ra) != len(rb):
            return False
        if not ra:
            return True
        for (ua, aa), (ub, ab) in zip(ra, rb):
            if not (np.allclose(ua, ub, rtol=0.0, atol=1e-9) and np.allclose(aa, ab, rtol=0.0, atol=1e-9)):
                return False
        diff_about = ma.about - mb.about
        if len(ra) == 1:
            u = ra[0][0]
            perp = diff_about - float(diff_about @ u) * u
            return float(np.linalg.norm(perp)) < 1e-9
        return bool(np.allclose(diff_about, 0.0, rtol=0.0, atol=1e-9))

    def still(self):
        """Whether the two stay rigidly fixed to each other just as use() shows them throughout the path."""
        if self.a.move.rigid and self.b.move.rigid:
            return self._same_rigid_move()
        if not self.b.move.rigid:
            return (all(self.travel(i) < 1e-9 for i in range(self.run.parts))
                    and np.allclose(self.a.move.matrix(0, 0), np.eye(4), atol=1e-9)
                    and np.allclose(self.b.move.matrix(0, 0), np.eye(4), atol=1e-9))
        return all(self.travel(i) < 1e-9 for i in range(self.run.parts)) and np.allclose(self.lay(0, 0), np.eye(4), atol=1e-9)

    def shared(self, i, t):
        self.run.tick()
        a, b, _, _ = self._placed(i, t)
        return a ^ b

    def value(self, i, t, search, press):
        """The gap at a pose, no more than search; below 0, how deep one is in the other. Where the pair may press into
        each other the depth is the deepest point's, otherwise a rough one, enough to rank the poses."""
        self.run.tick()
        self.count += 1
        placed = self._placed(i, t, search)
        if placed is None:
            return search
        a, b, ma, mb = placed
        p, q = np.array(a.bounding_box()), np.array(b.bounding_box())
        apart = np.maximum(0, np.maximum(p[:3] - q[3:], q[:3] - p[3:]))
        distance = float(np.linalg.norm(apart))
        if distance >= search:
            return search
        # Disjoint boxes prove zero intersection volume, including for a completely
        # enclosed body (whose boxes necessarily overlap). Still measure the surface gap.
        if distance > 0:
            return min(a.min_gap(b, search), search)
        both = a ^ b
        volume = both.volume()
        if volume <= SPECK_MM3:
            return min(a.min_gap(b, search), search)
        return -(self.depth(both, ma, mb) if press else 2 * volume / both.surface_area())

    def depth(self, both, lay, mb=None):
        """How deep one body is in the other: the furthest that a corner of what they share, or the middle of one of its
        larger faces or their sides, lies from either surface, and no less than what they share is thick. A bar right
        through a block has all its corners on both surfaces."""
        m = both.to_mesh64()
        verts, faces = np.asarray(m.vert_properties, float)[:, :3], np.asarray(m.tri_verts, np.int64)
        tri = verts[faces]
        tri = tri[np.argsort(-np.linalg.norm(tri - np.roll(tri, 1, axis=1), axis=2).max(axis=1))[:500]]
        pts = np.concatenate([verts, tri.mean(axis=1), ((tri + np.roll(tri, 1, axis=1)) / 2).reshape(-1, 3)])
        back_a = np.linalg.inv(lay)
        stretch_a = max(1.0, float(np.linalg.norm(lay[:3, :3], 2)))       # a spring drawn longer than use() shows it
        if mb is None:
            depth_b = self.b.within(pts, self.err)
        else:
            back_b = np.linalg.inv(mb)
            stretch_b = max(1.0, float(np.linalg.norm(mb[:3, :3], 2)))
            depth_b = self.b.within(pts @ back_b[:3, :3].T + back_b[:3, 3], self.err) * stretch_b
        return max(2 * both.volume() / both.surface_area(), depth_b, self.a.within(pts @ back_a[:3, :3].T + back_a[:3, 3], self.err) * stretch_a)

    def exact(self, i, t, gap):
        """The gap between the solids themselves, given the one between their meshes. None for a stretched spring, which has
        none, when the time for it is up, and where it is larger than the meshes allow: the kernel's distance is one between
        two real points, not always the nearest."""
        if not (self.a.move.rigid and self.b.move.rigid) or self.run.exact_left <= 0:
            return None
        from build123d import Location
        from OCP.gp import gp_Trsf
        self.run.tick()
        started, frame = time.monotonic(), _affine(self.run.frame)
        lay, trsf = frame @ self.lay(i, t) @ frame.T, gp_Trsf()
        trsf.SetValues(*lay[:3].ravel().tolist())
        moved = self.a.shape.moved(Location(trsf))
        real = float(moved.distance_to(self.b.shape))
        if real <= 1e-6 and gap < 0:
            # distance_to returns 0 for both touching and overlapping BRep solids;
            # confirm the exact solids do not actually intersect before crediting 0.0.
            common = moved.intersect(self.b.shape)
            solids = list(common.solids()) if common is not None and hasattr(common, 'solids') else []
            if sum(abs(float(s.volume)) for s in solids) > SPECK_MM3:
                self.run.exact_left -= time.monotonic() - started
                return None
        self.run.exact_left -= time.monotonic() - started
        return real if real <= gap + self.err else None


class _Run:
    """One motion laid out on use()'s bodies."""
    def __init__(self, motion, bodies, shared, deadline):
        self.motion, self.deadline, self.exact_left = motion, deadline, EXACT_SECONDS
        self.frame = np.eye(3)
        for axis, deg in motion['frame']:
            self.frame = self.frame @ _about(np.eye(3)['xyz'.index(axis)], deg)
        self.parts = len(motion['path']) - 1
        self.find = lambda name: _find(bodies, shared, name)
        still = _Mover(np.zeros((self.parts + 1, 3)))
        self.movers = {n: _Mover([p[n] for p in motion['path']], g['axes'], np.array(g['about']) @ self.frame) for n, g in motion['movers'].items()}
        group = {}
        for n, g in motion['movers'].items():
            for label in g['bodies']:
                body = self.find(label)
                if group.get(body, n) != n:
                    raise NotMeasured(f'Put {body} in one mover: it is in {group[body]} and in {n}')
                group[body] = n
        self.body = {}
        coils = [self.find(s['body']) for s in motion['springs']]
        for name in coils:
            if name in group or coils.count(name) > 1:
                raise NotMeasured(f'List {name} once, in "springs" only: it goes with its two seats, not with a mover')
        for name, b in bodies.items():
            if name not in coils:
                self.body[name] = _Part(b, group.get(name), self.movers.get(group.get(name), still), self.frame)
        if sum(p.solid.num_tri() for p in self.body.values()) > TRIANGLES:
            raise NotMeasured('Simplify the bodies in use(): their surfaces are too detailed to check in motion')
        self.springs = [_Spring(s, bodies[name], self) for s, name in zip(motion['springs'], coils)]
        self.body.update((s.part.name, s.part) for s in self.springs)

    def tick(self):
        _tick(self.deadline)

    def pose(self, i, t):
        return {n: [round(float(v), 2) + 0.0 for v in m.offsets(i, t)] for n, m in self.movers.items()}

    def pair(self, a, b):
        return _Pair(self.body[a], self.body[b], self)


def _say(pose):
    return ', '.join(f'{n} at [{", ".join(f"{v:g}" for v in p)}]' for n, p in pose.items())


# --- clearances

def _sweep(pair, need):
    """The least gap of a pair along the path, where it is, and what is certain between the poses measured."""
    lengths = [pair.travel(i) for i in range(pair.run.parts)]
    first = max(FIRST_MM, sum(lengths) / (POSES / 2))
    search = max(need, 0.0) + pair.err + first
    measured, between, before = [], [], None

    def look(i, t):
        g = pair.value(i, t, search, need <= 0)
        measured.append((g, i, t))
        return g
    for i, length in enumerate(lengths):
        if length < 1e-9 and before is not None:
            continue                    # neither moves against the other here
        k = max(1, math.ceil(length / first))
        gaps = [look(i, 0.0) if before is None else before]
        for n in range(1, k + 1):
            gaps.append(look(i, n / k) if length >= 1e-9 else gaps[0])
            between.append((-length / k, i, (n - 1) / k, n / k, gaps[-2], gaps[-1]))
        before = gaps[-1]
    heapq.heapify(between)
    spacing, certain = 0.0, search
    while between:
        d, i, t, u, g, h = heapq.heappop(between)
        low = (g + h + d) / 2 - pair.err
        # Two separated poses can straddle a complete collision with a thin wall.
        # Keep halving a possible crossing even within the normal sampling step.
        # Persistent contacts (e.g. sliding bearings) remain explicitly sampled.
        crossing = need >= 0 and low < 0 and min(g, h) > pair.err + 1e-9
        step = 0.002 if crossing else STEP_MM
        if low >= need or -d <= step or len(measured) >= POSES or min(measured)[0] < need - pair.err:
            certain = min(certain, low)
            spacing = max(spacing, -d if low < need else 0.0)
            continue
        mid = look(i, (t + u) / 2)
        heapq.heappush(between, (d / 2, i, t, (t + u) / 2, g, mid))
        heapq.heappush(between, (d / 2, i, (t + u) / 2, u, mid, h))
    return measured, spacing, certain, search


def _clearance(pair, need):
    """One pair's record, its status, and what is wrong with it."""
    measured, spacing, certain, search = _sweep(pair, need)
    err = pair.err
    least, i, t = min(measured)
    out = {'between': pair.names, 'needed_mm': round(need, 3), 'poses': len(measured)}
    if least >= search:
        # Endpoint distances are clipped to search. Only the interval bound is
        # justified over the sweep. Round strictly down for a 'more than' claim.
        return {**out, 'status': 'pass', 'least_mm': None, 'more_than_mm': (math.ceil(certain * 1000) - 1) / 1000}, None
    fine, how = least, 'mesh'
    if least > 0 or abs(least - need) <= err:
        close = sorted(m for m in measured if abs(m[0] - need) <= err) if abs(least - need) <= err else []
        for g, j, u in dict.fromkeys([(least, i, t)] + close[::max(1, len(close) // 4)][:5]):       # the solids decide what the meshes leave open
            real = pair.exact(j, u, g)
            if real is not None and (how == 'mesh' or real < fine):
                fine, i, t, how = real, j, u, 'exact'
    # For mesh-only clearances (e.g. compression springs or exhausted exact cap),
    # subtract `err` conservatively for positive clearance requirements and never
    # allow an unverified mesh collision to pass at `need == 0`.
    if how == 'exact':
        ok = fine >= need - 0.001
    elif need > 0:
        ok = fine - err >= need - 1e-6
    elif need == 0:
        ok = fine >= -err and (least >= 0 or pair.shared(i, t).volume() <= SPECK_MM3)
    else:
        ok = fine >= need - err
    at = pair.run.pose(i, t)
    out.update(least_mm=round(max(fine, 0.0), 3), at=at, measured=how, accuracy_mm=round(err, 3))
    if least < 0:
        both = pair.shared(i, t)
        ma, mb = (pair.lay(i, t), None) if pair.b.move.rigid else (pair.a.move.matrix(i, t), pair.b.move.matrix(i, t))
        out.update(overlap_mm3=round(both.volume(), 3), deep_mm=round(pair.depth(both, ma, mb), 3))
    if ok and spacing > COARSE_MM:
        return {**out, 'status': 'not_modelled', 'spacing_mm': round(spacing, 2)}, \
            (f'{pair.names[0]} and {pair.names[1]} run close over so long a path that poses stayed {spacing:.1f} mm apart', 'Split it into shorter motions, or give the pair less to prove')
    if ok:
        return {**out, 'status': 'pass', 'spacing_mm': math.ceil(spacing * 1000 - 1e-9) / 1000,
                'certain_mm': math.floor(certain * 1000) / 1000, 'sampled_only': bool(certain < need or need < 0)}, None
    a, b = pair.names
    begins = min(((j, u) for g, j, u in measured if g < need - err), default=(i, t))
    out.update(status='fail', first_at=pair.run.pose(*begins))
    says = f'{a} runs into {b}, {out["deep_mm"]:.2f} mm deep, with {_say(at)}' if least < 0 else f'{a} comes within {max(fine, 0):.2f} mm of {b} ({need:g} mm needed) with {_say(at)}'
    if begins != (i, t):
        says += f'; it begins by {_say(out["first_at"])}'
    return out, (says, 'Move the path round it, open the way wider or reshape one of them' + (', or list the two in "pairs" with "clear_mm": 0 if they are meant to bear on each other there' if need > 0 else ''))


# --- stops

def _stop(pair, spec):
    """How far past an end of the path the pair blocks it: where pushing on makes the two share volume over a face. A
    pin sliding in its bore touches too, and blocks nothing."""
    end = spec['stop'] == 'end'
    i = pair.run.parts - 1 if end else 0
    length, within = pair.travel(i), spec['within_mm']
    out = {'between': pair.names, 'at': spec['stop'], 'within_mm': within}
    a, b = pair.names
    if length < 1e-9:
        return {**out, 'status': 'fail'}, (f'{a} and {b} do not move against each other at the {spec["stop"]} of the path', f'Make the {spec["stop"]} of the path run onto the stop')
    along = lambda e: 1 + e / length if end else -e / length
    volume = lambda e: pair.shared(i, along(e)).volume()
    # Bound the derivative probe and sweep step by the thinner body's true projected extent along the travel direction
    # (using actual mesh vertices, never world-aligned AABB diagonals) so rotated ultra-thin tabs never slip between samples.
    search_lo, search_hi, thin = 0.0, within, None
    if pair.a.move.rigid and pair.b.move.rigid and within > 0:
        lay0 = pair.lay(i, along(0.0))
        de_probe = min(within, 1.0)
        lay1 = pair.lay(i, along(de_probe))
        verts_a = pair.a.verts @ lay0[:3, :3].T + lay0[:3, 3]
        verts_b = pair.b.verts
        if np.allclose(lay0[:3, :3], lay1[:3, :3], atol=1e-6):
            vel = (lay1[:3, 3] - lay0[:3, 3]) / de_probe
            speed = float(np.linalg.norm(vel))
            if speed > 1e-9:
                u_dir = vel / speed
                proj_a, proj_b = verts_a @ u_dir, verts_b @ u_dir
                a_min, a_max = float(proj_a.min()), float(proj_a.max())
                b_min, b_max = float(proj_b.min()), float(proj_b.max())
                thin = min(a_max - a_min, b_max - b_min)
                lo_e = (b_min - a_max) / speed
                hi_e = (b_max - a_min) / speed
                e1 = np.cross(u_dir, np.eye(3)[int(np.argmin(np.abs(u_dir)))])
                e1 /= np.linalg.norm(e1)
                e2 = np.cross(u_dir, e1)
                possible = True
                for orth in (e1, e2):
                    pa_o, pb_o = verts_a @ orth, verts_b @ orth
                    if float(pa_o.max()) < float(pb_o.min()) - 1e-6 or float(pa_o.min()) > float(pb_o.max()) + 1e-6:
                        possible = False
                        break
                if possible and lo_e <= hi_e and hi_e >= 0.0 and lo_e <= within:
                    search_lo, search_hi = max(0.0, lo_e), min(within, hi_e)
                else:
                    search_lo, search_hi = within + 1.0, within  # disjoint projections throughout [0, within]
        else:
            def _min_thickness(v):
                if len(v) < 4:
                    return float((v.max(axis=0) - v.min(axis=0)).min())
                centered = v - v.mean(axis=0)
                _, _, vh = np.linalg.svd(centered, full_matrices=False)
                proj = centered @ vh.T
                return float((proj.max(axis=0) - proj.min(axis=0)).min())
            thin = min(_min_thickness(verts_a), _min_thickness(verts_b))
    delta = min(SOFT_MM, max(0.002, thin / 4)) if thin is not None and thin > 0 else SOFT_MM

    def _local_step(e, both):
        """Actual relative displacement (mm) of the intersection centroid over e -> e + delta."""
        if not (pair.a.move.rigid and pair.b.move.rigid):
            return delta
        bb = both.bounding_box()
        c = 0.5 * (np.array(bb[:3], float) + np.array(bb[3:], float))
        lay0 = pair.lay(i, along(e))
        lay1 = pair.lay(i, along(e + delta))
        p_a = np.linalg.inv(lay1)[:3, :3] @ (c - lay1[:3, 3])
        c0 = lay0[:3, :3] @ p_a + lay0[:3, 3]
        step = float(np.linalg.norm(c - c0))
        return step if step > 1e-9 else delta

    def area(e):
        v0 = volume(e)
        both1 = pair.shared(i, along(e + delta))
        v1 = both1.volume()
        dv = v1 - v0
        if dv <= 0.0:
            return 0.0
        return dv / _local_step(e, both1)
    low, high, hit_area = 0.0, None, 0.0
    a0 = area(0.0)
    if a0 >= FACE_MM2:
        high, hit_area = 0.0, a0
    elif search_lo <= search_hi and within > 0:
        span = search_hi - search_lo
        target_step = min(0.2, max(0.005, thin / 2)) if thin is not None and thin > 0 else min(0.2, max(SOFT_MM, within / 10))
        steps = max(1, min(200, math.ceil(span / target_step))) if span > 1e-9 else 1
        samples = [search_lo] if span <= 1e-9 else [search_lo + span * k / steps for k in range(steps + 1)]
        prev_e, prev_v = 0.0, volume(0.0)
        for e in samples:
            ak = area(e)
            if ak >= FACE_MM2:
                low, high, hit_area = prev_e, e, ak
                break
            vk = volume(e)
            if vk > prev_v + FACE_MM2 * delta:
                # Overlap grew inside (prev_e, e) then plateaued (a very thin stop): probe its sub-intervals.
                for sub in range(1, 9):
                    es = prev_e + (e - prev_e) * sub / 8
                    asub = area(es)
                    if asub >= FACE_MM2:
                        low, high, hit_area = prev_e + (e - prev_e) * (sub - 1) / 8, es, asub
                        break
                if high is not None:
                    break
            prev_e, prev_v = e, vk
    if high is None:
        gap = pair.value(i, along(0), within + 5, False)
        return {**out, 'status': 'fail', 'gap_mm': round(max(gap, 0.0), 2)}, \
            (f'nothing of {b} stops {a} within {within:g} mm past the {spec["stop"]} of the path' + (f': {gap:.2f} mm is still between them there' if 0 < gap < within + 5 else ''),
             f'End the path where {a} meets {b}, or give {b} a face across the motion')
    while high - low > delta / 2:
        mid = (low + high) / 2
        am = area(mid)
        if am >= FACE_MM2:
            high, hit_area = mid, am
        else:
            low = mid
    # Pinpoint exact contact onset inside [high, min(within, high + delta)] so past_mm is not pulled early by delta/2
    # and area_mm2 is measured wholly on the rising contact ramp rather than straddling the air gap.
    c_lo, c_hi = high, min(within, high + delta)
    if volume(c_lo) <= SPECK_MM3 and volume(c_hi) > SPECK_MM3:
        while c_hi - c_lo > min(0.002, delta / 8):
            mid = (c_lo + c_hi) / 2
            if volume(mid) > SPECK_MM3:
                c_hi = mid
            else:
                c_lo = mid
        contact = c_hi
    else:
        contact = high
    contact_area = max(hit_area, area(contact))
    pair.stopped = (i, along(contact))
    return {**out, 'status': 'pass', 'past_mm': round(contact, 2), 'area_mm2': round(contact_area, 1), 'pose': pair.run.pose(i, along(contact))}, None


# --- pins and springs

def _cylinder_intervals(part, frame):
    """The body's largest outer cylinder in the motion's axes: (point, unit axis, radius, merged axial intervals).
    Keeping per-face axial intervals prevents disconnected collars from spanning across a narrower neck."""
    from build123d import GeomType
    faces = [f for f in part.shape.faces() if f.geom_type == GeomType.CYLINDER]
    if not faces:
        return None
    main = max(faces, key=lambda f: (round(float(f.area), 6), float(f.radius)))
    line, r = main.axis_of_rotation, float(main.radius)
    at, u = np.array(tuple(line.position)) @ frame, np.array(tuple(line.direction)) @ frame
    raw = []
    for f in faces:
        q = np.array([tuple(v) for v in f.vertices()], float).reshape(-1, 3) @ frame - at
        other = np.array(tuple(f.axis_of_rotation.position)) @ frame - at
        if len(q) and abs(float(f.radius) - r) < 1e-4 and np.linalg.norm(other - (other @ u) * u) < 1e-3 and np.abs(np.linalg.norm(q - np.outer(q @ u, u), axis=1) - r).max() < 1e-3:
            proj = q @ u
            lo, hi = float(proj.min()), float(proj.max())
            if hi - lo > 1e-4:
                raw.append((lo, hi))
    if not raw:
        return None
    raw.sort()
    merged = [list(raw[0])]
    for lo, hi in raw[1:]:
        if lo <= merged[-1][1] + 1e-3:
            merged[-1][1] = max(merged[-1][1], hi)
        else:
            merged.append([lo, hi])
    return (at, u, r, [(lo, hi) for lo, hi in merged])


def _cylinder(part, frame):
    """The body's largest outer cylinder in the motion's axes: a point on it, its direction, its radius and its two ends."""
    found = _cylinder_intervals(part, frame)
    if found is None:
        return None
    at, u, r, intervals = found
    return (at, u, r, intervals[0][0], intervals[-1][1])


def _ring(u):
    """Directions evenly round an axis."""
    e = np.cross(u, np.eye(3)[int(np.argmin(np.abs(u)))])
    e /= np.linalg.norm(e)
    turn = np.arange(RAYS) * 2 * math.pi / RAYS
    return np.outer(np.cos(turn), e) + np.outer(np.sin(turn), np.cross(u, e))


def _round(hits):
    """Whether what is met lies all round: no opening of half a turn or more to leave by."""
    if not any(hits):
        return False
    k = hits.index(True)
    longest = run = 0
    for h in hits[k:] + hits[:k]:
        run = 0 if h else run + 1
        longest = max(longest, run)
    return (longest + 1) * 2 < RAYS


def _held(ray_walls, ways):
    """Whether walls, checked per ray against their own direction, keep a pin from leaving sideways in any direction.
    A V-notch on an open U-slot cannot spoof 360-degree capture because rays shooting out the open mouth miss."""
    if not ray_walls:
        return False
    # Each entry is (ray_index, hit_normal): the hit must oppose its own ray direction
    # AND the captured rays must leave no unblocked gap >= 180 degrees.
    hits = [False] * len(ways)
    opposing_normals = []
    for k, normal in ray_walls:
        if float(np.dot(ways[k], normal)) < -0.2:
            hits[k] = True
            opposing_normals.append(normal)
    return _round(hits) and bool(opposing_normals) and bool(((ways @ np.array(opposing_normals).T) < -0.2).any(axis=1).all())


def _engagement_edge(engaged, outside, inside):
    """Refine a bracket of at most 0.125 mm to under 0.000008 mm in either travel direction."""
    for _ in range(14):
        mid = (outside + inside) / 2
        if engaged(mid):
            inside = mid
        else:
            outside = mid
    return (outside + inside) / 2


def _engaged(pair, pin, spec, frame):
    """The least length of a pin that its bore holds on every side, over poses at most 1 mm apart where that is possible."""
    found = _cylinder_intervals(pin, frame)
    if found is None:
        raise NotMeasured(f'Model {pin.name} with a round shank: it has no cylinder whose engagement can be measured')
    at, u, r, intervals = found
    ring = _ring(u)
    bore = pair.b if pair.a is pin else pair.a

    pin_bearing_cache = {}
    probe_out = r + 0.05
    probes = ring * probe_out

    def pin_bearing(s):
        """Whether the pin itself presents bearing material at radius r around axial coordinate s."""
        key = float(s)  # rounding would alias distinct points during boundary refinement
        cached = pin_bearing_cache.get(key)
        if cached is not None:
            return cached
        m = at + s * u
        centre = m.tolist()
        hits = []
        for start in (m + probes).tolist():
            hit = pin.solid.ray_cast(start, centre)
            hits.append(bool(hit) and hit[0].distance * probe_out <= 0.12)
        result = _round(hits)
        pin_bearing_cache[key] = result
        return result

    lengths = [pair.travel(i) for i in range(pair.run.parts)]
    apart = max(1.0, sum(lengths) / 60)
    poses = [(0, 0.0)] + [(i, k / m) for i, d in enumerate(lengths) if d > 1e-9 for m in [math.ceil(d / apart)] for k in range(1, m + 1)]
    start_r = max(r / 2, r - 0.1)
    needed = spec['least_mm']
    pin_proj = (pin.verts - at) @ u
    min_lo, max_hi = intervals[0][0], intervals[-1][1]
    pin_breaks = pin_proj[(pin_proj >= min_lo - 1e-3) & (pin_proj <= max_hi + 1e-3)]

    def _breakpoints_for_pose(lay):
        """Exact axial breakpoints along the pin axis from bore and pin vertices, plus the bore's axial span.
        Never filter bore vertices by radial distance: square/polygonal guide corners lie further from the axis
        than the flat walls that hold the pin."""
        inv_lay = np.linalg.inv(lay)
        q_b = bore.verts @ inv_lay[:3, :3].T + inv_lay[:3, 3] - at
        s_b = q_b @ u
        if not len(s_b):
            return [], None
        b_lo, b_hi = float(s_b.min()) - 0.05, float(s_b.max()) + 0.05
        keep_b = s_b[(s_b >= min_lo - 1e-3) & (s_b <= max_hi + 1e-3)]
        raw = [v for pair_end in intervals for v in pair_end]
        if len(keep_b):
            raw.extend(keep_b.tolist())
        if len(pin_breaks):
            raw.extend(pin_breaks.tolist())
        raw.sort()
        clustered = []
        for v in raw:
            if not clustered or v - clustered[-1] > 0.005:
                clustered.append(v)
        # Keep breakpoint count bounded on densely tessellated curved bores while preserving all interval endpoints.
        if len(clustered) > 200:
            total_span = sum(hi - lo for lo, hi in intervals)
            min_gap = max(0.05, total_span / 160)
            endpoints = {round(v, 4) for pair_end in intervals for v in pair_end}
            thinned = []
            for v in clustered:
                if not thinned or round(v, 4) in endpoints or v - thinned[-1] >= min_gap:
                    thinned.append(v)
            clustered = thinned
        return clustered, (b_lo, b_hi)

    def measure_exact_pose(i, t):
        """Exact axial engagement at pose (i, t) using exact geometric axial breakpoints + boundary bisection on every
        sub-interval, eliminating coarse step-inflation across any number of narrow lands."""
        pair.run.tick()
        lay = np.linalg.inv(bore.move.matrix(i, t)) @ pin.move.matrix(i, t)
        d = ring @ lay[:3, :3].T
        starts, ends = d * start_r, d * (r + max(WALL_MM, 0.75))
        bps, bore_span = _breakpoints_for_pose(lay)
        if bore_span is None:
            return 0.0
        b_lo, b_hi = bore_span
        max_sub = min(0.25, max(0.05, needed / 4)) if needed > 0 else 0.25
        total_len = 0.0

        def engaged_at_s(s):
            if not pin_bearing(s):
                return False
            m = (at + s * u) @ lay[:3, :3].T + lay[:3, 3]
            rays = zip((m + starts).tolist(), (m + ends).tolist())
            ray_walls = [(k, h[0].normal) for k, (a, b) in enumerate(rays) if (h := bore.solid.ray_cast(a, b))]
            return _held(ray_walls, d)

        for lo, hi in intervals:
            lo_c, hi_c = max(lo, b_lo), min(hi, b_hi)
            if hi_c - lo_c <= 1e-6:
                continue
            pts = [lo_c] + [b for b in bps if lo_c + 1e-4 < b < hi_c - 1e-4] + [hi_c]
            # Subdivide any wide span so curved/angled faces cannot hide engagement inside a long sub-interval.
            sub_pts = [pts[0]]
            for a_p, b_p in zip(pts[:-1], pts[1:]):
                span = b_p - a_p
                if span > max_sub:
                    k = math.ceil(span / max_sub)
                    for step_idx in range(1, k):
                        sub_pts.append(a_p + span * step_idx / k)
                sub_pts.append(b_p)
            for a_s, b_s in zip(sub_pts[:-1], sub_pts[1:]):
                span = b_s - a_s
                if span <= 1e-5:
                    continue
                eps = min(1e-3, span / 8)
                mid = (a_s + b_s) / 2
                f_l = engaged_at_s(a_s + eps)
                f_m = engaged_at_s(mid)
                f_r = engaged_at_s(b_s - eps)
                if f_l and f_m and f_r:
                    total_len += span
                elif not f_l and not f_m and not f_r:
                    continue
                else:
                    # Transition inside [a_s, b_s]: refine each half that changes.
                    for h_l, h_r, fl, fr in ((a_s + eps, mid, f_l, f_m), (mid, b_s - eps, f_m, f_r)):
                        if fl and fr:
                            total_len += (h_r - h_l)
                        elif fl and not fr:
                            edge = _engagement_edge(engaged_at_s, h_r, h_l)
                            total_len += max(0.0, edge - h_l)
                        elif not fl and fr:
                            edge = _engagement_edge(engaged_at_s, h_l, h_r)
                            total_len += max(0.0, h_r - edge)
        return total_len

    got = [(measure_exact_pose(i, t), i, t) for i, t in poses]
    least, i, t = min(got)
    step = 0.005
    ok = (least > 0.0 and least >= needed - 1e-4) if needed > 0 else True
    out = {'pin': pin.name, 'in': bore.name, 'least_mm': round(least, 2 if needed < 1 else 1), 'needed_mm': needed, 'most_mm': round(max(got)[0], 2 if needed < 1 else 1), 'at': pair.run.pose(i, t),
           'pin_diameter_mm': round(2 * r, 2), 'accuracy_mm': round(step, 2), 'poses': len(got), 'spacing_mm': round(min(apart, max(lengths)), 2), 'status': 'pass' if ok else 'fail'}
    return out, None if ok else (f'only {least:.2f} mm of {pin.name} is held in {bore.name} ({needed:g} mm needed) with {_say(out["at"])}' if needed < 1 else f'only {least:.1f} mm of {pin.name} is held in {bore.name} ({needed:g} mm needed) with {_say(out["at"])}', 'Lengthen the pin or its bore, or shorten the travel')


class _Spring:
    """A compression spring drawn as a tube between its seats. Its working length is the distance between the seats'
    faces as they are in use(), changed by what the seats move: exact at every pose, and extreme at a waypoint."""
    def __init__(self, spec, body, run):
        self.spec, self.run = spec, run
        a, b = (run.body.get(run.find(n)) for n in spec['between'])
        name = body.name
        if a is None or b is None:
            raise NotMeasured(f'Seat {name} on two bodies that are not springs')
        found = _cylinder(body, run.frame)
        if found is None:
            raise NotMeasured(f'Model {name} as a plain tube of its outer and inner diameter between its seats')
        at, u, r, low, high = found
        verts = np.asarray(body.solid.to_mesh64().vert_properties, float)[:, :3] @ run.frame - at
        off = np.linalg.norm(verts - np.outer(verts @ u, u), axis=1)
        self.outer, self.inner = 2 * float(off.max()), 2 * float(off.min())
        if self.outer - self.inner < 0.1:
            raise NotMeasured(f'Model {name} as a tube, not a rod: its inner diameter is what clears whatever it goes round')
        middle, mean = at + u * (low + high) / 2, (self.outer + self.inner) / 4
        far = (high - low) / 2 + 5

        def seat(part, way):
            """How far along the axis the seat's face is, and how much of the coil's ring it carries."""
            hits = [part.solid.ray_cast(tuple(middle + w * mean), tuple(middle + w * mean + u * way * far)) for w in _ring(u)]
            hits = [h[0].distance * far if h else math.inf for h in hits]
            return min(hits), _round([h <= min(hits) + SEAT_MM for h in hits]) if min(hits) < math.inf else False
        tries = [(p, q, seat(p, -1), seat(q, 1)) for p, q in ((a, b), (b, a))]
        p, q, down, up = min(tries, key=lambda x: x[2][0] + x[3][0])
        half = (high - low) / 2
        for part, (to, held) in ((p, down), (q, up)):
            if abs(to - half) > SEAT_MM or not held:
                raise NotMeasured(f'Model {name} from seat to seat in use(): ' + (f'its end is not on a face of {part.name} that carries it all round' if abs(to - half) <= SEAT_MM or to == math.inf
                                                                                  else f'its end is {abs(to - half):.2f} mm {"short of" if to > half else "inside"} {part.name}'))
        for part in (p, q):
            if part.move.turns():
                raise NotMeasured(f'Check {name} in a motion that does not turn its seats: a spring between turning bodies is not modelled')
        self.length, middle_at = down[0] + up[0], float(middle @ u)
        self.coil = _Coil((p.move, q.move), u, middle_at - down[0], self.length)
        for i in range(run.parts):
            for t in (0.0, 1.0):
                s, e, _ = self.coil.at(i, t)
                aside = (e - s) - ((e - s) @ u) * u
                if np.linalg.norm(aside) > SEAT_MM:
                    raise NotMeasured(f'Guide the seats of {name} along its axis: they move {np.linalg.norm(aside):.1f} mm sideways of each other, which a compression spring does not take')
                if self.coil.at(i, t)[2] <= 0:
                    raise NotMeasured(f'Shorten the travel: the seats of {name} pass each other')
        self.part = _Part(body, None, self.coil, run.frame)
        self.seats, self.err = [p.name, q.name], p.err + q.err

    def check(self, stops):
        s, run = self.spec, self.run
        poses = [(0, 0.0)] + [(i, 1.0) for i in range(run.parts)] + stops
        lengths = [(self.coil.at(i, t)[2], i, t) for i, t in poses]
        (short, i, t), (long, j, v) = min(lengths), max(lengths)
        # Seat length changes linearly along each travel segment. At solid height
        # there is no further spring stroke and k * deflection cannot bound force.
        solid, free = s['solid_mm'], s['free_mm']

        def force(length):
            if length <= solid + 1e-6:
                return None
            return s['rate_n_mm'] * max(0.0, free - length)

        minimum, maximum = force(long), force(short)
        stroke = max(0.0, free - short) / (free - solid)
        out = {'body': self.part.name, 'between': self.seats, 'as_used_mm': round(self.length, 2), 'shortest_mm': round(short, 2), 'shortest_at': run.pose(i, t),
               'longest_mm': round(long, 2), 'longest_at': run.pose(j, v), 'above_solid_mm': round(short - solid, 2), 'stroke_used_percent': round(100 * stroke, 1),
               'least_n': None if minimum is None else round(minimum, 2), 'most_n': None if maximum is None else round(maximum, 2),
               'outer_mm': round(self.outer, 2), 'inner_mm': round(self.inner, 2), 'accuracy_mm': round(self.err, 3), 'at_stop': bool(stops)}
        name, wrong = self.part.name, []
        remedy = 'Stop the travel earlier, move its seats apart or pick a spring with a shorter solid length'
        if maximum is None:
            wrong.append((f'{name} reaches coil bind at {solid:g} mm. Force is unknown at the requested {short:.3f} mm with {_say(run.pose(i, t))}', remedy))
        elif short < solid + s['margin_mm'] - 1e-6:
            wrong.append((f'{name} is pressed to {short:.2f} mm, too near its solid length of {solid:g} mm (needs {s["margin_mm"]:g} mm clearance), with {_say(run.pose(i, t))}', remedy))
        if long >= free - 1e-6:
            wrong.append((f'{name} is loose: its seats are {long:.2f} mm apart and it is {free:g} mm long, with {_say(run.pose(j, v))}', 'Bring its seats together or pick a longer spring'))
        elif minimum is not None and minimum < s.get('least_n', 0) - 1e-6:
            wrong.append((f'{name} presses with only {minimum:.1f} N ({s["least_n"]:g} N needed) with {_say(run.pose(j, v))}', 'Preload it more, or pick a longer or stiffer spring'))
        if maximum is not None and maximum > s.get('most_n', math.inf) + 1e-6:
            wrong.append((f'{name} presses with {maximum:.1f} N ({s["most_n"]:g} N allowed) with {_say(run.pose(i, t))}', 'Shorten the travel or pick a softer spring'))
        out['status'] = 'fail' if wrong else 'pass'
        return out, wrong


# --- the report

def _check(motion, bodies, shared, deadline, fused=()):
    run = _Run(motion, bodies, shared, deadline)
    name = f'motion {motion["name"]}'
    results, record, notes = [], {'name': motion['name']}, []

    def row(what, status, says, fix=None):
        results.append({'requirement': f'{name}: {what}', 'status': status, 'says': says, **({'fix': f'{fix}: in {name}, {says}'} if fix else {})})
    # Constituent bodies fused into one printed solid in build() must move together rigidly.
    for piece_name, members in fused:
        present = [run.body[m] for m in members if m in run.body]
        if len(present) < 2:
            continue
        first = present[0]
        for other in present[1:]:
            if not (first.move.rigid and other.move.rigid) or not _Pair(first, other, run).still():
                row('printed pieces stay whole', 'fail',
                    f'{first.name} and {other.name} print fused as one piece ({piece_name}), so this motion cannot move them apart',
                    f'Put every body of {piece_name} in the same mover, or print them as separate objects in build()')
                break
    special = {}
    for e in motion['pairs']:
        key = frozenset(run.find(n) for n in e['between'])
        if len(key) < 2 or key in special:
            raise NotMeasured('List each pair of bodies once in "pairs"')
        special[key] = e
    seated = {frozenset((s.part.name, seat)) for s in run.springs for seat in s.seats}
    pairs, order = {}, list(run.body)
    for k, a in enumerate(order):
        for b in order[k + 1:]:
            p, q = run.body[a], run.body[b]
            if p.group is not None and p.group == q.group:
                continue
            pair = _Pair(p, q, run)
            if not pair.still():
                pairs[frozenset((a, b))] = pair
    for key in special:
        if key not in pairs:
            raise NotMeasured('Take ' + ' and '.join(sorted(key)) + ' out of "pairs", or move one of them: they stay as use() shows them all along the path')
    if not pairs:
        raise NotMeasured('No bodies move relative to each other. Model the surroundings or another body the mover must clear')
    found, wrong = [], []
    for key, pair in pairs.items():
        need = special[key]['clear_mm'] if key in special else 0.0 if key in seated else motion['clear_mm']
        got, bad = _clearance(pair, need)
        found.append((key in special, got))
        if bad:
            wrong.append((got, bad))
    for got, (says, fix) in wrong[:SHOWN]:
        row('clears', got['status'], says, fix)
    if len(wrong) > SHOWN:
        row('clears', 'fail', f'{len(wrong) - SHOWN} more pairs of bodies do not clear each other', 'Correct the first ones')
    spare = lambda g: (g['more_than_mm'] if g['least_mm'] is None else g['least_mm']) - g['needed_mm']
    near = sorted((f for f in found if f[0] or f[1]['least_mm'] is not None), key=lambda f: (f[1]['status'] == 'pass', spare(f[1])))
    others = [g for own, g in near if not own and g['status'] == 'pass'][:SHOWN]
    shown = [g for own, g in near if own or g['status'] != 'pass' or g in others][:4 * SHOWN]
    record.update(poses=sum(p.count for p in pairs.values()), pairs_checked=len(pairs), pairs=shown)
    # The output list is capped, never use that cap to decide which limits to disclose.
    loose = [g for _, g in found if g.get('sampled_only') and g['status'] == 'pass']
    if not wrong:
        free = [g for _, g in found if g['needed_mm'] >= 0 and g['least_mm'] is not None]
        tight = min(free, key=spare) if free else None
        says = (f'tightest sampled clearance relative to target: {tight["least_mm"]:.3f} mm, {tight["between"][0]} to {tight["between"][1]} ({tight["needed_mm"]:g} mm needed), with {_say(tight["at"])}' if tight else
                'no clearance violation found in the sampled positions')
        row('clears', 'pass', says + f'. {len(pairs)} pair{"s" if len(pairs) != 1 else ""} of bodies over {record["poses"]} pair positions' +
            ('. Clearance between poses is unverified.' if loose else ''))
        if loose:
            results[-1]['sampled_only'] = True
    if loose:
        worst = max(g['spacing_mm'] for g in loose)
        mesh = max(g['accuracy_mm'] for g in loose)
        notes.append(f'{name} between the poses measured, for {len(loose)} pair{"s" if len(loose) > 1 else ""} that touch or run close: '
                     f'they are at most {math.ceil(worst * 100) / 100:.2f} mm apart, so a gap smaller by up to {math.ceil(worst * 50) / 100:.2f} mm, or a contact that deep, could go unseen'
                     + (f', plus mesh uncertainty of about {mesh:.3f} mm' if mesh else '') + '. Penetration depths are sampled estimates.')
    stops, at_stop = [], []
    for key, e in special.items():
        if e['stop']:
            got, bad = _stop(pairs[key], e)
            stops.append(got)
            a, b = got['between']
            if bad:
                row(f'stops at the {e["stop"]}', 'fail', *bad)
            else:
                at_stop.append(pairs[key].stopped)
                row(f'stops at the {e["stop"]}', 'pass', f'{a} meets {b} {got["past_mm"]:.2f} mm past the {e["stop"]} of the path, across {got["area_mm2"]:g} mm^2')
    engaged = []
    for e in motion['engagement']:
        pin, bore = run.find(e['pin']), run.find(e['in'])
        if pin == bore or not (run.body[pin].move.rigid and run.body[bore].move.rigid):
            raise NotMeasured('Name a pin and the other body it is held in under "engagement"')
        got, bad = _engaged(run.pair(pin, bore), run.body[pin], e, run.frame)
        engaged.append(got)
        row(f'{pin} engaged', got['status'], *(bad or (f'at least {got["least_mm"]:g} mm of {pin} stays in {bore} ({e["least_mm"]:g} mm needed), least with {_say(got["at"])}',)))
    springs = []
    for s in run.springs:
        got, bad = s.check(at_stop)
        springs.append(got)
        for says, fix in bad:
            row(f'spring {got["body"]}', 'fail', says, fix)
        if not bad:
            row(f'spring {got["body"]}', 'pass', f'{got["longest_mm"]:g} to {got["shortest_mm"]:g} mm long, nominal {got["least_n"]:g} to {got["most_n"]:g} N, {got["stroke_used_percent"]:g}% of free-to-solid travel used, {got["above_solid_mm"]:g} mm above solid at its shortest' + (', the stop included' if at_stop else ''))
    rough = {p.name: p.err for pair in pairs.values() for p in (pair.a, pair.b) if p.err > FAIR_MM}
    if rough:
        notes.append(f'{name} closer than the meshes of its curved faces: ' + ', '.join(f'{n} within {e:.2f} mm' for n, e in rough.items())[:300])
    record.update({k: v for k, v in (('stops', stops), ('engagement', engaged), ('springs', springs)) if v})
    record['status'] = next((s for s in ('fail', 'not_modelled') if any(r['status'] == s for r in results)), 'pass')
    return results, record, notes


def check_motions(shape, motions, seconds=SECONDS, fused=()):
    """Every motion measured on the use() assembly (its STEP file, imported): requirement rows, one record of the
    measurements per motion, and what was not checked."""
    results, records, notes = [], [], []
    if not motions:
        return results, records, notes
    deadline = time.monotonic() + seconds
    bodies, shared, hollow = _bodies(shape, deadline)
    for motion in motions:
        started = time.monotonic()
        try:
            if len(bodies) > BODIES:
                raise NotMeasured(f'Show at most {BODIES} bodies in use(): {len(bodies)} are too many to check in motion')
            got, record, said = _check(motion, bodies, shared, deadline, fused=fused)
        except Exception as e:              # a measurement that failed proves nothing: it blocks ready
            why = str(e) if isinstance(e, NotMeasured) else f'Model the bodies of this motion as closed solids: it could not be measured ({type(e).__name__}: {e})'[:300]
            got = [{'requirement': f'motion {motion["name"]}', 'status': 'not_modelled', 'says': why, 'fix': f'{why} (motion {motion["name"]})'}]
            record, said = {'name': motion['name'], 'status': 'not_modelled', 'says': why}, []
        record['seconds'] = round(time.monotonic() - started, 1)
        results += got; records.append(record); notes += said
    if any(record.get('springs') for record in records):
        notes.append('actual spring rate over the stroke, especially near coil bind. Nominal forces assume a linear rate. Check working travel, tolerances, buckling and fatigue separately')
    notes.append('in motions: bending (snap fits, soft liners), friction, wear and print tolerances, and anything use() does not show; every body was moved as a rigid one, and springs as tubes between their seats')
    if hollow:
        notes.append('in motions: ' + ', '.join(hollow)[:200] + ', which hold no solid')
    return results, records, notes
