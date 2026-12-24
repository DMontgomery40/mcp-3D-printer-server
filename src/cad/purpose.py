"""What a design is for, compiled into requirements the engine evaluates on the design as it is used (scan-to-make #608).

The council of 2026-11-11 found that the engine verified only what the designer wrote down: nothing could say "faces
the driver" or "the mount carries the phone's moment", so a phone holder square to the cabin on a 30 mm strip passed.
Here the script states its purpose as a literal PURPOSE = {...} (read from the source, never run, never overridden by
parameters); a small product-class table adds the requirements its words imply; and use() returns the part as it is
used, with what it holds (held:<name>), where that is touched (screen:<name>), the bought pins and screws in it
(hardware:<name>) and what it meets (world:<name>). The forces and moments at each mount and joint are computed from
that geometry, never supplied. cad_run records final only when every requirement passes.
"""
import ast
import hashlib
import io
import itertools
import json
import math
import os
import re
import stat
from pathlib import Path

import numpy as np

KINDS = ('tape', 'rests', 'screw', 'clamp', 'hook', 'other')
G = 9.81
DENSITY = {
    'pla': 1.24,
    'petg': 1.27,
    'abs': 1.04,
    'asa': 1.07,
    'tpu': 1.21,
    'tpu 75a': 1.17,
    'tpu75a': 1.17,
    'tpu 85a': 1.18,
    'tpu85a': 1.18,
    'tpu 90a': 1.24,
    'tpu90a': 1.24,
    'tpu 95a': 1.22,
    'tpu 95a hf': 1.22,
    'tpu95a': 1.22,
    'tpu95ahf': 1.22,
    'tpu for ams': 1.26,
    'tpu ams': 1.26,
    'tpu 68d': 1.26,
    'tpu68d': 1.26,
    'pc': 1.20,
    'pa': 1.14,
    'nylon': 1.14,
}


def _material_density(material):
    """Resolve filament density (g/cm^3), normalizing whitespace/hyphens and matching exact TPU Shore grades."""
    norm = re.sub(r'[\s\-_]+', ' ', material.strip().lower()).strip()
    if norm in DENSITY:
        return DENSITY[norm]
    compact = norm.replace(' ', '')
    if compact in DENSITY:
        return DENSITY[compact]
    if 'tpu' in norm:
        for key in ('tpu for ams', 'tpu ams', 'tpu 68d', 'tpu68d', 'tpu 95a hf', 'tpu 95a', 'tpu95a', 'tpu 90a', 'tpu90a', 'tpu 85a', 'tpu85a', 'tpu 75a', 'tpu75a'):
            if key in norm or key.replace(' ', '') in compact:
                return DENSITY[key]
        return DENSITY['tpu']
    first = norm.split()[0] if norm else ''
    return DENSITY.get(first, DENSITY['pla'])


# What a 3MF project may say its filaments are, project_3mf(materials=[...]), by the filament types Bambu Studio has presets
# for (BBL filament profiles, December 2026). The foaming ones are left out: they print lighter than their filament weighs.
FILAMENT = {'pla': 1.24, 'petg': 1.27, 'abs': 1.04, 'asa': 1.07, 'tpu': 1.21, 'pc': 1.20, 'pa': 1.14, 'nylon': 1.14,
            'abs-gf': 1.08, 'asa-cf': 1.02, 'bvoh': 1.13, 'eva': 0.94, 'hips': 1.06, 'pa-cf': 1.09, 'pa-gf': 1.14, 'pa6-cf': 1.10,
            'pa6-gf': 1.14, 'paht-cf': 1.06, 'pctg': 1.29, 'pe': 0.95, 'pe-cf': 0.95, 'pet-cf': 1.29, 'petg-cf': 1.25, 'pha': 1.24, 'pla-cf': 1.22,
            'pp': 0.93, 'pp-cf': 1.01, 'pp-gf': 1.05, 'ppa-cf': 1.17, 'ppa-gf': 1.17, 'pps': 1.36, 'pps-cf': 1.26, 'pva': 1.24,
            'tpu-75a': 1.17, 'tpu-85a': 1.18, 'tpu-90a': 1.24, 'tpu-95a': 1.22, 'tpu-95a-hf': 1.22, 'tpu-ams': 1.26, 'tpu-68d': 1.26}
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_PART_STL_BYTES = 64 * 1024 * 1024


def _safe_path(target, root):
    """Verify target and every directory component beneath root are symlink-free and resolve inside root."""
    root_path = Path(root)
    root_real = os.path.realpath(root_path)
    target_path = Path(target)
    try:
        rel = target_path.relative_to(root_path)
    except ValueError as e:
        raise ValueError(f'Sidecar path escapes run directory: {target_path.name}') from e
    cur = root_path
    for segment in rel.parts:
        cur = cur / segment
        if os.path.islink(cur):
            raise ValueError(f'Refusing symlinked sidecar path: {segment}')
    resolved = os.path.realpath(cur)
    if resolved != root_real and not resolved.startswith(root_real + os.sep):
        raise ValueError(f'Sidecar path resolves outside run directory: {target_path.name}')
    return cur


def _read_bounded_bytes(target, root, max_bytes=MAX_MANIFEST_BYTES):
    """Open a sidecar file without following symlinks and read at most max_bytes bytes."""
    path = _safe_path(target, root)
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(str(path), flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f'Sidecar file is not a regular file: {path.name}')
        if st.st_size > max_bytes:
            raise ValueError(f'Sidecar file exceeds {max_bytes} bytes: {path.name}')
        chunks, total = [], 0
        while True:
            chunk = os.read(fd, min(65536, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f'Sidecar file exceeds {max_bytes} bytes: {path.name}')
            chunks.append(chunk)
        return b''.join(chunks)
    finally:
        os.close(fd)


def _read_project_manifest(base):
    """Safely read and parse <base>.project.json with symlink and 1 MiB bounds, rejecting mixed manifests."""
    root = Path(base).parent
    raw = _read_bounded_bytes(Path(str(base) + '.project.json'), root, MAX_MANIFEST_BYTES)
    data = json.loads(raw.decode('utf-8'))
    if not isinstance(data, dict):
        raise ValueError('Project manifest must be a JSON object')
    has_objects = data.get('objects') is not None
    has_base = data.get('base') is not None
    has_edits = data.get('edits') is not None
    if has_objects and (has_base or has_edits):
        raise ValueError('Project manifest cannot mix objects with base or edits')
    if has_edits and not has_base:
        raise ValueError('Project manifest has edits without a base')
    return data
BALANCE_MM = 0.05       # a piece's centre of mass is known when every way to lay its materials in it agrees within this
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
LEVEL_MM = 0.01         # supports whose gaps to a load, once it has settled, agree within this all bear it
BORE_MM = 0.1           # a bore round a body is at least this loose once printed, however tight it is drawn
INSIDE_MM = TOUCH_MM     # a held body may sink this far into the part (its volume inside over half its surface there) and still sit on it, and a pressed-in piece into another
INSIDE_MM3 = 1.0        # and an overlap below this is a boolean sliver where faces meet, not a body inside the part
INSIDE_SHARE = 0.5      # more than this share of a held body inside the part is buried, however thin (a 0.3 mm photo in a slab)
SAME_SHAPE = 0.02       # use()'s part matches build()'s within this fraction: volume, surface area and each principal moment
EXACT_MM = 0.03         # a 3MF project's use() shows its printed pieces themselves: every edge within this of the piece's surface (a layer is 0.08 mm or more)
EXACT_MM3 = 0.001       # and the volume within this and 1e-7 of it (the kernel repeats a volume to 1e-9; the least dot a nozzle prints is about 0.01 mm^3)
GROUPS = 20_000         # at most this many sets of touching bodies weighed when telling which of them print as one piece
FUSED = 200             # and this many of them, those that weigh as much as a piece, fused and compared with it
HARDWARE_DENSITY = (0.03, 12.0)  # the same for bought hardware: brass is 8.5, copper 9.0, a lead weight 11.3
TAPE_MM = 10.0          # no mounting tape is thicker (foam tapes run from 0.4 to about 6 mm)
SCREEN_SHARE = 0.5      # a screen that covers less of the held object's face than this may not be all of what is touched
DOUBTS = 6              # with at most this many held bodies nothing shows it to bear, a structure is worked out for every set of them
HELD_DENSITY = (0.03, 8.0)  # g/cm^3: a paper-towel roll is about 0.09, expanded foam 0.02 to 0.03, steel tools under 8; outside it the held body is not the object
SIDE = ', from the side that'     # how a press on an object with no one broad face is told from one on its face
BROAD, ROUND = 0.7, 0.9  # a held body up to 0.7 times as thick as it is wide has one broad face; from 0.9, round or square or nearly so, it has none
LIFTS = 0.5             # a press that points up more steeply than 30 degrees takes a held body's weight off the part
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


def _number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and -1e9 < v < 1e9


def _effective_purpose(p, parameters):
    """Resolve numeric references against the protected parameters, never the running script's namespace."""
    allowed = {
        'jolt_g', 'press_n', 'reach_mm', 'user', 'faces.within_deg',
        'holds.mass_g', 'hardware.mass_g', 'mounts.tape_mm',
        'joints.holds_nm', 'joints.at', 'joints.axis',
        'structural.print_to_use_deg', 'structural.infill_percent', 'structural.max_displacement_mm',
        'structural.temperature.service_c', 'structural.temperature.modulus_valid_c',
        'structural.loads.point_mm', 'structural.loads.force_n', 'structural.loads.normal', 'structural.supports.normal',
        *('structural.material.' + k for k in ('modulus_mpa', 'modulus_range_mpa', 'poisson_ratio', 'poisson_range')),
        'motions.frame', 'motions.clear_mm', 'motions.pairs.clear_mm', 'motions.pairs.within_mm',
        'motions.engagement.least_mm', 'motions.movers.*.about', 'motions.movers.*.axes',
        'motions.path.*', *('motions.springs.' + k for k in ('free_mm', 'rate_n_mm', 'solid_mm', 'least_n', 'most_n', 'margin_mm')),
    }
    bound = {}

    def resolve(v, trail=()):
        if isinstance(v, (list, tuple)):
            return [resolve(entry, trail) for entry in v]
        if not isinstance(v, dict):
            return v
        if '$param' in v:
            name, scale = v['$param'], v.get('scale', 1)
            field = '.'.join(trail)
            if field not in allowed or set(v) - {'$param', 'scale'} or not isinstance(name, str) or not name:
                raise ValueError(f'Invalid parameter reference at {field}. Use {{"$param":"dimension"}} in a numeric field')
            raw = parameters.get(name)
            if not _number(raw) or not _number(scale) or not _number(raw * scale):
                raise ValueError(f'{field} needs a finite numeric parameter {name} and scale')
            bound[name] = raw
            return raw * scale
        return {key: resolve(entry, trail + ('*' if trail in (('motions', 'path'), ('motions', 'movers')) else str(key),))
                for key, entry in v.items()}

    return resolve(p), bound


def _point(v):
    return isinstance(v, (list, tuple)) and len(v) == 3 and all(_number(q) for q in v)


def _sides(joint):
    """The two sides of a joint from its "between": the first piece and those that meet it, or two lists."""
    between = joint.get('between')
    if not isinstance(between, (list, tuple)) or len(between) < 2:
        return None
    first, rest = between[0], between[1:]
    rest = rest[0] if len(rest) == 1 and isinstance(rest[0], (list, tuple)) else rest
    sides = [[first] if isinstance(first, str) else first, rest]
    if not all(isinstance(side, (list, tuple)) and side and all(isinstance(n, str) and n.strip() for n in side) for side in sides):
        return None
    return None if {_plain(n) for n in sides[0]} & {_plain(n) for n in sides[1]} else [list(side) for side in sides]


def _plain(name):
    """A label as STEP writes it."""
    return name.strip().replace(' ', '_')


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
    good_hold = lambda h: isinstance(h, dict) and isinstance(h.get('body'), str) and _number(h.get('mass_g')) and h['mass_g'] > 0
    bad = [h for h in holds if not good_hold(h)]
    for h in bad:
        named = isinstance(h, dict) and isinstance(h.get('body'), str)
        req.append(('holds', f'The {h["body"]} in PURPOSE["holds"] needs its real mass: give "mass_g" in grams, more than 0' if named
                    else 'Write each PURPOSE["holds"] entry as {"body": name, "mass_g": grams}'))
    hardware = p.get('hardware') or []
    hardware = hardware if isinstance(hardware, list) else [hardware]
    good_part = lambda h: isinstance(h, dict) and isinstance(h.get('body'), str) and h['body'].strip() and _number(h.get('mass_g')) and h['mass_g'] > 0
    named = [_plain(h['body']) for h in hardware if good_part(h)]
    if not all(good_part(h) for h in hardware):
        req.append(('hardware', 'Write each PURPOSE["hardware"] entry, a bought pin, screw or plate, as {"body": name, "mass_g": grams, more than 0}'))
    if len(set(named)) < len(named):
        req.append(('hardware', 'List each name in PURPOSE["hardware"] once, with the mass of everything use() labels so'))
    joints = p.get('joints') or []
    joints = joints if isinstance(joints, list) else [joints]
    good_joint = lambda j: (isinstance(j, dict) and isinstance(j.get('name'), str) and j['name'].strip() and _sides(j) is not None
                            and (j.get('at') is None or _point(j['at'])) and (j.get('axis') is None or _point(j['axis']) and any(j['axis']))
                            and (j.get('holds_nm') is None or _number(j['holds_nm']) and j['holds_nm'] > 0))
    if not all(good_joint(j) for j in joints) or len({j['name'] for j in joints if good_joint(j)}) < len(joints):
        req.append(('joints', 'Write each PURPOSE["joints"] entry as {"name": its own name, "between": [one piece, the piece or pieces that meet it there]}, by their labels in use(), '
                    'with "holds_nm" (the torque it holds, N m, more than 0), "at" ([x, y, z] of its pivot) and "axis" ([x, y, z] a hinge turns about) where you know them'))
    taped = lambda m: 'tape_mm' not in m or m.get('by') == 'tape' and _number(m['tape_mm']) and 0 <= m['tape_mm'] <= TAPE_MM
    good_mount = lambda m: isinstance(m, dict) and isinstance(m.get('body'), str) and m.get('by') in KINDS
    if any(good_mount(m) and not taped(m) for m in mounts):
        req.append(('mounts', f'"tape_mm" in PURPOSE["mounts"] is the thickness of a "by": "tape" mount\'s tape in mm, a number from 0 to {TAPE_MM:g}'))
    bad = [m for m in mounts if not good_mount(m)]
    if bad:
        req.append(('mounts', 'each PURPOSE["mounts"] entry is {"body": name, "by": one of ' + ', '.join(KINDS) + '}'))
    if holds and any(good_mount(m) and m['by'] == 'other' for m in mounts):
        req.append(('mounts', 'A mount that carries a held body must say how it holds: in PURPOSE["mounts"] pick the nearest real kind: tape, rests, screw, clamp or hook (not "other")'))
    if 'holder' in classes and not holds:
        req.append(('holds', f'"{text[:60]}" holds something: list it in PURPOSE["holds"] with its mass and model it in use() as held:<name>'))
    if (holds or joints or 'holder' in classes) and not mounts:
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
    raw_material = p.get('material')
    material_declared = isinstance(raw_material, str) and bool(raw_material.strip())
    material = raw_material.strip().lower() if material_declared else 'pla'
    within = (faces or {}).get('within_deg', 25) if isinstance(faces, dict) else 25
    within = float(within) if isinstance(within, (int, float)) and not isinstance(within, bool) and 0 < within <= 90 else 25.0
    if 'screen' in classes:
        within = min(within, 25.0)
    if 'motions' in p:
        from motion import compile_motions
        motions, problems = compile_motions(p['motions'])
        if not motions and not problems:
            problems = [('motions', 'Describe at least one motion or leave motions out of PURPOSE')]
        out['motions'] = motions
        req.extend(problems)
    out.update(requirements=req, holds=[h for h in holds if good_hold(h)], mounts=[m if taped(m) else {**m, 'tape_mm': 0} for m in mounts if good_mount(m)],
               hardware=[h for h in hardware if good_part(h)], bought={_plain(h['body']) for h in hardware if isinstance(h, dict) and isinstance(h.get('body'), str)}, joints=[j for j in joints if good_joint(j)],
               user=list(map(float, user)) if good_point else None, faces=faces if isinstance(faces, dict) else None,
               within_deg=within,
               reach_mm=p.get('reach_mm'), jolt_g=jolt, press_n=press,
               density=_material_density(material), material=material, material_declared=material_declared, stated=_filament(p.get('material') or ''),
               environment='vehicle' if 'vehicle' in classes else 'indoor')
    return out


class _Inspection:
    """Only these STEP objects, for the lifetime of one inspection and its in-use view."""
    def __init__(self):
        self.shape = None
        self.boxes, self.solids, self.meshes = {}, {}, {}

    def bounds(self, shape, optimal=True):
        key = id(shape), optimal
        if key not in self.boxes:
            self.boxes[key] = shape, shape.bounding_box(optimal=optimal)
        return self.boxes[key][1]

    def children(self, shape):
        if id(shape) not in self.solids:
            self.solids[id(shape)] = shape, list(shape.solids())
        return self.solids[id(shape)][1]

    def remember(self, body):
        self.meshes[id(body['solid'])] = body['solid'], body['mesh']


def _mesh(shape, tol=0.05, angle=0.2):
    """A mesh of a shape within about tol of its surface; metadata['off'] is how far off it was found to be. The kernel's
    tessellate() takes tol relative to each face's size (0.37 mm off a 300 mm radius for 0.05), and even in millimetres
    it meshes some spheres far coarser than asked. So the mesh is measured, and made again finer while it strays."""
    import trimesh
    from motion import _skin
    best = None
    for chord, turn in ((tol, angle), (tol / 2, angle), (tol, angle / 2)):
        skin = _skin(shape, chord, turn)
        best = skin if best is None or skin[2] < best[2] else best
        if best[2] <= 1.5 * tol:
            break
    v, f, off = best
    if not len(f):                                      # a face the kernel could not mesh: what it has, of unknown accuracy
        v, f = shape.tessellate(tol, angle)
        v = [[q.X, q.Y, q.Z] for q in v]
    m = trimesh.Trimesh(np.array(v, float), np.array(f, np.int64), process=True)
    m.merge_vertices()
    m.metadata['off'] = off
    return m


def _gap(a, b):
    """How far apart two shapes are. The kernel's distance is one between two points on them, but not always the nearest
    two: between some cones well apart it is a millimetre too large. Where it says they do not touch, it is held to the
    most their meshes allow."""
    gap = float(a.distance_to(b))
    if gap > TOUCH_MM:
        near, far = ([(_manifold(m), m.metadata['off']) for m in map(_mesh, _solids(x))] for x in (a, b))
        for m, off in near:
            for w, by in far:
                if m is not None and w is not None:
                    gap = min(gap, m.min_gap(w, gap) + off + by)
    return gap


def _facets(mesh):
    """The flat facets of a mesh, its neighbouring faces in one plane: the faces of each, a point on it, its normal and
    its box. Kept with the mesh, which meets several others."""
    import trimesh
    if mesh._cache['contact_facets'] is None:
        level = mesh.face_adjacency_angles < 1e-5
        labels = trimesh.graph.connected_component_labels(mesh.face_adjacency[level], node_count=len(mesh.faces))
        order = np.lexsort((-mesh.area_faces, labels))              # the largest face of each first: its normal is the surest
        start = np.flatnonzero(np.diff(labels[order], prepend=-1))
        tri = np.asarray(mesh.triangles)[order]
        mesh._cache['contact_facets'] = (np.split(tri, start[1:]), tri[start, 0], np.asarray(mesh.face_normals)[order][start],
                                   np.minimum.reduceat(tri.min(axis=1), start), np.maximum.reduceat(tri.max(axis=1), start))
    return mesh._cache['contact_facets']


def _patch(parts, world, reach=PATCH_MM, taken=(), most=None, gap=0.0):
    """Where the part's bodies lie on a world body: area, centroid, outward normal (part into world) and the triangles
    of the contact. It is measured on the world body's surface, facet by facet: what the part faces turned to a facet
    and within reach of it cover of it. So nothing counts twice, however many bodies (a thin shim under a base) or
    faces of one lie there, and nothing counts where the facet ends or has a hole. taken holds the patches the same
    mount has already been given, on this body or on another that lies in the same place. With most, a contact over more
    facets than that (a ball in its socket) is estimated from as many, evenly chosen. With gap, the part stands that far
    off the world body, on the tape between them."""
    import shapely
    tri, normals = np.concatenate([m.triangles for m in parts]), np.concatenate([m.face_normals for m in parts])
    far = reach + gap
    near = ((tri.min(axis=1) <= world.bounds[1] + far) & (tri.max(axis=1) >= world.bounds[0] - far)).all(axis=1)
    tri, normals = tri[near], normals[near]
    if not len(tri):
        return None
    lo, hi = tri.min(axis=1), tri.max(axis=1)
    facets, at, ups, flo, fhi = _facets(world)
    # The same world facets meet many different parts. Trimesh invalidates
    # the per-mesh cache (including footprints) on a geometry change.
    if world._cache['contact_tree'] is None:
        world._cache['contact_tree'] = shapely.STRtree(shapely.box(flo[:, 0], flo[:, 1], fhi[:, 0], fhi[:, 1]))
    k, f = world._cache['contact_tree'].query(shapely.box(lo[:, 0] - far, lo[:, 1] - far, hi[:, 0] + far, hi[:, 1] + far))
    facing = (lo[k, 2] <= fhi[f, 2] + far) & (hi[k, 2] >= flo[f, 2] - far) & (np.einsum('ij,ij->i', normals[k], ups[f]) < -0.5)
    f, k = f[facing], k[facing]
    off = np.einsum('ijk,ik->ij', tri[k] - at[f][:, None], ups[f]) - gap    # each corner's height over the facet, or over the tape on it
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
        own, lying = (own - zero) @ to.T, (tri[over] - zero) @ to.T - [0, 0, gap]
        cover = _shadow(lying[((lying.min(axis=1) <= own.max(axis=(0, 1))) & (lying.max(axis=1) >= own.min(axis=(0, 1))))[:, :2].all(axis=1)], reach)
        if cover is None:
            continue
        # The facet's own footprint depends only on its plane and clipping
        # distance. The opposing shadows and any already claimed area still vary.
        if world._cache['footprints'] is None:
            world._cache['footprints'] = {}
        footprints = world._cache['footprints']
        if (q, reach) not in footprints:
            footprints[q, reach] = _shadow(own, reach)
        cover = shapely.intersection(cover, footprints[q, reach], grid_size=1e-5)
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


def _spread(solids):
    """The centre of mass of solids, and by their exact moments how far they spread each way: three sizes, the least
    first (a block is 3.46 times as thick), and the three ways as columns."""
    from build123d import CenterOf
    volumes, coms = np.array([float(s.volume) for s in solids]), np.array([tuple(s.center(CenterOf.MASS)) for s in solids], float)
    com = volumes @ coms / volumes.sum()
    inertia = sum(np.array(s.matrix_of_inertia, float) + v * (q @ q * np.eye(3) - np.outer(q, q)) for s, v, q in zip(solids, volumes, coms - com))
    spread, ways = np.linalg.eigh((np.trace(inertia) / 2 * np.eye(3) - inertia) / volumes.sum())
    return com, np.sqrt(np.maximum(spread, 0.0)).tolist(), np.stack([w * np.sign(w[np.abs(w) > 1e-6][0]) for w in ways.T], axis=1)     # or rounding picks the sign


def _held_face(held, part_com):
    """How a held object may be pressed: (the outward normals of the sides a hand may press, why its shape does not say
    which one people look at or None where it does, its centre of mass). A flat object is pressed on its broad face, the
    one that points away from the part. An object as thick as it is wide, a roll, a cup or a cube, has none: which way
    its moments name is rounding, another each time it is spun. So every side it may be is given, more of them the less
    flat it is, so that a shade more or less changes little: its broad face alone, then ever further round it, then all
    round a roll, by the degree, and all over a cube or a ball. Not where the part's centre lies beyond that side, nor
    where a press would mostly lift it."""
    import trimesh
    com, (thin, wide, long), axes = _spread(held.solids())
    # What leaning toward its wide and its long way costs, 1 in all being allowed: nothing where that is as thin as its thin
    # way, so that it is no matter which of two alike comes first; 1 at ROUND; and no end of it from BROAD down.
    cost = [(ROUND ** 2 - BROAD ** 2) / (1 - ROUND ** 2) * (1 - (thin / w) ** 2) / max((thin / w) ** 2 - BROAD ** 2, 1e-12) for w in (wide, long)]
    flat = thin <= BROAD * wide
    # The ways to try are set out from the world and from axes that are its own, never from one that rounding picks.
    turn, (e1, e2) = np.radians(np.arange(360.0))[:, None], _across(axes[:, 2])
    ways = np.concatenate([[axes[:, 0], -axes[:, 0]]] * (cost[0] > 1) + [np.cos(turn) * e1 + np.sin(turn) * e2] * (not flat and wide < 0.97 * long) +
                          [trimesh.creation.icosphere(subdivisions=4).vertices] * (thin > BROAD * long))
    ways = ways[(ways @ axes[:, 1:]) ** 2 @ cost <= 1 + 1e-6]
    open_ = ways[ways @ (part_com - com) < math.sqrt(3) * thin * (1 - 1e-6)]
    ways = open_ if len(open_) else ways
    unsure = f'it is {thin / wide:.2f} times as thick as it is wide, so no side of it is its face' if not flat else 'the middle of the part lies between its front and its back' if len(ways) > 1 else None
    return ways[ways[:, 2] >= min(-LIFTS, float(ways[:, 2].max())) - 1e-9], unsure, com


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
    from geometry import _Proximity
    pts_a, pts_b = a['local_pts'], b['local_pts']
    mesh_a, mesh_b = a['local_mesh'], b['local_mesh']
    if not len(pts_a) or not len(pts_b):
        return True
    tol = max(0.5, 0.03 * max(a['size'], b['size'], 1.0))
    sign = np.diag([-1.0, 1.0, 1.0]) if mirror else np.eye(3)
    coarse_b = pts_b[::max(1, len(pts_b) // 48)]

    near_a, near_b = _Proximity(mesh_a), _Proximity(mesh_b)

    def full_err(R):
        M = R @ sign
        d1 = near_a.distances(pts_b @ M.T)
        d2 = near_b.distances(pts_a @ M)
        return max(float(d1.max()), float(d2.max()))

    def coarse_err(R):
        M = R @ sign
        return near_a.maximum(coarse_b @ M.T)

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
    from geometry import fast_max_distance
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
                depth = max(depth, fast_max_distance(part_mesh, pts))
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
        if abs(gap - TOUCH_MM) > a['mesh'].metadata['off'] + b['mesh'].metadata['off']:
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


def _gaps(body, under, square):
    """Where a body may come to bear on another within TOUCH_MM, and how far it has to go: points on the other's faces,
    the way each pushes back, and the air between it and the body's own face over it, for faces turned to each other
    (square: the least cosine between them; a bore's rim is no end stop). Each flat face of the body is measured by
    itself: together, the edge of a step in its underside (a foot, a ridge) would be lost between its neighbours."""
    from types import SimpleNamespace
    found = []
    lo, hi = under['mesh'].bounds
    for tri, zero, normal, least, most in zip(*_facets(body['mesh'])):
        p = None if (least > hi + TOUCH_MM).any() or (most < lo - TOUCH_MM).any() else \
            _patch([SimpleNamespace(triangles=tri, face_normals=np.tile(normal, (len(tri), 1)))], under['mesh'], TOUCH_MM)
        turned = p is not None and p['normals'] @ normal > square
        if p is not None and turned.any():
            push = -np.repeat(p['normals'][turned], 3, axis=0)
            at = p['tri'][turned].reshape(-1, 3)
            found.append(np.unique(np.column_stack([at, push, (zero - at) @ normal / (push @ normal)]), axis=0))
    found = np.concatenate(found) if found else np.empty((0, 7))
    return found[:, :3], found[:, 3:6], found[:, 6]


def _settles(sites, com, lift=False):
    """How a body comes to rest among others, {number: _gaps()}: how far its weight falls until pushes square to their
    faces balance it, sinking and tilting as a rigid body does, and where it then meets each. None where none can. Along
    a slope, friction helps where it is pushed, in all no more than its weight gives; no squeeze is assumed, so two walls
    beside a body hold nothing up. With lift, as if none could hold it down."""
    from scipy.optimize import linprog
    if not sum(len(gaps) for _, _, gaps in sites.values()):
        return None
    at, push, gaps = (np.concatenate(some) for some in zip(*sites.values()))
    owner = np.repeat(list(sites), [len(some[2]) for some in sites.values()])
    # Every push by itself, then with friction toward each of eight sides.
    ways = [np.zeros(3)] + [FRICTION * np.array([math.cos(k * math.pi / 4), math.sin(k * math.pi / 4), 0]) for k in range(8)]
    force = np.concatenate([push + way for way in ways])
    most = [np.repeat([0.0] + [1.0] * 8, len(gaps))] + [np.tile(-push[:, 2] * (owner == i), 9) for i in (sites if lift else ())]
    # The pushes that balance the weight over the least gaps in all are those of the faces it reaches first (the dual of
    # letting it fall). What is left of the air at any other is its reduced cost.
    fit = linprog(np.tile(gaps, 9), A_ub=np.array(most), b_ub=[1] + [0] * (len(most) - 1), b_eq=[0, 0, 1, 0, 0, 0],
                  A_eq=np.vstack([force.T, np.cross(np.tile(at - com, (9, 1)), force).T]), method='highs')
    if not fit.success:
        return None
    met = fit.lower.marginals[:len(gaps)] <= LEVEL_MM
    return float(fit.fun), {i: at[met & (owner == i), :2] for i in np.unique(owner[met]).tolist()}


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
    Bought hardware bears a piece in the same way, and other hardware and held bodies sit on it as they would on a piece.
    A structure is what such contacts tie together. Two pieces that each stand on a mount and only lie side by side, or
    one above the other on a wall, are two: only a piece between another and the mount carries that one to it. So are the
    pieces that hold a body up and one that only touches it, at its side or from above: neither lends the other its tape
    or its footprint. Only what bears a body, under it or closely round it, shares it. Where nothing does and pieces of
    several structures touch it, nothing shows which of them has it: it is in each of those, with what hangs on it, and
    in doubt there. The pairs in one print as one piece."""
    n, bodies = len(pieces), pieces + held
    touching, bought = [set() for _ in bodies], [b.get('kind') == 'hardware' for b in bodies]
    for i in range(len(bodies)):
        for j in range(i + 1, len(bodies)):
            if (i < n or bought[i] or bought[j]) and _touch(bodies[i], bodies[j]):     # a sleeve on its screw, a phone on a magnet
                touching[i].add(j); touching[j].add(i)
    faces, bears = {}, {}

    def lies(j, i, reach=TOUCH_MM):
        if (j, i, reach) not in faces:
            faces[j, i, reach] = _lies(bodies[j], bodies[i], reach)
        return faces[j, i, reach]

    def how(i, j):
        """How body i carries j by itself: 'rests' where j lies on top of it, 'grips' where one fits closely round the other."""
        if (i, j) not in bears:
            p = lies(j, i)
            bears[i, j] = None if p is None else 'rests' if p['areas'][p['normals'][:, 2] < -0.5].sum() >= FACE_MM2 else \
                'grips' if _grips(p) and _grips(lies(j, i, PATCH_MM)) else None
        return bears[i, j]
    joined = lambda i, j: (min(i, j), max(i, j)) in one or lies(max(i, j), min(i, j)) is not None

    unsupported, loose, levered = set(), set(), {}

    def under(j, able):
        """The bodies that hold j up from below, of those it touches. On those open above it settles: it bears on what its
        own underside comes down on first, tilting where that is not under its centre of mass, however high each of them
        is. Where one closes round it (a bore), it bears on what reaches it, if that is under its centre of mass."""
        from shapely.geometry import MultiPoint, Point
        rests = sorted(i for i in able if how(i, j) == 'rests')
        if len(rests) < 2:
            return rests
        com = bodies[j]['com']

        def holds(points):
            return len(points) > 0 and MultiPoint(points).convex_hull.buffer(1e-6).contains(Point(*com[:2]))

        def share(sites):
            """Of the bodies that hold it together, the only one that does alone: one beside that is no counterweight."""
            alone = [i for i, points in sites.items() if holds(points)]
            return alone if len(alone) == 1 else sorted(sites)
        if not any(p['areas'][p['normals'][:, 2] > 0.5].sum() >= FACE_MM2 for p in (lies(j, i) for i in rests)):
            tops = {i: tuple(some[found[1][:, 2] > 0.5] for some in found) for i in rests for found in [_gaps(bodies[j], bodies[i], 0.5)]}
            rest = _settles(tops, com)
            if rest is not None:
                return share(rest[1])
        else:
            sites = {}
            for i in rests:
                p = lies(j, i, PATCH_MM)
                up = None if p is None else p['normals'][:, 2] < -0.5
                if up is not None and p['areas'][up].sum() >= FACE_MM2:
                    sites[i] = p['tri'][up][:, :, :2].reshape(-1, 2)
            if sites and holds(np.concatenate(list(sites.values()))):
                return share(sites)
        return captured(j, able, rests)

    def captured(j, able, rests):
        """The bodies that hold j where nothing it is drawn lying on is under its centre of mass: a pin, a spring or a
        tube with air all round it, in a bore or over a sleeve, or a load that leans. It settles in that air. Those it
        would fall further without bear it. Where others would catch it as soon, within what counts as contact, nothing
        shows which has it; and where one has to hold it down, the others carry more than its weight."""
        if any(how(i, j) == 'grips' for i in able):
            return []                               # what fits closely round it holds it
        com, sites = bodies[j]['com'], {i: _gaps(bodies[j], bodies[i], 0.85) for i in sorted(able)}
        sites = {i: (at, push, np.maximum(gaps, BORE_MM)) for i, (at, push, gaps) in sites.items()}
        rest = _settles(sites, com)
        if rest is None:
            unsupported.add(j)
            return []
        loose.add(j)
        caught = lambda some, by, lift=False: (r := _settles({i: sites[i] for i in some}, com, lift)) is not None and r[0] <= rest[0] + by
        if not caught(sites, LEVEL_MM, True):
            levered[j] = set(rest[1])
            return []
        needed = [i for i in sites if not caught([k for k in sites if k != i], PATCH_MM)]
        return needed if set(needed) <= set(rests) and caught(needed, PATCH_MM, True) else []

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
    # One piece holding a load down puts more than its weight on another: that is no question of which of the two has it.
    unsupported |= {j for j, by in levered.items() if not by <= together(j, set(doubt) - {j})}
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
    leans = [(j, min(touching[j] & carried)) for j in range(n, len(bodies)) if bought[j] and j in carried - set(standing) and not any(how(i, j) for i in touching[j] & carried)]
    return {'touching': touching, 'carried': carried, 'structures': structures, 'doubts': doubts, 'unsupported': unsupported, 'loose': loose - unsupported, 'joints': joints, 'beside': beside, 'gripped': gripped, 'leans': leans}


def _exact(solid, bodies=()):
    """A solid's mass properties and exact points on its surface: its corners, and points along every edge. Whatever sets
    two solids of one volume apart, a recess or a dot however small, has edges. With the bodies it was fused from, also
    the same of each of them, and all their faces (made_of): where one material ends and the next begins."""
    from build123d import CenterOf, Compound
    vals, vecs = np.linalg.eigh(np.array(solid.matrix_of_inertia, float))
    corners = np.array([tuple(v) for v in solid.vertices()], float).reshape(-1, 3)
    along = np.array([tuple(e.position_at(t)) for e in solid.edges() for t in (0.25, 0.5, 0.75)], float).reshape(-1, 3)
    out = {'solid': solid, 'volume': float(solid.volume), 'area': float(solid.area), 'moments': vals, 'axes': vecs,
           'com': np.array(list(solid.center(CenterOf.MASS)), float), 'corners': corners, 'points': np.concatenate([corners, along])}
    out['made_of'] = out
    if len(bodies) > 1:
        within = [_exact(b) for b in bodies]
        out['corners'] = np.unique(np.concatenate([corners] + [w['corners'] for w in within]).round(5), axis=0)
        out['made_of'] = {'solid': Compound(list(bodies))}
        out['bodies'] = within
    return out


def _fine(body):
    if 'mesh' not in body:
        body['mesh'] = _mesh(body['solid'], 0.02, 0.1)
    return body['mesh']


def _closed(body):
    """A body's fine mesh for boolean work, or None where it does not close."""
    if 'closed' not in body:
        body['closed'] = _manifold(_fine(body))
    return body['closed']


def _on_surface(points, body):
    """Whether every one of the points lies on a body's surface, within EXACT_MM: screened on a fine mesh, whose facets
    may stand a few hundredths off a curved face, and measured on the exact faces where the screen cannot say."""
    from geometry import _Proximity
    from build123d import Compound, Vertex
    if 'proximity' not in body:
        body['proximity'] = _Proximity(_fine(body))
    near = body['proximity']
    unsure = points[near.outside(points, EXACT_MM)]
    if len(unsure) > 500 or near.outside(unsure, EXACT_MM + _fine(body).metadata['off']).any():
        return False
    if not len(unsure):
        return True
    # Keep the same face compound loaded in OCCT for all the vertex distances.
    # A solid would return zero for an interior point.
    skin = Compound(body['solid'].faces())
    return all(d <= EXACT_MM for d in skin.distances(*(Vertex(*q) for q in unsure)))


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
    where it was, along the surfaces of those b is made of or as cuts of them, each of them once."""
    if not _matching_properties(a, b):
        return False
    failed = []
    for turn in _turns(a, b, mirror):
        if any(np.abs(turn - other).max() < 1e-5 for other in failed):      # the corners of a regular shape give one turn many times
            continue
        failed.append(turn)
        if _lays(a, b, turn):
            return True
    return False


def _lays(a, b, turn):
    """Whether one turn about the centre of mass does."""
    lay = lambda points: (points - a['com']) @ turn.T + b['com']
    lies = lambda pairs: all(_on_surface(q[::len(q) // 12 + 1], c) for q, c in pairs) and all(_on_surface(q, c) for q, c in pairs)
    if not lies([(lay(a['points']), b), ((b['points'] - b['com']) @ turn + a['com'], a)]):
        return False
    return _once(a, b, turn, [not lies([(lay(q), b['made_of'])]) for q in (x['points'] for x in a.get('bodies', []))])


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


def _elsewhere(bodies, shown, parts, printed, channels, within, made, mirror):
    """Whether use() shows an insert in another place than it prints in, at the other end of a bar or on the far face of a
    plate: where a part of one filament is out of sight, fused into a body of several, a body outside that filament that
    has its shape, or touching ones that have it together. shown are the bodies and printed the parts, as they are laid."""
    near = lambda i, j: shown[i]['closed'].min_gap(shown[j]['closed'], 0.2) < 0.1
    for number in sorted(set(channels)):
        mine = [k for k, its in enumerate(channels) if its == number]
        own = [within([x], [printed[k] for k in mine]) for x in shown]
        hidden = [k for k in mine if not within([printed[k]], [x for x, its in zip(shown, own) if its])]
        others = {i: bodies[i]['volume'] for i, its in enumerate(own) if not its and not made([shown[i]], printed)}
        most = sum(others.values()) + _slack(sum(others.values()))
        if not hidden or most < min(parts[k]['volume'] for k in mine):       # nothing shown could be one of them
            continue
        shapes = [parts[k] for k in hidden]
        if len(mine) > 1:                       # an insert of several parts may be shown elsewhere as one body
            shapes += [_exact(s) for s in parts[mine[0]]['solid'].fuse(*(parts[k]['solid'] for k in mine[1:])).solids()]
        for shape in shapes:
            volume, seen, fused, todo = shape['volume'], set(), 0, [frozenset([i]) for i in others]
            slack = _slack(volume)
            while todo and most >= volume:
                group = todo.pop()
                weighs = sum(others[i] for i in group)
                if group in seen or weighs > volume + slack:
                    continue
                seen.add(group)
                if len(seen) > GROUPS or fused > FUSED:
                    return True                 # too many to tell: use() has to show the parts themselves
                if weighs < volume - slack:
                    todo += [group | {j} for j in others if j not in group and any(near(i, j) for i in group)]
                elif not made([shown[i] for i in group], printed):
                    some, fused = [bodies[i]['solid'] for i in sorted(group)], fused + 1
                    one = list(some[0].fuse(*some[1:]).solids()) if len(some) > 1 else some
                    if len(one) == 1 and _same_solid(_exact(one[0]), shape, mirror):
                        return True
    return False


def _once(a, b, turn, off):
    """Whether the bodies solid a was fused from, laid on b, are each accounted for by parts of b of their own. Bodies
    that share no place fill a exactly once. Where they overlap, the parts must too: every body is a part, or several
    fused, or one of the cuts left over from the rest; one more body in the overlap of two parts is one too many. Every
    place answers for itself: a sum over a whole body, or a share of it, has room for a dot shown twice. off says of
    each body whether its edges leave the surfaces of b's parts."""
    import manifold3d as mf
    bodies, parts, two = a.get('bodies', []), b.get('bodies') or [b], 'filaments' in a      # two: both are printed pieces
    if not bodies:
        return True
    if two and any(off):
        return False
    channels, mirror = b.get('filaments') or [1] * len(parts), np.linalg.det(turn) < 0
    there, back = lambda q: turn @ (q - a['com']) + b['com'], lambda q: (q - b['com']) @ turn + a['com']
    holds = lambda x, q: x['solid'].is_inside(tuple(q))

    def astray(x, y, stock):
        """Whether body x is a copy of part y outside the parts of y's filament (stock), and y is fused into something larger."""
        if not _same_solid(x, y, mirror) or not holds(x, x['com']) or any(holds(z, there(x['com'])) for z in stock):
            return False
        hosts = [z['volume'] for z in bodies if holds(z, back(y['com']))]
        return holds(y, y['com']) and bool(hosts) and min(hosts) > sum(z['volume'] for z in stock) + _slack(min(hosts))
    # A wrong turn leaves an insert that was fused out of sight in another material: points tell long before meshes do.
    if any(astray(x, y, [z for z, its in zip(parts, channels) if its == number]) for x, away in zip(bodies, off) if away for y, number in zip(parts, channels)):
        return False
    apart = sum(x['volume'] for x in bodies) <= a['volume'] + _slack(a['volume'])      # but for what that slack may hide
    if any(_closed(x) is None for x in bodies):
        return len(set(channels)) <= 1 and not any(off) and apart and all(_overlap(x['solid'], y['solid'])[0] <= EXACT_MM3 for k, x in enumerate(bodies) for y in bodies[:k])
    move = np.column_stack([turn, b['com'] - turn @ a['com']])
    lay = lambda x: {'closed': _closed(x).transform(move), 'holds': lambda q: holds(x, back(q))}
    stay = lambda x: {'closed': _closed(x), 'holds': lambda q: holds(x, q)}
    join = lambda some: mf.Manifold.batch_boolean([x['closed'] for x in some], mf.OpType.Add)

    # The meshes say where to look; the exact solids decide, for two meshes of one curved face may stand further apart
    # than a layer is thick.
    def over(rest, some, others):
        """Whether some bodies fill a place in the rest more often than others do."""
        times = lambda x, q: sum(y['holds'](q) for y in x)
        return any(times(some, q) > times(others, q) for q in _deep(rest))

    known = {}

    def within(some, others):
        """Whether the others fill every place that some bodies fill. An answer is kept with the bodies it is about."""
        key = tuple(map(id, some)), tuple(map(id, others))
        if key not in known:
            known[key] = fills(some, others), some, others
        return known[key][0]

    def fills(some, others):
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
    # A body inside one material whose edges keep to the parts' surfaces is a split of that material. One that crosses a
    # material boundary hides it, and one with edges elsewhere may be a moved insert or have the recess for one: such a body
    # has to be made of complete printed parts, or be a plain cut of them. Rim samples alone miss a moved insert flush with
    # two existing layer planes.
    if len(set(channels)) > 1 or any(off):
        if any(_closed(x) is None for x in parts):
            return False
        printed = [stay(x) for x in parts]

        def made(some, of):
            """Whether bodies together are whole ones of these parts."""
            entire = [y for y in of if within([y], some)]
            return bool(entire) and within(some, entire)

        def cut(x):
            """Whether a body is all there is of the parts inside its own convex hull, as a slab, a half or a core is. What
            has a recess for an insert is not, whatever fills the recess and however that is split or fused."""
            hull = x['closed'].hull()
            trimmed = [{'closed': y['closed'] ^ hull, 'holds': y['holds']} for y in printed]
            return made([x], [y for y in trimmed if y['closed'].volume() > EXACT_MM3])
        stock = [[y for y, number in zip(printed, channels) if number == channel] for channel in sorted(set(channels))]
        cuts = [x for x, away in zip(shown, off) if away or not (any(within([x], group) for group in stock) or made([x], printed))]
        if cuts and (two or not all(cut(x) for x in cuts) or _elsewhere(bodies, shown, parts, printed, channels, within, made, mirror)):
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


def _filament(said):
    """A filament's type as FILAMENT lists it, preserving exact graded TPU densities (e.g. TPU 90A -> tpu-90a at 1.24,
    TPU 95A HF -> tpu-95a-hf at 1.22, TPU for AMS / 68D -> tpu-ams / tpu-68d at 1.26), or None if unknown."""
    key = re.sub(r'[\s_-]+', '-', str(said).strip().lower()).strip('-')
    if key == 'nylon':
        return 'pa'
    if key in FILAMENT:
        return key
    compact = key.replace('-', '')
    tpu_aliases = (
        ('tpu-for-ams', 'tpu-ams'),
        ('bambu-tpu-for-ams', 'tpu-ams'),
        ('tpu-ams', 'tpu-ams'),
        ('tpuams', 'tpu-ams'),
        ('tpu-68d', 'tpu-68d'),
        ('tpu68d', 'tpu-68d'),
        ('bambu-tpu-68d', 'tpu-68d'),
        ('tpu-95a-hf', 'tpu-95a-hf'),
        ('tpu95ahf', 'tpu-95a-hf'),
        ('bambu-tpu-95a-hf', 'tpu-95a-hf'),
        ('tpu-95a', 'tpu-95a'),
        ('tpu95a', 'tpu-95a'),
        ('bambu-tpu-95a', 'tpu-95a'),
        ('tpu-90a', 'tpu-90a'),
        ('tpu90a', 'tpu-90a'),
        ('bambu-tpu-90a', 'tpu-90a'),
        ('tpu-85a', 'tpu-85a'),
        ('tpu85a', 'tpu-85a'),
        ('bambu-tpu-85a', 'tpu-85a'),
        ('tpu-75a', 'tpu-75a'),
        ('tpu75a', 'tpu-75a'),
        ('bambu-tpu-75a', 'tpu-75a'),
    )
    for alias, canonical in tpu_aliases:
        if key == alias or compact == alias.replace('-', ''):
            return canonical
    if re.fullmatch(r'(?:bambu-)?tpu-?\d\d[ad]', key):
        return 'tpu'
    return None


def _material_matches(stated, project_keys):
    """Whether PURPOSE's stated filament matches any filament printed by the project (generic TPU matches graded TPUs;
    TPU for AMS and TPU 68D are equivalent 68D grades)."""
    if stated in project_keys:
        return True
    if stated == 'tpu':
        return any(k == 'tpu' or (isinstance(k, str) and k.startswith('tpu-')) for k in project_keys)
    if stated in ('tpu-ams', 'tpu-68d'):
        return bool({'tpu-ams', 'tpu-68d'} & set(project_keys))
    return False


def _materials(project):
    """What a 3MF project prints in: {filament: (its material as the design says it, its type or None)} for the filaments
    its parts use, or None for an older project, which does not say. One that says it wrong has no material at all."""
    manifest = _read_project_manifest(project)
    said = manifest.get('materials')
    if said is None or not manifest.get('objects'):
        return None
    used = sorted({p['filament'] for o in manifest['objects'] for p in o['parts']})
    fine = isinstance(said, list) and len(said) == used[-1] and all(isinstance(m, str) and m.strip() for m in said)
    return {f: (said[f - 1].strip()[:64], _filament(said[f - 1])) if fine else (None, None) for f in used}


def _reconcile_parts_with_model(manifest, parts_step, built, sources, run):
    """Verify parts.step matches the combined model.step (built) B-rep so substituting both parts.step and part STLs
    (or splitting a solid by a thin gap) cannot pass verification while model.step stays unchanged."""
    objects = manifest.get('objects')
    if not isinstance(objects, list) or built is None or parts_step is None:
        return None
    if len(built.children) != len(objects) or len(parts_step) != sum(len(o.get('parts', [])) for o in objects):
        return 'parts.step does not match the object and part counts in model.step'
    for obj, obj_body in zip(objects, built.children):
        obj_name = obj.get('name') or 'object'
        part_shapes = []
        for p in obj.get('parts', []):
            idx = p.get('stl')
            if type(idx) is not int or idx < 0 or idx >= len(parts_step):
                return f'parts.step is missing part {idx} of {obj_name}'
            part_shapes.append(parts_step[idx])
        if not part_shapes:
            return f'{obj_name} has no parts in parts.step'
        obj_solids = _solids(obj_body)
        part_solids = [s for ps in part_shapes for s in _solids(ps)]
        if not obj_solids or not part_solids:
            return f'{obj_name} has no solids in model.step or parts.step'
        # Overall bounding box of the object's parts must match the object in model.step.
        ob = run.bounds(obj_body)
        o_min, o_max = np.array(tuple(ob.min), float), np.array(tuple(ob.max), float)
        p_bbs = [run.bounds(ps) for ps in part_shapes]
        p_min = np.min([tuple(bb.min) for bb in p_bbs], axis=0)
        p_max = np.max([tuple(bb.max) for bb in p_bbs], axis=0)
        if float(np.max(np.abs(p_min - o_min))) > 0.2 or float(np.max(np.abs(p_max - o_max))) > 0.2:
            return f'parts.step bounds for {obj_name} do not match model.step'
        o_vol = sum(float(s.volume) for s in obj_solids)
        p_sum_vol = sum(float(s.volume) for s in part_solids)
        if p_sum_vol + max(1e-2, 1e-4 * o_vol) < o_vol:
            return f'parts.step volume for {obj_name} is smaller than model.step'
        # Re-fuse parts.step with OCCT (matching how project3mf.py builds model.step) and require exact 1-to-1
        # connected-solid, volume, and surface equivalence so splitting a solid by a thin gap or substituting geometry fails.
        p_fused = _solids(part_solids[0].fuse(*part_solids[1:])) if len(part_solids) > 1 else part_solids
        o_fused = _solids(obj_solids[0].fuse(*obj_solids[1:])) if len(obj_solids) > 1 else obj_solids
        if len(p_fused) != len(o_fused):
            return f'parts.step for {obj_name} has {len(p_fused)} connected solid(s), expected {len(o_fused)} from model.step'
        remaining = [_exact(s) for s in o_fused]
        for ps in p_fused:
            ex_p = _exact(ps)
            pv = float(ex_p['solid'].volume)
            matched = None
            for idx_o, ex_o in enumerate(remaining):
                ov = float(ex_o['solid'].volume)
                if (abs(pv - ov) <= max(1e-2, 1e-4 * ov)
                        # No rotation search is needed for coincident, single fused solids.
                        and _matching_properties(ex_p, ex_o)
                        and (np.array_equal(ex_p['com'], ex_o['com']) or _same_solid(ex_p, ex_o))
                        and _on_surface(ex_p['points'], ex_o)
                        and _on_surface(ex_o['points'], ex_p)):
                    matched = idx_o
                    break
            if matched is None:
                return f'parts.step geometry for {obj_name} does not match model.step'
            remaining.pop(matched)
            # A single, unfused part is exactly the same parts.step solid used
            # below for the STL checks. Retain its edge samples and fine mesh.
            if len(part_shapes) == len(part_solids) == 1:
                sources[idx] = ex_p
    return None


def _verify_project_part_stls(base, parts_step=None, built=None, run=None):
    """Hash every printable part STL referenced by <base>.project.json (symlink-free, bounded), reconcile parts.step
    against model.step (built), and verify each exported part STL is a watertight, consistently wound, manifold,
    positive-volume mesh matching its B-rep solid so mutations in use() invalidate design evidence."""
    import manifold3d as mf
    import trimesh
    manifest = _read_project_manifest(base)
    root = Path(base).parent
    parts_dir = _safe_path(Path(str(base) + '.parts'), root)
    if not parts_dir.is_dir():
        return {}, 'the project parts directory is missing'
    if parts_step is None and isinstance(manifest.get('objects'), list):
        parts_step_file = parts_dir / 'parts.step'
        if os.path.lexists(parts_step_file):
            from build123d import import_step
            parts_step = import_step(str(_safe_path(parts_step_file, root))).children
    sources = {}
    run = run or _Inspection()
    if built is not None and isinstance(manifest.get('objects'), list):
        if parts_step is None:
            return {}, 'parts.step is missing for this solid 3MF project'
        reconcile_err = _reconcile_parts_with_model(manifest, parts_step, built, sources, run)
        if reconcile_err:
            return {}, reconcile_err
    entries = []
    if isinstance(manifest.get('objects'), list):
        for obj in manifest['objects']:
            for p in obj.get('parts', []):
                entries.append((p['stl'], p.get('name') or obj.get('name') or f'part {p["stl"]}'))
    elif isinstance(manifest.get('edits'), list):
        for e in manifest['edits']:
            if 'stl' in e:
                entries.append((e['stl'], e.get('name') or f'edit {e["stl"]}'))
    hashes, seen = {}, set()
    for idx, label in entries:
        if type(idx) is not int or idx < 0:
            return {}, f'invalid part STL index for {label}'
        fname = f'{idx}.stl'
        if fname in seen:
            continue
        seen.add(fname)
        stl_path = parts_dir / fname
        try:
            raw = _read_bounded_bytes(stl_path, root, MAX_PART_STL_BYTES)
        except Exception as e:
            return {}, f'{fname} ({label}) could not be read safely: {e}'
        hashes[fname] = hashlib.sha256(raw).hexdigest()
        if parts_step is not None:
            if idx >= len(parts_step):
                return {}, f'{fname} ({label}) has no matching B-rep in parts.step'
            try:
                mesh = trimesh.load(io.BytesIO(raw), file_type='stl', force='mesh', process=False)
                pts = np.asarray(mesh.triangles, dtype=float).reshape(-1, 3)
                if not len(pts) or not np.isfinite(pts).all():
                    return {}, f'{fname} ({label}) has no finite triangles'
                verts, inv = np.unique(pts, axis=0, return_inverse=True)
                clean = trimesh.Trimesh(verts, inv.reshape(-1, 3), process=False)
                if not clean.is_winding_consistent:
                    return {}, f'{fname} ({label}) mesh winding is not consistent'
                mm = mf.Manifold(mf.Mesh(np.asarray(clean.vertices, dtype=np.float32), np.asarray(clean.faces, dtype=np.uint32)))
                if mm.status() != mf.Error.NoError:
                    return {}, f'{fname} ({label}) mesh is not a closed watertight manifold ({mm.status().name})'
                if mm.is_empty() or float(mm.volume()) <= 0 or float(clean.volume) <= 0:
                    return {}, f'{fname} ({label}) mesh does not have positive volume'
                solids = _solids(parts_step[idx])
                if not solids:
                    return {}, f'{fname} ({label}) has no solid in parts.step'
                expected_solids = _solids(solids[0].fuse(*solids[1:])) if len(solids) > 1 else solids
                stl_comps = mm.decompose()
                pos_comps = sum(1 for c in stl_comps if float(c.volume()) > 0)
                expected_shells = sum(len(s.shells()) for s in expected_solids)
                if pos_comps != len(expected_solids) or len(stl_comps) != expected_shells:
                    return {}, f'{fname} ({label}) has {pos_comps} connected mesh component(s) ({len(stl_comps)} shell(s)), expected {len(expected_solids)} solid(s) ({expected_shells} shell(s)) from build()'
                bb = run.bounds(parts_step[idx])
                s_bounds = np.array([tuple(bb.min), tuple(bb.max)], float)
                if float(np.max(np.abs(clean.bounds - s_bounds))) > 0.2:
                    return {}, f'{fname} ({label}) bounds do not match build()'
                s_vol = sum(float(s.volume) for s in solids)
                if abs(float(clean.volume) - s_vol) > max(0.2, 0.005 * s_vol):
                    return {}, f'{fname} ({label}) volume does not match build()'
                if len(solids) == 1:
                    src = sources.pop(idx, None) or _exact(solids[0])
                else:
                    src = {'solid': parts_step[idx], 'points': np.concatenate([_exact(s)['points'] for s in solids])}
                # Check vertices at EXACT_MM against the B-rep, face centres within curved chord tolerance (0.3 mm),
                # and exact B-rep corners/edge points against the STL within 0.15 mm.
                sample_v = verts if len(verts) <= 2000 else verts[np.linspace(0, len(verts) - 1, 2000, dtype=int)]
                if not _on_surface(sample_v, src):
                    return {}, f'{fname} ({label}) mesh surface does not match build()'
                centers = clean.triangles_center
                sample_c = centers if len(centers) <= 2000 else centers[np.linspace(0, len(centers) - 1, 2000, dtype=int)]
                from geometry import _Proximity
                if src['proximity'].outside(sample_c, 0.3).any():
                    return {}, f'{fname} ({label}) mesh face centres leave build() surface'
                if _Proximity(clean).outside(src['points'], 0.15).any():
                    return {}, f'{fname} ({label}) mesh misses part of build()'
            except Exception as e:
                return {}, f'{fname} ({label}) could not be verified against build(): {type(e).__name__}: {e}'[:250]
    return hashes, None


def _pieces(step, project, materials=None):
    """What a 3MF project prints: every separate solid of each object in build()'s STEP, with the names and the total
    volume of the parts it is made of (more than its own volume where they overlap), and what it weighs in its materials."""
    from build123d import import_step
    manifest = _read_project_manifest(project)
    objects = manifest['objects']
    parts_step_path = _safe_path(Path(str(project) + '.parts') / 'parts.step', Path(project).parent)
    parts = import_step(str(parts_step_path)).children      # by order: STEP gives copies of one shape one label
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
            if materials is not None:           # an older project does not say: PURPOSE's one material stands for all of it
                pieces[-1]['stock'] = _stock(pieces[-1], mine, materials)
    return pieces, parts


def _stock(piece, parts, materials):
    """What a printed piece is made of, by the filament each of its parts prints in: its materials, where each of them is
    in it, its mass, and how far its centre of mass lies from the centre of its volume; or why it cannot be weighed."""
    for _, _, filament in parts:
        said, key = materials[filament]
        if key is None:
            return {'wrong': (f'{piece["object"]} prints in filament {filament}, which is "{said}": the engine has no density for that' if said else
                              f'project_3mf(materials=...) does not name one material for each filament, so nothing says what {piece["object"]} is made of',
                              f'Name every filament\'s material by its type in project_3mf(materials=[...]), filament 1 first, as one of {", ".join(sorted(k.upper() for k in FILAMENT if k != "nylon"))}')}
    where = {}
    for _, solid, filament in parts:
        where.setdefault(materials[filament], []).append(solid)
    said = ' + '.join(dict.fromkeys(m for m, _ in where))
    kinds = {key: [s for (_, k), some in where.items() if k == key for s in some] for _, key in where}
    out = {'says': said, 'kinds': kinds, 'off': np.zeros(3), 'names': {}}
    for name, _, filament in parts:             # what a part's name says of the body that bears it
        out['names'].setdefault(_plain(name), set()).add(materials[filament][1])
    if len(kinds) == 1:
        return {**out, 'mass': piece['volume'] * FILAMENT[next(iter(kinds))] / 1000.0}
    fused = {key: list(some[0].fuse(*some[1:]).solids()) if len(some) > 1 else some for key, some in kinds.items()}
    volumes = {key: sum(float(s.volume) for s in some) for key, some in fused.items()}
    shared = sum(volumes.values()) - piece['volume']
    if abs(shared) > INSIDE_MM3 + 1e-3 * piece['volume']:       # the kernel's volume of a curved piece is good to a few parts in 10,000
        return {'wrong': (f'the parts of {piece["object"]} in {said} fill {shared:.0f} mm^3 of it twice, and nothing says which of them prints there',
                          f'Cut the parts of {piece["object"]} out of each other in build(), so that each place in it is one material')}
    mass = sum(FILAMENT[key] * v for key, v in volumes.items())
    centre = sum(FILAMENT[key] * float(s.volume) * _centre(s) for key, some in fused.items() for s in some) / mass
    return {**out, 'volumes': volumes, 'mass': mass / 1000.0, 'off': centre - piece['com']}


def _centre(solid):
    from build123d import CenterOf
    return np.array(list(solid.center(CenterOf.MASS)), float)


def _balance(shown, piece, labels):
    """The centre of mass in use() of a piece printed in several materials, or None where use() leaves open which end of
    it is which. It may lie there in every turn that lays the one on the other, less those that put a body where a part
    is cut elsewhere, or one labelled with a part's name (labels, one for each body it is shown by) in another material.
    One centre has to be left. No turn was missed where the three moments of inertia differ, or where two are alike and
    the centre lies on the third's axis, as a round foot's does; in a cube every body has to say what it is of."""
    import manifold3d as mf
    stock = piece['stock']
    if 2 * np.linalg.norm(stock['off']) <= BALANCE_MM:
        return shown['com']
    closed = lambda solid: _manifold(_fine({'solid': solid}))
    solids = [b['solid'] for b in shown.get('bodies') or [shown]]
    may = [stock['names'].get(label) if label != _plain(piece['object']) else None for label in labels]
    mine, where = [closed(s) for s in solids], {key: [closed(s) for s in some] for key, some in stock['kinds'].items()}
    if any(m is None for some in (mine, *where.values()) for m in some):
        return None
    within = lambda x, y: (x - y).volume() <= 0.01 * x.surface_area()       # but for a skin of the meshes' error
    parts = [m for some in where.values() for m in some]
    where = {key: mf.Manifold.batch_boolean(some, mf.OpType.Add) for key, some in where.items()}
    found = []                          # (centre, the one material of each body, or None)
    for turn in _turns(shown, piece, False):
        centre = shown['com'] + stock['off'] @ turn
        if any(np.linalg.norm(centre - c) <= BALANCE_MM for c, _ in found) or not _lays(shown, piece, turn):
            continue
        laid = [m.transform(np.column_stack([turn, piece['com'] - turn @ shown['com']])) for m in mine]
        of = [next((key for key, m in where.items() if within(x, m)), None) for x in laid]
        whole = lambda x: all(within(m, x) or (m ^ x).volume() <= 0.01 * m.surface_area() for m in parts)        # several parts, fused
        if all(some is None or key in some for key, some in zip(of, may)) and all(key is not None or whole(x) for key, x in zip(of, laid)):
            found.append((centre, of))
    if len(found) != 1:
        return None
    centre, of = found[0]
    apart = np.diff(shown['moments']) > 0.01 * shown['moments'][-1]       # by more than EXACT_MM or a curved piece's rounding makes of equal ones
    axis = shown['axes'][:, 0 if apart[0] else 2]
    if apart.any() and (apart.all() or np.linalg.norm(np.cross(axis, centre - shown['com'])) <= BALANCE_MM):
        return centre
    return centre if None not in of and all(some and len(some) == 1 for some in may) else None


def _named(found, places, made, pieces, kind_of, labels):
    """Which piece each set of bodies in use() is, where the project says what its filaments are: [(name, solid, what it
    weighs)]. Shape alone does not tell a PC block from the same block in TPU. Where the bodies could be shared out among
    the pieces in ways that put another material in any of them, their labels, an object's or a part's name, have to
    leave one; found, any way at all, will do where no material depends on it."""
    could = {}                          # a set of bodies: the pieces it has the shape of
    for bodies, k, _ in places:
        could.setdefault(bodies, []).extend(i for i, kind in enumerate(kind_of) if kind == k)
    names = [{_plain(q['object']), *(_plain(name) for name, _ in q['parts'])} for q in pieces]
    stock = [q['stock'] for q in pieces]

    def alike(p, q):
        """Whether two pieces of one shape weigh the same in the same place, in the same materials."""
        a, b = stock[p], stock[q]
        if 'wrong' in a or 'wrong' in b or a['kinds'].keys() != b['kinds'].keys() or abs(a['mass'] - b['mass']) > 1e-6 * b['mass']:
            return False
        return len(a['kinds']) == 1 or any(np.linalg.norm(turn @ a['off'] - b['off']) <= BALANCE_MM and _lays(pieces[p], pieces[q], turn) for turn in _turns(pieces[p], pieces[q], False))
    sort = []                           # the first piece that each one is like
    for i in range(len(pieces)):
        sort.append(next((k for k in range(i) if sort[k] == k and kind_of[k] == kind_of[i] and alike(k, i)), i))
    # What a set of bodies would be of: the material alone where it is one, so that dominoes may swap halves.
    of = lambda bodies, i: next(iter(stock[i]['kinds'])) if len(stock[i].get('kinds', ())) == 1 else (bodies, i)

    def bears(bodies, i):
        """Whether piece i has every name the bodies' labels take from the pieces they could be."""
        known = set().union(*(names[q] for q in could[bodies]))
        return all(labels[b] in names[i] for b in bodies if labels[b] in known)

    def match(way, strict):
        """The piece of its sort for each set of bodies in a way to share them out, by their labels; None if two claim one."""
        got = {}
        def give(n, seen):
            bodies, i = way[n]
            for q in (q for q in range(len(pieces)) if sort[q] == i and q not in seen and bears(bodies, q)):
                seen.add(q)
                if q not in got or give(got[q], seen):
                    got[q] = n
                    return True
            return False
        fits = [give(n, set()) for n in range(len(way))]
        if strict and not all(fits):
            return None
        out = {n: q for q, n in got.items()}
        for n, (_, i) in enumerate(way):
            if n not in out:
                out[n] = next(q for q in range(len(pieces)) if sort[q] == i and q not in out.values())
        return [out[n] for n in range(len(way))]

    def ways(strict):
        """The ways to share the bodies out among the sorts of piece, up to the first that puts another material in one of
        them; whether that is all of them."""
        want, tries, got, looks = {i: sort.count(i) for i in set(sort)}, [GROUPS], [], []

        def rest(free, way):
            tries[0] -= 1
            if tries[0] < 0 or len(got) > 1:
                return
            if not free:
                look = {b: of(bodies, i) for bodies, i in way for b in bodies}
                if look not in looks and (not strict or match(way, True)):
                    looks.append(look); got.append(way)
                return
            first = min(free)
            for bodies in (b for b in could if first in b and b <= free):
                for i in dict.fromkeys(sort[q] for q in could[bodies] if not strict or bears(bodies, q)):
                    if want[i]:
                        want[i] -= 1
                        rest(free - bodies, way + [(bodies, i)])
                        want[i] += 1
        rest(frozenset(range(len(labels))), [])
        return got, looks, tries[0] >= 0

    way, wrong = None, next((q['wrong'] for q in stock if 'wrong' in q), None)
    if wrong is None and len({key for q in stock for key in q['kinds']}) > 1:
        got, looks, all_seen = ways(False)
        if len(got) == 1 and all_seen:
            way = got[0]
        else:
            by_label, _, all_seen = ways(True)
            if len(by_label) == 1 and all_seen:
                way = by_label[0]
            else:
                unsure = {b for b in looks[0] if looks[0][b] != looks[-1][b]} if len(looks) > 1 else set(range(len(labels)))
                maybe = sorted({q for way in got for bodies, i in way if bodies & unsure for q in range(len(pieces)) if sort[q] == i})
                what = ', '.join(dict.fromkeys(f'{pieces[q]["object"]} ({stock[q]["says"]})' for q in maybe))[:300]
                wrong = (f'{what} have the same shape, and ' + ('the labels in use() do not say' if by_label or not all_seen else 'the labels in use() contradict each other about') + ' which body is which',
                         'Label each of these bodies in use() with the name its own object, or its part, has in build() and no other of them has')
    if way is None:
        way, left = [], {k: [i for i, kind in enumerate(kind_of) if kind == k] for k in set(kind_of)}
        for k, bodies in found:
            way.append((bodies, sort[left[k].pop(0)]))
    out = []
    for (bodies, _), i in zip(way, match(way, False)):
        shown, held = made[bodies], stock[i]
        if wrong is None:
            com = _balance(shown, pieces[i], [labels[b] for b in sorted(bodies)])
            held = {'says': held['says'], 'mass': held['mass'], 'com': com} if com is not None else {'wrong': (
                f'{pieces[i]["object"]} prints in {held["says"]}, and use() does not show where in it each of them is',
                f'Show {pieces[i]["object"]} in use() part by part, each body labelled with the name of its part in build()')}
        out.append((pieces[i]['object'], shown['solid'], held if wrong is None else {'wrong': wrong}, sorted(bodies)))
    return out


def _as_printed(part, pieces, run):
    """use()'s part bodies, [(label, solid)], as the pieces a 3MF project prints: ([(object, solid, what it weighs, or None
    where the project does not say what it prints in)], None), or (bodies, what is wrong). use() may show
    an object's parts one by one, some of them fused, or as one body, and separate objects may touch in it, so the
    bodies are sorted by what they make: a set of touching bodies that fuses into exactly one printed piece may be that
    piece, and every body and every piece must be taken once. Nothing is let through on a likeness: a second colour
    left out, slipped or shown twice is far smaller than SAME_SHAPE. What use() has fused has no inner boundary left to
    check: a flush second colour is held to its place only where use() shows it as a body."""
    solids = [s for _, s in part]
    kinds, kind_of = [], []                 # pieces that are the same solid are told apart by nothing
    for p in pieces:
        kind = next((k for k, q in enumerate(kinds) if abs(p['most'] - q['most']) <= _slack(q['most']) and _same_solid(p, q) and _same_solid(q, p)), len(kinds))
        kinds += [p] if kind == len(kinds) else []
        kind_of.append(kind)
    volume = [float(s.volume) for s in solids]
    weigh = lambda bodies: sum(volume[i] for i in bodies)
    fits = lambda bodies: [k for k, q in enumerate(kinds) if q['volume'] - _slack(q['volume']) <= weigh(bodies) <= q['most'] + _slack(q['volume'])]
    most = max(q['most'] + _slack(q['volume']) for q in kinds)
    boxes = [run.bounds(s, optimal=False) for s in solids]
    lo, hi = (np.array([tuple(getattr(box, end)) for box in boxes], float) for end in ('min', 'max'))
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
        """The sets that make up every piece and use every body, or None, and every set that makes a piece."""
        places = [(bodies, k, body['solid']) for bodies, body in made.items() if body is not None
                  for k in fits(bodies) if _same_solid(body, kinds[k]) or (mirror and _same_solid(body, kinds[k], True))]
        want, tries = [kind_of.count(k) for k in range(len(kinds))], [GROUPS]

        def rest(free):
            tries[0] -= 1
            if not free or tries[0] < 0:
                return None if any(want) or free else []
            first = min(free)
            for bodies, k, _ in places:
                if first in bodies and bodies <= free and want[k]:
                    want[k] -= 1
                    found = rest(free - bodies)
                    want[k] += 1
                    if found is not None:
                        return [(k, bodies)] + found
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
    if found is not None and 'stock' in pieces[0]:
        return _named(found, places, made, pieces, kind_of, [_plain(label) for label, _ in part]), None
    if found is not None:
        called = [[p['object'] for p, kind in zip(pieces, kind_of) if kind == k] for k in range(len(kinds))]
        return [(called[k].pop(0), made[bodies]['solid'], None, sorted(bodies)) for k, bodies in found], None
    whole = [('the part', solid, None, []) for solid in fuse(solids)]                    # one skin, so that no contact is measured twice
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
        same_as = next((n for n, (_, q) in enumerate(absent) if _same_solid(body, q)), None)
        if same_as is not None:
            del absent[same_as]; known += 1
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


def _first(sizes):
    """Where the largest is, the first of those equal to it but for rounding."""
    return int(np.flatnonzero(sizes >= sizes.max() - 1e-9 * (1.0 + abs(sizes.max())))[0])


def _unit(v):
    size = float(np.linalg.norm(v))
    return v / size if size > 1e-12 else None


def _across(n):
    """Two directions at right angles to n and to each other."""
    e1 = _unit(np.cross(n, [0, 0, 1.0]) if abs(n[2]) < 0.9 else np.cross(n, [1.0, 0, 0]))
    return e1, np.cross(n, e1)


class _Contact:
    """One group of contacts that carries a whole load: a force F (N) and its moment M (N mm) about the contact's centre.

    What a load does to it is linear in F and M at each place that matters: the tension at each corner of the tape, on
    both of its faces, and the push on each edge of a footprint. So the worst shock is solved, not sampled. A shock of
    j g comes from any direction, on top of gravity: over that ball of accelerations v @ a is at most v @ g + j |v|,
    along v. And a press on a flat screen is worst at one of its corners."""

    def __init__(self, g, kind, load):
        self.centre, self.area, self.kind = g['centroid'], g['area'], kind
        self.mass = sum(m for _, m, _ in load) / 1000.0                         # kg
        self.arm = sum(c * m for _, m, c in load) / sum(m for _, m, _ in load) - self.centre
        self.flat = float(np.linalg.norm(g['normal'])) >= FLAT
        if not self.flat or kind not in ('tape', 'rests'):
            self.kind = 'other'
            return
        from shapely.geometry import MultiPoint, Polygon
        n, e1, e2, x, y, ixx, iyy, ixy = _plane(g)
        self.n, self.reach, self.polar = n, float(np.sqrt(x * x + y * y).max()), max(ixx + iyy, 1e-9)
        self.hull = MultiPoint(list(zip(x.tolist(), y.tolist()))).convex_hull
        ring = np.array(self.hull.exterior.coords) if isinstance(self.hull, Polygon) else np.array(self.hull.coords)
        if kind == 'tape':
            # Linear stress over the pad, N / area + a x + b y, in balance with the moment, in kPa; positive in tension.
            det = ixy * ixy - iyy * ixx
            bend = np.linalg.solve([[ixy, iyy], [ixx, ixy]], [-e1, e2]) if abs(det) > 1e-9 else np.zeros((2, 3))
            m = ring[:, :2] @ bend * 1000.0
            self.of_m = np.concatenate([m for _ in g['bonds']])
            self.of_f = np.concatenate([np.tile(-n / self.area * 1000.0, (len(m), 1)) - bond * np.cross(m, n) for bond in g['bonds']])
        else:
            # How far inside each edge the load lands, times the push that lands there.
            turn = 1.0 if Polygon(ring).exterior.is_ccw else -1.0
            along = np.diff(ring, axis=0)
            size = np.linalg.norm(along, axis=1)
            along, corner = (along / size[:, None])[size > 1e-9], ring[:-1][size > 1e-9]
            inward = turn * np.stack([-along[:, 1], along[:, 0]], axis=1)
            self.of_m = inward[:, 1:] * e1 - inward[:, :1] * e2
            self.of_f = -(inward * corner).sum(axis=1)[:, None] * n
            self.e1, self.e2 = e1, e2

    def of_a(self):
        """What one m/s^2 of shock does at each of those places."""
        return self.mass * (self.of_f + np.cross(self.of_m, self.arm))

    def weigh(self, a):
        """The load of everything it carries under the acceleration a (m/s^2)."""
        return self.mass * a, np.cross(self.arm, self.mass * a)

    def press(self, F, M, at, push):
        """That load with a push (N) at a point too, or at each of many."""
        return F + push, M + np.cross(at - self.centre, push)

    def shear(self, F, M):
        """The tape's shear, in kPa: straight, and at most the twist's at its farthest corner."""
        across = F - np.outer(F @ self.n, self.n) if F.ndim > 1 else F - (F @ self.n) * self.n
        return (np.linalg.norm(across, axis=-1) / self.area + abs(M @ self.n) * self.reach / self.polar) * 1000.0

    def row(self, F, M):
        """What a load does to it, as reported."""
        out = {'force_n': round(float(np.linalg.norm(F)), 2), 'moment_nm': round(float(np.linalg.norm(M)) / 1000.0, 3)}
        if self.kind == 'tape':
            out.update(peak_tension_kpa=round(float(max((self.of_f @ F + self.of_m @ M).max(), 0.0)), 1), shear_kpa=round(float(self.shear(F, M)), 1))
        elif self.kind == 'rests':
            down = float(F @ self.n)                                            # the push on the surface: positive when resting
            if down <= 1e-9:
                out.update(lifts=True)
            else:
                from shapely.geometry import Point
                lands = Point(-float(M @ self.e2) / down, float(M @ self.e1) / down)
                inside = self.hull.buffer(1e-6).contains(lands)
                margin = self.hull.exterior.distance(lands) if hasattr(self.hull, 'exterior') else 0.0
                out.update(tips=not inside, tip_margin_mm=round(float(margin if inside else -margin), 1),
                           slides=bool(np.linalg.norm(F - down * self.n) > FRICTION * down + 1e-9))
        return out

    def worst_shocks(self, j):
        """The directions from which a shock of j g is hardest on it: (what it does there, direction)."""
        g, j = np.array([0, 0, -G]), j * G
        if self.kind == 'tape':
            each = self.of_a()
            size = np.linalg.norm(each, axis=1)
            tension = each @ g + j * size
            k = int(np.argmax(tension))
            # Shear: straight along t and the twist's share w, whichever way each goes; one angle to search.
            e1, e2 = _across(self.n)
            w = np.cross(self.n, self.arm) * self.reach / self.polar
            def along(angle):
                t = (np.cos(angle)[:, None] * e1 + np.sin(angle)[:, None] * e2) / self.area
                v = np.concatenate([t + w, t - w]) * self.mass * 1000.0
                return v, v @ g + j * np.linalg.norm(v, axis=1)
            angles = np.linspace(-math.pi, math.pi, 721)
            step = angles[1] - angles[0]
            for _ in range(3):
                v, shear = along(angles)
                i = int(np.argmax(shear))
                angles, step = np.linspace(angles[i % len(angles)] - step, angles[i % len(angles)] + step, 201), step / 100
            way = _unit(each[k] if tension[k] >= shear[i] else v[i])
            return [] if way is None else [('loads the tape most', way)]
        if self.kind == 'rests':
            n = self.n
            if g @ n <= j:
                return [('lifts it most', -n)]
            # The least margin t over an edge, where (e - t n) @ g = j |e - t n|: the smaller root of the square.
            e = self.of_f + np.cross(self.of_m, self.arm)
            A, B, C = (n @ g) ** 2 - j * j, (e @ g) * (n @ g) - j * j * (e @ n), (e @ g) ** 2 - j * j * (e * e).sum(axis=1)
            t = (B - np.sqrt(np.maximum(B * B - A * C, 0.0))) / A
            k = int(np.argmin(t))
            e1, _ = _across(n)
            side = _unit(g - (g @ n) * n)
            side = e1 if side is None else side
            tips = _unit(t[k] * n - e[k])
            return [('tips it most', side if tips is None else tips), ('slides it most', _unit(side - FRICTION * n))]
        return [('turns it most', way) for way in [_hardest_turn(self.arm, g)] if way is not None]

    def worst_presses(self, F, M, at, push):
        """Which of many presses, each a push at a point, is hardest on it: (what it does there, which)."""
        F, M = self.press(F, M, at, push)
        if self.kind == 'tape':
            tension = np.concatenate([(self.of_f @ F[k:k + 500].T + self.of_m @ M[k:k + 500].T).max(axis=0) for k in range(0, len(F), 500)])
            return [('loads the tape most', _first(np.maximum(tension, self.shear(F, M))))]
        if self.kind == 'rests':
            down = F @ self.n
            if down.min() <= 1e-9:
                return [('lifts it most', _first(-down))]
            margin = (self.of_f @ F.T + self.of_m @ M.T).min(axis=0) / down
            grip = FRICTION * down - np.linalg.norm(F - np.outer(down, self.n), axis=1)
            tips, slides = _first(-margin), _first(-grip)
            return [('tips it most', tips)] + ([('slides it most', slides)] if grip[slides] < grip[tips] - 1e-9 else [])
        return [('turns it most', _first(np.linalg.norm(M, axis=1)))]


def _hardest_turn(arm, g, axis=None):
    """The direction from which a shock turns a weight on an arm the most about the arm's root, or about an axis there."""
    if axis is not None:
        v = np.cross(axis, arm)
        return _unit(v if v @ g >= 0 else -v)
    line = _unit(arm)
    if line is None:
        return None
    way = _unit(g - (g @ line) * line)
    return _across(line)[0] if way is None else way


def _screen(plates, held):
    """The touch area use() shows on a held body: its outward normal, centre, area, the corners of its triangles with
    the way each faces, and the share of the held object's face it covers; or None and what is wrong with it."""
    import trimesh
    from shapely.geometry import MultiPoint
    m = trimesh.util.concatenate([_mesh(s, 0.1) for s in plates])
    _, (thin, wide, _), axes = _spread(plates)
    if thin >= ROUND * wide:
        return None, 'it is about as thick as it is wide, so nothing says which way it faces'
    n = axes[:, 0]
    body = held['mesh']
    off = float((np.asarray(m.center_mass) - held['com']) @ n)
    n, off = (n, off) if off >= 0 else (-n, -off)
    gap = min(float(s.distance_to(held['solid'])) for s in plates)
    if gap > TOUCH_MM:
        return None, f'it is {gap:.1f} mm from held:{held["name"]}'
    front = np.asarray(m.face_normals) @ n > 0.5
    tri, ways, areas = np.asarray(m.triangles)[front], np.asarray(m.face_normals)[front], np.asarray(m.area_faces)[front]
    if off < 0.25 * float(((body.vertices - held['com']) @ n).max()) or not len(tri):
        return None, f'it is not a plate on the front of held:{held["name"]}'
    first = np.argsort(-areas)[:60]
    under = np.array([any(s.is_inside(tuple(q)) for s in held['solid'].solids()) for q in (tri[first].mean(axis=1) + 0.1 * ways[first]).tolist()])
    if areas[first][under].sum() > 0.1 * areas[first].sum():
        return None, f'it is inside held:{held["name"]}, where nobody can touch it'
    e1, e2 = _across(n)
    seen = lambda q: MultiPoint(np.stack([q @ e1, q @ e2], axis=1)).convex_hull.area
    at, ways = tri.reshape(-1, 3), np.repeat(ways, 3, axis=0)
    _, which = np.unique(np.round(np.concatenate([at, ways], axis=1), 4), axis=0, return_index=True)
    area = float(areas.sum())
    return {'normal': n, 'centre': (tri.mean(axis=1) * areas[:, None]).sum(axis=0) / area, 'area': area, 'at': at[which], 'ways': ways[which],
            'share': seen(tri.reshape(-1, 3)) / max(seen(np.asarray(body.vertices)), 1e-9)}, None


def _pivot(contacts):
    """Where the pieces of a joint turn on each other: the point nearest to every line square to their contact. That is
    the centre of a ball, the middle of a pin's axis, or, where nothing round guides them, the middle of a flat face."""
    contacts = [p for p in contacts if p['flat'] < FLAT] or contacts
    at = np.concatenate([p['tri'].mean(axis=1) for p in contacts])
    n, a = np.concatenate([p['normals'] for p in contacts]), np.concatenate([p['areas'] for p in contacts])
    middle = (at * a[:, None]).sum(axis=0) / a.sum()
    square = np.eye(3) - n[:, :, None] * n[:, None, :]
    A = (square * a[:, None, None]).sum(axis=0) / a.sum()
    b = (np.einsum('ijk,ik->ij', square, at - middle) * a[:, None]).sum(axis=0) / a.sum()
    return middle + np.linalg.pinv(A, rcond=0.01, hermitian=True) @ b


def evaluate(use_step, compiled, built=None, pieces=None, evidence=None, run=None):
    """Each requirement's status on the use() assembly, the computed loads at the mounts, and what blocks ready. The part
    in use() is held to built, the signature() of build()'s shape, or to pieces, what build()'s 3MF project prints."""
    from build123d import Compound, import_step, CenterOf
    results, loads, notes = [], [], []
    for name, problem in compiled['requirements']:
        results.append({'requirement': name, 'status': 'fail' if problem else 'pass', 'says': problem or 'stated', **({'fix': problem} if problem else {})})
    needs = compiled.get('motions') or compiled['holds'] or compiled['hardware'] or compiled['mounts'] or compiled['joints'] or compiled['user'] is not None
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
    run = run or _Inspection()
    shape = run.shape = import_step(str(use_step))
    kids = list(shape.children) if isinstance(shape, Compound) else []
    role = lambda c: (c.label or '').split(':', 1)
    held = {role(c)[1]: c for c in kids if role(c)[0] == 'held' and len(role(c)) == 2}
    world = {role(c)[1]: c for c in kids if role(c)[0] == 'world' and len(role(c)) == 2}
    shown = {'hardware': {}, 'screen': {}}      # every body use() labels so, by name: two screws may share one
    for c in kids:
        if role(c)[0] in shown and len(role(c)) == 2:
            shown[role(c)[0]].setdefault(_plain(role(c)[1]), []).append(c)
    called = lambda c, k: c.label if c.label and c.label not in ('COMPOUND', 'SOLID') else f'part body {k}'     # what STEP calls one with no label
    # Mirror motion._bodies naming so each part solid maps cleanly to its motion body name.
    seen_motion, part, part_motion_names = set(), [], []
    for k, c in enumerate(kids, 1):
        label = called(c, k)
        if label.startswith('screen:') or not run.children(c):
            continue
        mname, again = label, 2
        while mname in seen_motion:
            mname, again = f'{label} ({again})', again + 1
        seen_motion.add(mname)
        if role(c)[0] not in ('held', 'world', 'hardware', 'screen'):
            for s in run.children(c):
                part.append((label, s))
                part_motion_names.append(mname)
    if not kids:
        for s in run.children(shape):
            part.append(('the part', s))
            part_motion_names.append(called(shape, 1))
    fused_groups = []
    if part and pieces is not None:
        printed_part, wrong = _as_printed(part, pieces, run)
        for q in printed_part:
            obj_name, idxs = q[0], q[3]
            members = list(dict.fromkeys(part_motion_names[idx] for idx in idxs))
            if len(members) >= 2:
                fused_groups.append((obj_name, members))
    else:
        printed_part, wrong = None, None
    if compiled.get('motions'):
        from motion import check_motions
        rows, records, limits = check_motions(shape, compiled['motions'], fused=fused_groups)
        if not rows or len(records) != len(compiled['motions']):
            rows.append({'requirement': 'motions', 'status': 'not_modelled', 'says': 'Not every requested motion could be measured'})
        results.extend(rows)
        notes.extend(limits)
        if evidence is not None:
            evidence['motions'] = records
    if not part:
        results.append({'requirement': 'use', 'status': 'not_modelled', 'says': 'use() returned no part bodies besides those it holds and meets',
                        'fix': 'Return the part itself in use() too, beside its held:, hardware:, screen: and world: bodies (label it anything else)'})
        return results, loads, notes
    stock, weighable = [None], True     # what each printed piece weighs, where the project names its materials
    if pieces is not None:
        part, stock = [q[:2] for q in printed_part], [q[2] for q in printed_part]
        weighable = not wrong or 'stock' not in pieces[0]
        if wrong:
            results.append({'requirement': 'use is the built part', 'status': 'fail', 'says': wrong[0],
                            'fix': f'Build the part in use() from the parts build() adds to project_3mf(), each object\'s parts fused into one body {wrong[1]}: {wrong[0]}, so nothing checked in use() is the part that prints'})
    labels = [name for name, _ in part]
    bodies = [_body(name if labels.count(name) == 1 else f'{name} ({labels[:k + 1].count(name)})', s) for k, (name, s) in enumerate(part)]
    for body in bodies:
        run.remember(body)
    part = [s for _, s in part]
    part_shape = Compound(children=part) if len(part) > 1 else part[0]
    part_mesh = bodies[0]['mesh'] if len(bodies) == 1 else _mesh(part_shape)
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
    def sized(what, label, name, mass, cm3, density):
        found = float(mass) / cm3 if cm3 > 0 else float('inf')
        if not density[0] <= found <= density[1]:
            results.append({'requirement': f'{what} size and mass', 'status': 'fail', 'says': f'{mass:g} g in {cm3:.1f} cm^3 of {label} is {found:.2f} g/cm^3',
                            'fix': f'Model the {name} at its real size and mass: {mass:g} g in the {cm3:.1f} cm^3 {label} is {found:.2f} g/cm^3, outside {density[0]} to {density[1]:g} g/cm^3 for real objects'})

    def apart(what, label, body, on, other, mesh):
        """That a body rests on what carries it and is not inside it."""
        try:
            inside, depth = _overlap(body, other, mesh)
        except Exception as e:   # a measurement that failed proves nothing: it blocks ready
            results.append({'requirement': f'{what} is outside {on}', 'status': 'not_modelled', 'says': f'the overlap of {label} and {on} could not be measured ({type(e).__name__})',
                            'fix': f'Model {label} as one closed solid resting on {on} in use(); the engine could not measure whether it is inside {on}'})
            return
        # Maximum penetration depth catches a local deep spike diluted by a wide shallow contact; share-of-body
        # catches a thin body buried whole inside a slab. No real resting contact comes near half.
        buried = inside > INSIDE_SHARE * float(body.volume)
        if inside > INSIDE_MM3 and (depth > INSIDE_MM or buried):
            deep = 'most of it' if buried else f'about {depth:.1f} mm deep'
            results.append({'requirement': f'{what} is outside {on}', 'status': 'fail', 'says': f'{inside:.0f} mm^3 of {label} is inside {on} ({deep})',
                            'fix': f'Move {label} out of {on} in use() so it rests on {on}\'s surface: {inside:.0f} mm^3 of it is inside {on} ({deep}), and {"a part cannot" if on == "the part" else "nothing can"} carry what it overlaps'})

    bought = []                         # each solid of the hardware use() shows, with its share of the mass
    for h in compiled['hardware']:
        name, some = h['body'], shown['hardware'].get(_plain(h['body']), [])
        solids = [s for c in some for s in run.children(c)]
        if not solids:
            results.append({'requirement': f'hardware {name}', 'status': 'not_modelled', 'says': f'use() has no hardware:{name} body',
                            'fix': f'Model the {name} at its real size where it sits, as hardware:{name} in use(), or take it off PURPOSE["hardware"]'})
            continue
        cm3 = sum(float(s.volume) for s in solids) / 1000.0
        for s in solids:
            thing = _body(name, s)
            run.remember(thing)
            bought.append({**thing, 'label': f'hardware:{name}', 'kind': 'hardware', 'mass': float(h['mass_g']) * float(s.volume) / 1000.0 / cm3,
                           'com': np.array(list(s.center(CenterOf.MASS)), float)})
        sized(f'hardware {name}', f'hardware:{name}', name, h['mass_g'], cm3, HARDWARE_DENSITY)
    for name in shown['hardware']:
        if name not in compiled['bought']:
            results.append({'requirement': f'hardware {name}', 'status': 'fail', 'says': f'use() shows hardware:{name}, which PURPOSE["hardware"] does not list',
                            'fix': f'List hardware:{name} in PURPOSE["hardware"] as {{"body": "{name}", "mass_g": grams}}: its weight is not counted without it'})
    for k, t in enumerate(bought):
        # It sits on the part, on other hardware (a sleeve on its screw) or on the surface the part is mounted on.
        near = [(float(t['solid'].distance_to(part_shape)), 'the part')] + [(float(t['solid'].distance_to(q['solid'])), q['label']) for i, q in enumerate(bought) if i != k] + \
            [(float(t['solid'].distance_to(world[w])), f'world:{w}') for m in compiled['mounts'] for w in {m['body'], _plain(m['body'])} if w in world]
        gap, to = next((q for q in near if q[0] <= TOUCH_MM), min(near))
        ok = t['sits'] = gap <= TOUCH_MM
        results.append({'requirement': f'hardware {t["name"]}', 'status': 'pass' if ok else 'fail',
                        'says': f'{t["label"]} sits on {to} ({gap:.2f} mm)' if ok else f'{t["label"]} is {gap:.1f} mm from {to}: nothing carries it',
                        **({} if ok else {'fix': f'Put {t["label"]} where it really sits in use(): it is {gap:.1f} mm from {to}, the nearest thing that could carry it'})})
        if near[0][0] <= 0:
            apart(f'hardware {t["name"]}', t['label'], t['solid'], 'the part', part_shape, part_mesh)
    things = []                         # the held bodies use() shows
    for h in compiled['holds']:
        body = held.get(h['body']) or held.get(h['body'].replace(' ', '_'))      # STEP writes a space so
        if body is None:
            results.append({'requirement': f'holds {h["body"]}', 'status': 'not_modelled', 'says': f'use() has no held:{h["body"]} body',
                            'fix': f'Model the {h["body"]} at its real size where it sits on the part, as held:{h["body"]} in use(), so its weight is carried through the part'})
            continue
        gap = _gap(body, part_shape)
        on = min(((float(body.distance_to(q['solid'])), q['label']) for q in bought), default=(math.inf, ''))      # a magnet or a rubber pad in the part may hold it
        ok = min(gap, on[0]) <= TOUCH_MM
        results.append({'requirement': f'holds {h["body"]}', 'status': 'pass' if ok else 'fail',
                        'contact_body': h['body'], 'says': f'held:{h["body"]} sits on the part ({gap:.2f} mm)' if gap <= TOUCH_MM else f'held:{h["body"]} sits on {on[1]} ({on[0]:.2f} mm)' if ok else f'held:{h["body"]} is {gap:.1f} mm from the part: nothing carries it',
                        **({} if ok else {'fix': f'Put held:{h["body"]} where it really rests on the part in use() (it is {gap:.1f} mm away), or make the part reach it'})})
        # distance_to() is 0 for a body inside the part too: a phone sunk into its cradle's back touches nothing it rests on.
        if gap <= TOUCH_MM:
            apart(f'held {h["body"]}', f'held:{h["body"]}', body, 'the part', part_shape, part_mesh)
        for q in bought:
            if float(body.distance_to(q['solid'])) <= 0:
                apart(f'held {h["body"]}', f'held:{h["body"]}', body, q['label'], q['solid'], q['mesh'])
        sized(f'held {h["body"]}', f'held:{h["body"]}', h['body'], h['mass_g'], float(body.volume) / 1000.0, HELD_DENSITY)
        ways, unsure, com = _held_face(body, part_com)
        thing = {**_body(h['body'], body), 'label': f'held:{h["body"]}', 'kind': 'held', 'mass': float(h['mass_g']), 'com': com, 'at': com, 'ways': ways, 'unsure': unsure, 'screen': None}
        run.remember(thing)
        plates = shown['screen'].pop(_plain(h['body']), [])
        if plates:
            plates = [s for c in plates for s in run.children(c)]
            screen, wrong = _screen(plates, thing) if plates else (None, 'it is not a solid')
            results.append({'requirement': f'screen of {h["body"]}', 'status': 'fail' if wrong else 'pass',
                            'says': f'screen:{h["body"]} is not its touch area: {wrong}' if wrong else f'{screen["area"]:.0f} mm^2 of held:{h["body"]} is touched, {100 * screen["share"]:.0f}% of its face',
                            **({'fix': f'Show screen:{h["body"]} in use() as a thin plate the size of the touch area, lying on the front of held:{h["body"]}: {wrong}'} if wrong else {})})
            if screen:
                thing.update(screen=screen, at=screen['centre'], ways=screen['normal'][None], unsure=None)      # the face people look at and press
                if screen['share'] < SCREEN_SHARE:
                    notes.append(f'whether screen:{h["body"]} is all of the {h["body"]} that is touched: it covers {100 * screen["share"]:.0f}% of its face')
        elif 'screen' in compiled['classes'] and compiled['press_n'] > 0 and (SCREEN.search(h['body'].replace('_', ' ')) or (compiled['faces'] or {}).get('body') == h['body']):
            notes.append(f'a press near the edge of the {h["body"]}: only its middle is pressed, since use() shows no screen:{h["body"]}, a thin plate the size of its touch area')
        things.append(thing)
    for name in shown['screen']:
        results.append({'requirement': f'screen of {name}', 'status': 'fail', 'says': f'use() shows screen:{name}, but no held:{name} that PURPOSE["holds"] lists',
                        'fix': f'Name the screen after the held body it is on: screen:{name} needs held:{name} in use() and {name} in PURPOSE["holds"]'})
    held_things = list(things)
    surfaces = {name: _mesh(world[name], 0.1) for m in compiled['mounts'] for name in {m['body'], m['body'].replace(' ', '_')} if name in world}
    n, things = len(bodies), things + bought                        # by number: pieces, what they hold, hardware
    stands = [b['mesh'] if k < n or b['kind'] == 'hardware' else None for k, b in enumerate(bodies + things)]       # what may stand on a mount

    def meets(meshes, mnt, taken=()):
        """Where bodies meet a mount's surface: on it, or a tape's thickness off it. bonds are the two faces of the tape."""
        surface, tape = surfaces.get(mnt['body'], surfaces.get(_plain(mnt['body']))), float(mnt.get('tape_mm') or 0.0)
        for gap in (0.0, tape) if tape > PATCH_MM else (0.0,):
            p = surface is not None and meshes and _patch(meshes, surface, taken=taken, gap=gap)
            if p:
                return {**p, 'bonds': (0.0, -tape if gap else tape) if tape else (0.0,)}
        return None
    stood = {k: [p['normal'] / max(p['flat'], 1e-9) for mnt in compiled['mounts'] if (p := meets([mesh], mnt))]
             for k, mesh in enumerate(stands) if mesh is not None}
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
        met = [(g, meets([stands[k] for k in group if stands[k] is not None], mnt, [q for m, q, _ in patches if m['by'] == mnt['by']])) for g, group in enumerate(structures)]
        met = [(g, p) for g, p in met if p]
        if not met:
            if any(m is not None and meets([m], mnt) for m in stands):  # one contact named twice carries once
                results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'pass', 'says': f'the part touches world:{mnt["body"]} only where another {mnt["by"]} mount already counts'})
                continue
            results.append({'requirement': f'mounts {mnt["body"]}', 'status': 'not_modelled', 'says': f'the part does not touch world:{mnt["body"]} in use(): no contact, so no load path',
                            'fix': f'Move the part or world:{mnt["body"]} in use() so they touch where the part is {"taped" if mnt["by"] == "tape" else "held"} to it (within {PATCH_MM} mm{", or the tape_mm of its tape away" if mnt.get("tape_mm") else ""})'})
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
        every, carried, touching = bodies + things, hangs['carried'], hangs['touching']
        solid = lambda i: i < n or every[i]['kind'] == 'hardware'       # what carries, beside what is only held
        called = lambda i: every[i].get('label', every[i]['name'])
        mounts = ' or '.join(dict.fromkeys(f'world:{m["body"]}' for m, _, _ in patches))
        words = lambda some: ' and '.join(dict.fromkeys(some))
        lost = [i for i in range(len(every)) if solid(i) and i not in carried and every[i].get('sits', True)]
        while lost:
            some, todo = [], [lost[0]]
            while todo:                 # the pieces in the air that touch each other, as one
                i = todo.pop()
                if i in lost:
                    lost.remove(i); some.append(i); todo += touching[i]
            name = words(called(i) for i in some)
            gap, to = min((float(every[i]['solid'].distance_to(every[k]['solid'])), called(k)) for i in some for k in carried if solid(k))
            held_by = {j for i in some for j in touching[i] if not solid(j)}
            leans, on_it = (words(called(j) for j in sorted(held_by) if (j in carried) is ok) for ok in (True, False))
            unlisted = next((w for w, b in world.items() if w not in surfaces and any(_patch([every[i]['mesh']], _mesh(b, 0.1)) for i in some)), None)
            why = f'nothing carries {name}: {gap:.1f} mm from {to}, the nearest piece that reaches {mounts}' + (f', and only leaning on {leans}' if leans else '') + (f', so nothing carries {on_it} either' if on_it else '')
            results.append({'requirement': f'{name} carried', 'status': 'fail', 'says': why,
                            'fix': f'List world:{unlisted} in PURPOSE["mounts"], since it carries {name}' if unlisted else
                            f'Show {name} in use() where it really sits, face to face with the piece or mount that carries it, or model the bought pin, rod or screw that does as a hardware:<name> body with its mass in PURPOSE["hardware"]: {why}'})
        pairs = lambda some: ', '.join(dict.fromkeys(f'{bodies[i]["name"]} and {bodies[j]["name"]}' for i, j in some))[:300]
        if hangs['joints']:
            notes.append(f'how the printed pieces that touch are joined, and whether the joints hold: {pairs(hangs["joints"])}')
        if hangs['beside']:
            notes.append(f'whether pieces that only lie side by side are joined; each was checked on its own contacts: {pairs(hangs["beside"])}')
        for j in sorted(hangs['unsupported']):
            name = things[j - n]["label"]
            results.append({'requirement': f'support of {name}', 'status': 'not_modelled',
                            'says': 'the centre of mass is outside the support area or no bearing surface is reached',
                            'fix': f'Show how {name} is supported in use(): place contacts under its centre of mass or model the grip that prevents tipping'})
        for j in sorted(hangs['loose']):
            notes.append(f'how {things[j - n]["label"]} settles: nothing it is drawn lying on is under its centre of mass; what is round it can hold it up, but whether it slides or rattles there was not checked')
        for j, i in hangs['gripped']:
            notes.append(f'whether {called(j)} grips {bodies[i]["name"]}: only the close fit round it keeps the piece up')
        for j, i in hangs['leans']:
            notes.append(f'how {called(j)} is fixed to {called(i)}: they only touch side by side')
    # The faces requirement: the held object's exposed face turned toward the person's eye.
    if compiled['user'] is not None:
        eye = np.array(compiled['user'], float)
        want = (compiled['faces'] or {}).get('body')
        if compiled['faces'] is not None and want is not None and want not in [h['body'] for h in compiled['holds']]:
            results.append({'requirement': f'faces user ({want})', 'status': 'not_modelled', 'says': f'faces names {want}, which is not in PURPOSE["holds"]',
                            'fix': f'Name in PURPOSE["faces"] the held body that must face the user ({", ".join(h["body"] for h in compiled["holds"]) or "none is listed"}), or list {want} in PURPOSE["holds"] and model it as held:{want}'})
        for t in held_things:
            name = t['name']
            if compiled['faces'] is not None and want not in (None, name):
                continue
            out = t['ways'][int(np.argmax(t['ways'] @ (eye - t['com'])))]          # its side toward the eye, where it has more than one
            face = t['screen']['centre'] if t['screen'] else t['com'] + out * float(((t['mesh'].vertices - t['com']) @ out).max())
            to = eye - face
            dist = float(np.linalg.norm(to))
            if compiled['faces'] is not None and t['unsure']:
                says = f'which side of held:{name} faces the user cannot be told from its shape: {t["unsure"]}'
                results.append({'requirement': f'faces user ({name})', 'status': 'not_modelled', 'says': says,
                                'fix': f'Show screen:{name} in use(), a thin plate on the side of held:{name} that people look at' +
                                (', or name in PURPOSE["faces"] the one held body that must face the user' if want is None and len(held_things) > 1 else '') + f': {says}'})
            elif compiled['faces'] is not None:
                ang = math.degrees(math.acos(max(-1.0, min(1.0, float(out @ to) / max(dist, 1e-9)))))
                ok = ang <= compiled['within_deg']
                results.append({'requirement': f'faces user ({name})', 'status': 'pass' if ok else 'fail', 'angle_deg': round(ang, 1),
                                'says': f'{name}\'s exposed face is {ang:.0f} deg off the line to the user\'s eye (allowed {compiled["within_deg"]:.0f})',
                                **({} if ok else {'fix': f'Turn the {name} toward the user: its face is {ang:.0f} deg off the line to their eye (allowed {compiled["within_deg"]:.0f}). Aim it the way the bought products do, with a joint or an angled base, and show it aimed in use()'})})
            if isinstance(compiled['reach_mm'], (int, float)):
                ok = dist <= compiled['reach_mm']
                results.append({'requirement': f'reach ({name})', 'status': 'pass' if ok else 'fail', 'distance_mm': round(dist),
                                'says': f'{name} is {dist:.0f} mm from the user (allowed {compiled["reach_mm"]})',
                                **({} if ok else {'fix': f'Bring the {name} within reach: it is {dist:.0f} mm from the user (allowed {compiled["reach_mm"]})'})})
    # A load is worth no more than the weight in it: a piece of no known material, or one of two alike, stops them all.
    unknown = list(dict.fromkeys(q['wrong'] for q in stock if q and 'wrong' in q))
    if compiled['mounts']:
        results += [{'requirement': 'materials', 'status': 'not_modelled', 'says': says, 'fix': f'{fix}: {says}, so the loads cannot be computed'} for says, fix in unknown]
    if not patches or not compiled['mounts'] or unknown or not weighable:
        return results, loads, notes
    if stock[0]:
        compiled['pieces'] = [{'piece': b['name'], 'material': q['says'], 'mass_g': round(q['mass'], 3)} for b, q in zip(bodies, stock)]
    # Loads: gravity on everything, a jolt along each axis and from the worst direction, and a hand pressing the exposed
    # face of each held object: its middle, and the worst place on its screen where use() shows one.
    down, jolt_g, push = np.array([0, 0, -G]), compiled['jolt_g'], compiled['press_n']
    jolts = [('gravity', down)]
    for k, axis in enumerate('XYZ' if jolt_g > 0 else ''):
        for s in (1, -1):
            d = np.zeros(3); d[k] = s * jolt_g * G
            jolts.append((f'gravity + {jolt_g:g} g along {"+" if s > 0 else "-"}{axis}', down + d))

    def group(items):
        area = sum(p['area'] for _, p in items)
        return {'tri': np.concatenate([p['tri'] for _, p in items]), 'area': area,
                'centroid': sum(p['centroid'] * p['area'] for _, p in items) / area,
                'normal': sum(p['normal'] * p['area'] for _, p in items) / area,
                'bonds': sorted({b for _, p in items for b in p['bonds']})}

    def reactions(g, kind, masses, pressed):
        """What every case does to one group of contacts, carried by that group alone."""
        c = _Contact(g, kind, masses)
        out = [{'case': label, **c.row(*c.weigh(a))} for label, a in jolts]
        for what, way in c.worst_shocks(jolt_g) if jolt_g > 0 else ():
            out.append({'case': f'gravity + {jolt_g:g} g from the direction that {what}', 'direction': (way.round(3) + 0.0).tolist(), **c.row(*c.weigh(down + jolt_g * G * way))})
        for t in pressed if push > 0 else ():
            F, M = c.weigh(down)
            case, ways = f'gravity + {push:g} N pressing {t["name"]}', -t['ways']   # square to its side, so in line with its centre
            if len(ways) == 1:
                out.append({'case': case, **c.row(*c.press(F, M, t['at'], ways[0] * push))})
            for what, k in c.worst_presses(F, M, t['at'], ways * push) if len(ways) > 1 else ():
                out.append({'case': f'{case}{SIDE} {what}', 'direction': (ways[k].round(3) + 0.0).tolist(), **c.row(*c.press(F, M, t['at'], ways[k] * push))})
            if t['screen']:
                at, ways = t['screen']['at'], -t['screen']['ways'] * push
                for what, k in c.worst_presses(F, M, at, ways):
                    out.append({'case': f'gravity + {push:g} N on the screen of {t["name"]}, at the point that {what}', 'at_mm': (at[k].round(1) + 0.0).tolist(), **c.row(*c.press(F, M, at[k], ways[k]))})
        return out, c.flat

    def weights(some):
        """What a set of bodies weighs, g, and where: the printed pieces, as one where they are of one material, then each thing."""
        if stock[0]:
            return [(b['name'], q['mass'], q['com']) for b, q in ((bodies[k], stock[k]) for k in some if k < n)] + [(t['label'], t['mass'], t['com']) for t in (things[k - n] for k in some if k >= n)]
        mine = [bodies[k]['solid'] for k in some if k < n]
        volume = sum(float(s.volume) for s in mine)
        com = sum(np.array(list(s.center(CenterOf.MASS)), float) * float(s.volume) for s in mine) / volume if mine else None
        return ([('the part', volume * compiled['density'] / 1000.0, com)] if mine else []) + [(t['label'], t['mass'], t['com']) for t in (things[k - n] for k in some if k >= n)]


    def rows(g, kind, loadings):
        steady, brief = [], []
        for some, elsewhere in loadings:
            pressed = [things[k - n] for k in some if k >= n and things[k - n]['kind'] == 'held']
            got, flat = reactions(g, kind, weights(some), pressed)
            if elsewhere:
                for row in got:
                    row['case'] += f' with {elsewhere} held elsewhere'
            steady.append(got[0])
            brief.extend(got[1:])
        return steady, brief, flat

    def aside(cases):
        """What else mends a design that fails under a press from a side its owner never touches."""
        some = dict.fromkeys(t['name'] for t in things if t['kind'] == 'held' for case in cases if f'pressing {t["name"]}{SIDE}' in case)
        return ''.join(f'. If only one side of the {name} is ever pressed, show that side as screen:{name}, a thin plate on it' for name in some)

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
        loadings = [(sorted(some), ' and '.join(things[k - n]['name'] for k in sorted(every - some) if k >= n)) for some in borne]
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
                                    **({} if ok else {'fix': f'Spread the tape or bring the load closer to it: {row["case"]} puts {stress(row)} kPa on the tape (allowed {limit:g} kPa {word}). A broader or taller pad, a shorter stand-off or a lighter part lowers it{aside([row["case"]])}'})})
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
                                **({'fix': 'Widen or lengthen the base under the load, move the load over it, or add weight: ' + '; '.join(bad) + aside(bad)} if bad else {})})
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
    for body_idx in sorted({k for units in doubts for unit in units for k in unit if k >= len(bodies)}):
        maybe = {i for i, units in enumerate(doubts) if any(body_idx in unit for unit in units)}
        if maybe <= evaluated:
            name = things[body_idx - len(bodies)]["label"]
            notes.append(f'which of the pieces that touch {name} carries it: each possible carrier was checked with all of it and with none')
    # Joints: what hangs on each one, found by taking its contacts away, and the torque that asks of it.
    every = bodies + things
    called = lambda some: ', '.join(dict.fromkeys(every[k].get('label', every[k]['name']) for k in sorted(some)))[:200]
    numbered = lambda name: {k for k in range(n) if _plain(name) in (_plain(labels[k]), _plain(bodies[k]['name']))} or \
        {k for k in range(n, len(every)) if every[k]['kind'] == 'hardware' and _plain(name) in (_plain(every[k]['name']), _plain(every[k]['label']))}
    for joint in compiled['joints'] if as_built else ():
        what, sides = f'joint {joint["name"]}', _sides(joint)
        def wrong(says, fix, status='fail'):
            results.append({'requirement': what, 'status': status, 'says': says, 'fix': f'{fix}: {says}'})
        missing = [name for side in sides for name in side if not numbered(name)]
        if missing:
            wrong(f'use() has no piece {" or ".join(missing)}', f'Name the pieces of the {joint["name"]} joint by their labels in use() ({called(k for k in range(len(every)) if k < n or every[k]["kind"] == "hardware")})', 'not_modelled')
            continue
        a, b = (set().union(*(numbered(name) for name in side)) for side in sides)
        meet = [(i, k) for i in a for k in b if k in hangs['touching'][i]]
        contacts = [q for q in (_lies(every[k], every[i]) for i, k in meet) if q]
        if a & b or not contacts or any((min(q), max(q)) in one for q in meet):
            wrong(f'{called(a)} and {called(b)} ' + ('are one printed piece' if meet and contacts or a & b else 'do not meet face to face'),
                  f'Show the {joint["name"]} joint in use() as separate pieces that meet where they turn on each other')
            continue

        def spread(some):
            """Every body that real contacts tie to these, without the joint's own; each with the one it was reached from."""
            found, todo = dict.fromkeys(some), list(some)
            while todo:
                i = todo.pop(0)
                for k in hangs['touching'][i]:
                    if k not in found and not (i in a and k in b or i in b and k in a):
                        found[k] = i; todo.append(k)
            return found
        still = spread(standing)
        if a & still.keys() and b & still.keys():
            found = spread(a)
            k, via = found.get(next((k for k in found if k in b), None)), set()
            while k is not None and k not in a:
                via.add(k); k = found[k]
            wrong(f'{called(a)} and {called(b)} also meet through {called(via)}' if via else f'{called(a)} and {called(b)} each reach a mount without it',
                  f'Name every piece that meets at the {joint["name"]} joint in its "between", or take the joint off PURPOSE["joints"], since the load does not all pass through it')
            continue
        moves = next((side for side in (b, a) if not side & still.keys()), None)
        if not (a | b) & still.keys():
            wrong(f'nothing carries {called(a | b)}', f'Show what carries the {joint["name"]} joint in use()', 'not_modelled')
            continue
        hung = spread(moves)
        load = weights(hung)
        mass = sum(m for _, m, _ in load) / 1000.0
        pivot = np.array(joint['at'], float) if joint.get('at') is not None else _pivot(contacts)
        axis = _unit(np.array(joint['axis'], float)) if joint.get('axis') is not None else None
        arm = sum(c * m for _, m, c in load) / 1000.0 / mass - pivot
        about = lambda M: np.linalg.norm(M, axis=-1) / 1000.0 if axis is None else abs(M @ axis) / 1000.0       # N m
        found = []

        def turn(label, F, M, **where):
            found.append((float(about(M)), {'case': label, 'joint': joint['name'], **where, 'force_n': round(float(np.linalg.norm(F)), 2),
                                            'moment_nm': round(float(np.linalg.norm(M)) / 1000.0, 3), 'torque_nm': round(float(about(M)), 3)}))
        F = mass * down
        M = np.cross(arm, F)
        turn('gravity', F, M)
        way = _hardest_turn(arm, down, axis) if jolt_g > 0 else None
        if way is not None:
            thrown = mass * (down + jolt_g * G * way)
            turn(f'gravity + {jolt_g:g} g from the direction that turns it most', thrown, np.cross(arm, thrown), direction=(way.round(3) + 0.0).tolist())
        for t in (every[k] for k in sorted(hung) if k >= n and every[k]['kind'] == 'held' and push > 0):
            case, ways = f'gravity + {push:g} N pressing {t["name"]}', -t['ways']
            turns = M + np.cross(t['at'] - pivot, ways * push)
            k = _first(about(turns))
            turn(case if len(ways) == 1 else f'{case}{SIDE} turns it most', F + ways[k] * push, turns[k], **({} if len(ways) == 1 else {'direction': (ways[k].round(3) + 0.0).tolist()}))
            if t['screen']:
                at, ways = t['screen']['at'], -t['screen']['ways'] * push
                k = int(np.argmax(about(M + np.cross(at - pivot, ways))))
                turn(f'gravity + {push:g} N on the screen of {t["name"]}, at the point that turns it most', F + ways[k], M + np.cross(at[k] - pivot, ways[k]), at_mm=(at[k].round(1) + 0.0).tolist())
        loads.extend(row for _, row in found)
        most, row = max(found, key=lambda q: q[0])
        most = math.ceil(most * 1000 - 1e-6) / 1000                      # rounded up, so that what it asks for is enough
        holds, carries = joint.get('holds_nm'), called(hung)
        ok = holds is None or most <= holds
        results.append({'requirement': what, 'status': 'pass' if ok else 'fail', 'pivot_mm': (pivot.round(1) + 0.0).tolist(),
                        'demand_nm': most, 'capacity_nm': holds,
                        'says': f'{row["case"]}: {most:g} N m on the joint, ' + ('capacity unknown' if holds is None else f'assumed capacity {holds:g} N m') + f'; it carries {carries}',
                        **({} if ok else {'fix': f'Make the {joint["name"]} joint hold {most:g} N m, or bring what hangs on it closer to it: {row["case"]} asks that of it, and PURPOSE says it holds {holds:g} N m{aside([row["case"]])}'})})
        notes.append(f'whether the {joint["name"]} joint holds {most:g} N m, the most these loads ask of it' if holds is None else
                     f'whether the {joint["name"]} joint really holds {holds:g} N m: that is PURPOSE\'s figure, for a test of the printed joint to prove')
    return results, loads, notes


def inspect_purpose(request, built=None, run=None):
    """The purpose block of a solid result, or None where applies() says there is nothing to hold the run to."""
    base = Path(request['output']) / request['name']
    project = os.path.lexists(str(base) + '.project.json')
    if not applies(request, project):
        return None
    p, error = read(request['script'])
    if p is None:
        why = (f'Fix PURPOSE: {error}' if error else 'Add PURPOSE = {"for": ..., "modelled_on": ...} beside P: what the part is for in the person\'s words and the bought product it follows (plus holds, mounts and use() when it carries something), so its use can be checked')
        return {'declared': False, 'requirements': [{'requirement': 'purpose', 'status': 'not_modelled', 'says': error or 'no PURPOSE', 'fix': why}],
                'loads': [], 'not_checked': [], 'blocked': [why + '.'], 'ready': False}
    evidence = {}
    try:
        params = json.loads(Path(request['parameters']).read_text()) if request.get('parameters') else {}
        p, bound = _effective_purpose(p, params)
        if bound:
            evidence['bound_parameters'] = bound
        compiled = compile_purpose(p)
        declared = json.dumps(p, sort_keys=True, allow_nan=False, separators=(',', ':')).encode('utf8')
        evidence['declaration_sha256'] = hashlib.sha256(declared).hexdigest()
        evidence['payloads'] = [{'body': h['body'], 'mass_g': h['mass_g']} for h in compiled['holds']]
        evidence['mount_types'] = sorted({m['by'] for m in compiled['mounts']})
        evidence['assembly'] = bool(project or compiled['hardware'] or compiled['mounts'] or compiled['holds'] or compiled.get('motions'))
    except (TypeError, OSError, AttributeError, ValueError, OverflowError, RecursionError) as e:
        why = 'Correct the purpose declaration: ' + str(e)[:300]
        return {'declared': True, 'requirements': [{'requirement': 'purpose', 'status': 'not_modelled', 'says': why, 'fix': why}],
                'loads': [], 'not_checked': [], 'blocked': [why], 'ready': False}
    run = run or _Inspection()
    materials, parts_step = None, None
    try:
        use_step = Path(str(base) + '.use.step')
        materials = _materials(base) if project else None
        if project and use_step.exists():
            printed, parts_step = _pieces(built, base, materials)
        else:
            printed = None
        results, loads, notes = evaluate(use_step, compiled, None if project or built is None else {**signature(built), 'shape': built}, printed, evidence, run)
    except Exception as e:   # a measurement that failed proves nothing: reported, and it blocks ready
        loads, notes = [], []
        results = [{'requirement': n, 'status': 'fail' if pr else 'pass', 'says': pr or 'stated'} for n, pr in compiled['requirements']]
        results.append({'requirement': 'use', 'status': 'not_modelled', 'says': f'the use() assembly could not be measured ({type(e).__name__}: {e})'[:300],
                        'fix': 'Return use() as a Compound of closed solids labelled with the part, held:<name> and world:<name>; the engine could not measure it as returned'})
    if project:
        try:
            stl_hashes, stl_err = _verify_project_part_stls(base, parts_step, built=built, run=run)
        except Exception as e:
            stl_hashes, stl_err = {}, f'project sidecar validation failed: {type(e).__name__}: {e}'[:250]
        if stl_err:
            evidence['_part_stls_verified'] = False
            results.append({'requirement': 'printable part meshes', 'status': 'fail', 'says': stl_err,
                            'fix': f'Do not alter exported part STLs after build() finishes: {stl_err}'})
        else:
            evidence['_part_stls_verified'] = True
            evidence['_part_stl_sha256'] = stl_hashes
            evidence['part_stl_sha256'] = stl_hashes
    if loads:
        evidence['load_pose'] = 'use() as assembled, before any motion'
    if materials:
        said = ', '.join(dict.fromkeys(m for m, _ in materials.values() if m))
        if compiled['stated'] and said and not _material_matches(compiled['stated'], {key for _, key in materials.values()}):
            results.append({'requirement': 'material', 'status': 'fail', 'says': f'PURPOSE says {p["material"]}, but the project prints in {said}',
                            'fix': f'Make PURPOSE["material"] and project_3mf(materials=[...]) agree, or leave the first out: PURPOSE says {p["material"]}, but the project prints in {said}'})
        compiled['material'] = said or compiled['material']
    if 'structural' in p:
        from structural_binding import inspect_structural
        row, evidence['structural'] = inspect_structural(p['structural'], base, built, project, p.get('material'), compiled['holds'], run)
        results.append(row)
    # Each entry is an instruction the designer can act on, as a sentence: cad_run's next quotes the first ones.
    blocked = [(lambda t: t if t.endswith('.') else t + '.')(r.get('fix') or f'{r["requirement"]}: {r["says"]}') for r in results if r['status'] != 'pass']
    return {**evidence, 'declared': True, 'for': str(p.get('for') or ''), 'modelled_on': str(p.get('modelled_on') or ''),
            'classes': compiled['classes'], 'user': compiled['user'], 'material': compiled['material'], 'material_declared': compiled['material_declared'], 'jolt_g': compiled['jolt_g'], 'press_n': compiled['press_n'],
            'within_deg': compiled['within_deg'], **({'pieces': compiled['pieces']} if 'pieces' in compiled else {}),
            'requirements': results, 'loads': loads, 'not_checked': notes, 'blocked': blocked, 'ready': not blocked}
