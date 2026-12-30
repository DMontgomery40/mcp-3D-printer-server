"""Rigid BRep geometry verification for mechanical interlocks at multi-material interfaces.

Verifies insert-through keys, captive dovetails, and slip-out risks at rigid/soft or
soft/soft interfaces assuming zero thermal/chemical adhesion. Positive near-seat lock
in each demanded signed withdrawal direction requires:
  1. Clean rest pose (no initial volumetric overlap above tolerance).
  2. First contact within max_free_play_mm (preventing distant unrelated obstacles
     from masquerading as near-seat capture).
  3. A verified BRep interference solid within the near-seat engagement window
     exceeding both hydraulic depth (2*V/A >= min_lock_mm) and volume floors
     (filtering out numerical contact slop).

Uncertain or budget-exhausted directions are never reported as proven open paths.
"""
import math

import numpy as np

AXES = [[s if j == i else 0 for j in range(3)] for i in range(3) for s in (1, -1)]
MAX_INTERFACES = 32
MAX_DIRECTIONS_PER_INTERFACE = 12
MAX_TOTAL_DIRECTIONS = 128
MAX_SOLIDS_PER_SIDE = 32
MAX_PAIRS_PER_INTERFACE = 64
MAX_STEPS_PER_DIRECTION = 24
MAX_SWEEP_FACES = 96
MAX_BISECT_STEPS = 6
MAX_GAP_PROBES = 8
MAX_TOTAL_BOOLEAN_OPS = 600
INCONCLUSIVE_REASONS = frozenset({
    'untested_budget_exceeded',
    'complexity_cap_exceeded',
    'uncertain_no_witness_found',
    'uncertain_free_play',
    'shallow_contact',
})
MAX_DISTANCE_MM = 250.0
MIN_LOCK_MM = 0.3
MIN_SHALLOW_CONTACT_DEPTH_MM = 0.1
MIN_NEAR_SEAT_DEPTH_MM = 0.025
MIN_LOCK_VOLUME_MM3 = 0.5
MAX_INITIAL_OVERLAP_MM3 = 0.05
MAX_INITIAL_DEPTH_MM = 0.05
MAX_FREE_PLAY_MM = 2.0
MAX_ENGAGEMENT_TRAVEL_MM = 4.0

LOCK_DEPTH_DEFINITION = (
    'Rotation-invariant hydraulic thickness 2*V/A (mm) of the largest connected BRep '
    'interference solid at the witness travel; a strict lower bound on its thinnest '
    'dimension (approaching thickness t for a flat plate t << W, L) used to separate '
    'positive geometric engagement from thin grazing contact slop.'
)

LIMITS = (
    'Rigid BRep geometry proxy only: evaluates straight rigid translation of declared solids with zero assumed thermal or chemical adhesion.',
    'Sampling caveat: travel sweeps sample bounded candidate distances (with optional face-prism witness guidance) rather than solving continuous swept volumes; only AABB-disjoint or complete face-prism-disjoint checks establish a proven open path.',
    'Feature-continuity bound: gap checks between near-seat contact and the witness overlap probe up to 8 points spaced by contact thickness; a narrow gap across more than 8 contact thicknesses can be missed.',
    'First-contact upper bound: first_contact_mm is a conservative upper bound on contact onset (bracketed by first_contact_bracket_mm, e.g. [0.0, 0.15] on the fast path for zero-clearance seats), not an exact clearance measurement.',
    'No strength, stiffness, or pull-out force guarantees: positive geometric lock does not establish load capacity.',
    'Soft elastomer pull-through (hyperelastic deformation of e.g. TPU 75A/90A/95A through narrow slots), cyclic fatigue, creep, tear, and peel still require physical or FEA evidence.',
    'Rotational escape paths, coupled multi-body disassembly, and mesh-only inputs are not cleared by this check.',
)


def _number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and -1e6 < v < 1e6


def _plain(name):
    return name.strip().replace(' ', '_')


def _is_mesh_only(obj):
    """Detect mesh-only or non-BRep objects that must be explicitly rejected."""
    if isinstance(obj, dict):
        if 'solid' in obj and obj['solid'] is not None:
            return _is_mesh_only(obj['solid'])
        return True
    mod = (type(obj).__module__ or '').lower()
    cls = type(obj).__name__.lower()
    if any(tok in mod for tok in ('trimesh', 'manifold3d', 'stl', 'meshio', 'pymesh')):
        return True
    if 'mesh' in cls and not hasattr(obj, 'solids'):
        return True
    if not (hasattr(obj, 'solids') and hasattr(obj, 'moved') and hasattr(obj, 'intersect') and hasattr(obj, 'bounding_box')):
        return True
    return False


def _solids(shape):
    """Individual closed positive-volume BRep solids (matching purpose._solids)."""
    if shape is None:
        return []
    raw = list(shape) if isinstance(shape, (list, tuple)) or hasattr(shape, 'sort_by') else [shape]
    out = []
    for item in raw:
        if item is None:
            continue
        ss = list(item.solids()) if hasattr(item, 'solids') else [item]
        for s in ss:
            vol = float(getattr(s, 'volume', 0.0))
            if math.isfinite(vol) and vol > 0.0:
                out.append(s)
    return out


def _bbox(shape):
    bb = shape.bounding_box()
    return (
        np.array([float(bb.min.X), float(bb.min.Y), float(bb.min.Z)], dtype=float),
        np.array([float(bb.max.X), float(bb.max.Y), float(bb.max.Z)], dtype=float),
    )


def _aabb_overlap(lo_a, hi_a, lo_b, hi_b, pad=1e-6):
    return bool(np.all(lo_a <= hi_b + pad) and np.all(hi_a >= lo_b - pad))


def _hydraulic_metrics(pieces):
    """Return (total_volume_mm3, max_depth_mm) for connected BRep intersection solids."""
    total_vol = 0.0
    max_depth = 0.0
    for p in pieces:
        v = float(p.volume)
        a = float(p.area)
        if not (math.isfinite(v) and v > 0.0):
            continue
        total_vol += v
        if math.isfinite(a) and a > 0.0:
            max_depth = max(max_depth, 2.0 * v / a)
    return total_vol, max_depth


def _witness_solid(pieces):
    """Return the connected BRep interference solid with largest hydraulic depth (tie-break: volume)."""
    best_p = None
    best_key = (-1.0, -1.0)
    for p in pieces:
        v = float(p.volume)
        a = float(p.area)
        if not (math.isfinite(v) and v > 0.0 and math.isfinite(a) and a > 0.0):
            continue
        key = ((2.0 * v) / a, v)
        if key > best_key:
            best_key = key
            best_p = p
    return best_p


class _Budget:
    """Aggregate BRep boolean operation counter to bound complexity and prevent DoS."""

    def __init__(self, limit):
        self.limit = max(1, int(limit))
        self.used = 0
        self.exhausted = False

    def consume(self, n=1):
        if self.used + n > self.limit:
            self.exhausted = True
            return False
        self.used += n
        return True


def _intersect_solids(a, b, budget):
    if not budget.consume(1):
        return None
    common = a.intersect(b)
    return _solids(common)


def _resolve_body(name, solids_map):
    """Resolve a body name unambiguously; reject multiple keys matching the same alias."""
    plain = _plain(name)
    alias_matches = [k for k in solids_map if isinstance(k, str) and _plain(k) == plain]
    if len(alias_matches) > 1:
        return None, None, ('ambiguous_body_match', f'Body "{name}" matches multiple keys in solids map: {alias_matches[:4]}')
    if name in solids_map:
        return name, solids_map[name], None
    if len(alias_matches) == 1:
        key = alias_matches[0]
        return key, solids_map[key], None
    return None, None, ('missing_body', f'Body "{name}" was not found in solids map')


def _extract_side(names, solids_map, side_label):
    if isinstance(names, str):
        names = [names]
    if not isinstance(names, (list, tuple)) or not names or not all(isinstance(n, str) and n.strip() for n in names):
        return None, None, ('invalid_interface', f'{side_label} must be a non-empty body name or list of body names')
    extracted = []
    canonical_keys = set()
    shape_ids = set()
    for name in names:
        key, raw, err = _resolve_body(name, solids_map)
        if err:
            return None, None, err
        plain_key = _plain(key)
        if plain_key in canonical_keys:
            return None, None, ('invalid_interface', f'Duplicate or aliased body "{name}" listed multiple times in {side_label}')
        canonical_keys.add(plain_key)
        if _is_mesh_only(raw):
            return None, None, ('unsupported_mesh_only', f'Body "{name}" is mesh-only or lacks BRep solid topology; closed BRep solids are required')
        shape = raw['solid'] if isinstance(raw, dict) else raw
        if id(shape) in shape_ids:
            return None, None, ('invalid_interface', f'Body "{name}" aliases the same solid instance already listed in {side_label}')
        shape_ids.add(id(shape))
        ss = _solids(shape)
        if not ss:
            return None, None, ('unsupported_mesh_only', f'Body "{name}" contains no closed positive-volume BRep solids')
        for s in ss:
            lo, hi = _bbox(s)
            extracted.append({'name': name, 'canonical_key': plain_key, 'shape_id': id(shape), 'solid': s, 'lo': lo, 'hi': hi})
            if len(extracted) > MAX_SOLIDS_PER_SIDE:
                return None, None, ('complexity_cap_exceeded', f'{side_label} exceeds {MAX_SOLIDS_PER_SIDE} BRep solids')
    return extracted, {'keys': canonical_keys, 'shape_ids': shape_ids}, None


def _parse_directions(raw_dirs, default_distance_mm, max_directions):
    if raw_dirs == 'axes':
        raw_dirs = AXES
    if not isinstance(raw_dirs, (list, tuple)) or not raw_dirs:
        return None, ('invalid_interface', 'directions must be "axes" or a non-empty list of withdrawal vectors/specs')
    if len(raw_dirs) > max_directions:
        return None, ('complexity_cap_exceeded', f'directions exceeds cap of {max_directions}')
    parsed = []
    seen_units = []
    for idx, entry in enumerate(raw_dirs):
        if isinstance(entry, dict):
            vec = entry.get('vector', entry.get('direction'))
            dist = entry.get('distance_mm', entry.get('travel_mm', default_distance_mm))
            label = entry.get('label')
        else:
            vec = entry
            dist = default_distance_mm
            label = None
        if not isinstance(vec, (list, tuple)) or len(vec) != 3 or not all(_number(c) for c in vec):
            return None, ('invalid_interface', f'Direction #{idx + 1} must have a finite 3D numeric vector')
        norm = math.hypot(*vec)
        if norm < 1e-9:
            return None, ('invalid_interface', f'Direction #{idx + 1} vector must be nonzero')
        if not _number(dist) or not (0.0 < float(dist) <= MAX_DISTANCE_MM):
            return None, ('invalid_interface', f'Direction #{idx + 1} distance_mm must be in (0, {MAX_DISTANCE_MM:g}]')
        u = np.array(vec, dtype=float) / norm
        if any(float(np.dot(u, prev)) >= 1.0 - 1e-6 for prev in seen_units):
            return None, ('duplicate_direction', f'Direction #{idx + 1} duplicates an already declared withdrawal direction')
        seen_units.append(u)
        if not isinstance(label, str) or not label.strip():
            label = f'[{u[0]:+.3g},{u[1]:+.3g},{u[2]:+.3g}]'
        parsed.append({'label': label, 'unit': u, 'distance_mm': float(dist)})
    return parsed, None


def _candidate_travels(flex_item, anch_item, u, t_min, t_max, min_lock_mm, max_steps):
    """Build a bounded set of travel distances in (t_min, t_max] covering thin features."""
    f_corners = np.array([[flex_item['lo'][0] if i & 1 else flex_item['hi'][0],
                           flex_item['lo'][1] if i & 2 else flex_item['hi'][1],
                           flex_item['lo'][2] if i & 4 else flex_item['hi'][2]] for i in range(8)])
    a_corners = np.array([[anch_item['lo'][0] if i & 1 else anch_item['hi'][0],
                           anch_item['lo'][1] if i & 2 else anch_item['hi'][1],
                           anch_item['lo'][2] if i & 4 else anch_item['hi'][2]] for i in range(8)])
    f_proj = f_corners @ u
    a_proj = a_corners @ u
    t_enter = max(t_min, float(a_proj.min() - f_proj.max()))
    t_exit = min(t_max, float(a_proj.max() - f_proj.min()))
    if t_exit <= t_enter + 1e-9:
        return []

    def _proj_vals(solid):
        try:
            vs = list(solid.vertices())
        except Exception:
            return []
        if len(vs) > 64:
            step = max(1, len(vs) // 64)
            vs = vs[::step]
        vals = sorted({round(float(v.X * u[0] + v.Y * u[1] + v.Z * u[2]), 3) for v in vs})
        return vals[:24]

    f_vals = _proj_vals(flex_item['solid'])
    a_vals = _proj_vals(anch_item['solid'])
    events = set()
    for av in a_vals:
        for fv in f_vals:
            dt = av - fv
            if t_enter < dt <= t_exit:
                events.add(round(dt, 4))
    sorted_ev = sorted(events)
    candidates = []
    if sorted_ev:
        prev = t_enter
        for ev in sorted_ev:
            if ev - prev > 1e-4:
                candidates.append(0.5 * (prev + ev))
            prev = ev
        if t_exit - prev > 1e-4:
            candidates.append(0.5 * (prev + t_exit))

    span = t_exit - t_enter
    for probe in (0.5 * min_lock_mm, min_lock_mm, 2.0 * min_lock_mm, 0.5 * span, span):
        t = t_enter + probe
        if t_enter < t <= t_exit:
            candidates.append(t)
    uniform_n = max(4, min(max_steps // 2, 12))
    for k in range(1, uniform_n + 1):
        candidates.append(t_enter + span * (k / uniform_n))

    uniq = sorted({round(float(t), 5) for t in candidates if t_min + 1e-6 < t <= t_max + 1e-9})
    if len(uniq) > max_steps:
        idx = np.linspace(0, len(uniq) - 1, max_steps, dtype=int)
        uniq = [uniq[i] for i in idx]
    return uniq


def _prism_sweep_check(flex_solid, anch_solid, u, distance_mm, budget):
    """Run face-prism sweep along u*distance_mm.

    Returns (status, witness) where:
      - status == 'witness': witness = (vol, depth, t_star) verified via BRep intersect at t_star
      - status == 'disjoint': every non-parallel face prism was checked with zero intersection
      - status == 'incomplete': face cap, exception, or budget prevented a complete disjointness proof
    """
    from build123d import Location, Solid
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
    from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
    from OCP.gp import gp_Vec

    try:
        faces = list(flex_solid.faces())
    except Exception:
        return 'incomplete', None
    if not faces or len(faces) > MAX_SWEEP_FACES:
        return 'incomplete', None
    vec = gp_Vec(float(u[0] * distance_mm), float(u[1] * distance_mm), float(u[2] * distance_mm))
    best = None
    complete = True
    for face in faces:
        try:
            surf = BRepAdaptor_Surface(face.wrapped)
            stype = surf.GetType()
            plane_n = None
            if stype == GeomAbs_Plane:
                n = face.normal_at()
                un = float(n.X * u[0] + n.Y * u[1] + n.Z * u[2])
                if abs(un) < 1e-3:
                    continue
                plane_n = (float(n.X), float(n.Y), float(n.Z), un)
            elif stype == GeomAbs_Cylinder:
                ax = surf.Cylinder().Axis().Direction()
                if abs(float(ax.X() * u[0] + ax.Y() * u[1] + ax.Z() * u[2])) > 1.0 - 1e-3:
                    continue
            prism_shape = BRepPrimAPI_MakePrism(face.wrapped, vec).Shape()
            prism = Solid(prism_shape)
            pvol = float(prism.volume)
            if not (math.isfinite(pvol) and pvol > 1e-6):
                # Non-planar or degenerate face prism cannot prove disjointness (may still yield a witness below).
                complete = False
        except Exception:
            complete = False
            continue
        pieces = _intersect_solids(prism, anch_solid, budget)
        if pieces is None:
            return ('witness', best) if best is not None else ('incomplete', None)
        if not pieces:
            continue
        # A non-empty prism intersection proves the swept face hits anch_solid; never report
        # 'disjoint' unless a concrete witness was actually confirmed.
        found_for_face = False
        try:
            fc = face.center()
            f_p = float(fc.X * u[0] + fc.Y * u[1] + fc.Z * u[2])
            for p in pieces:
                pc = p.center()
                candidates = []
                if plane_n is not None:
                    nx, ny, nz, un = plane_n
                    t_plane = ((pc.X - fc.X) * nx + (pc.Y - fc.Y) * ny + (pc.Z - fc.Z) * nz) / un
                    candidates.append(float(t_plane))
                candidates.append(float(pc.X * u[0] + pc.Y * u[1] + pc.Z * u[2]) - f_p)
                tried = []
                for t_star in candidates:
                    if not (1e-5 < t_star <= distance_mm + 1e-6):
                        continue
                    if any(abs(t_star - prev) < 1e-4 for prev in tried):
                        continue
                    tried.append(t_star)
                    moved = flex_solid.moved(Location((float(u[0] * t_star), float(u[1] * t_star), float(u[2] * t_star))))
                    hit_pieces = _intersect_solids(moved, anch_solid, budget)
                    if hit_pieces is None:
                        return ('witness', best) if best is not None else ('incomplete', None)
                    vol, depth = _hydraulic_metrics(hit_pieces)
                    if vol > 0.0:
                        found_for_face = True
                        if best is None or depth > best[1] or (depth == best[1] and vol > best[0]):
                            best = (vol, depth, t_star)
        except Exception:
            complete = False
            continue
        if not found_for_face:
            complete = False
    if best is not None:
        return 'witness', best
    return ('disjoint', None) if complete else ('incomplete', None)


def _bracket_first_contact(f_solid, a_solid, u, t_lo, t_hi, budget):
    """Bracket earliest positive interference onset in [t_lo, t_hi] via bounded bisection."""
    from build123d import Location

    lo = float(t_lo)
    hi = float(t_hi)
    for _ in range(MAX_BISECT_STEPS):
        if hi - lo <= 0.02:
            break
        mid = 0.5 * (lo + hi)
        moved = f_solid.moved(Location((float(u[0] * mid), float(u[1] * mid), float(u[2] * mid))))
        pieces = _intersect_solids(moved, a_solid, budget)
        if pieces is None:
            break
        v, _ = _hydraulic_metrics(pieces)
        if v > 1e-6:
            hi = mid
        else:
            lo = mid
    return lo, hi


def _backproject_witness(w_solid, u, t_witness):
    """Move the witness interference solid back by -t_witness*u to obtain the blocked piece of flex at rest."""
    from build123d import Location

    return w_solid.moved(Location((-float(u[0] * t_witness), -float(u[1] * t_witness), -float(u[2] * t_witness))))


def _u_proj_bounds(shape, u):
    """Return (min_proj, max_proj) of shape's AABB corners projected onto unit vector u."""
    lo, hi = _bbox(shape)
    xs = (lo[0], hi[0])
    ys = (lo[1], hi[1])
    zs = (lo[2], hi[2])
    vals = [x * u[0] + y * u[1] + z * u[2] for x in xs for y in ys for z in zs]
    return float(min(vals)), float(max(vals))


def _has_feature_gap(w_fp, w_solid, a_solid, u, budget):
    """Return (has_gap, hit_budget): True if a_solid has a free-space gap between w_fp and w_solid along u.

    Probes up to MAX_GAP_PROBES (8) positions across the span [fp_hi, w_lo], spaced by w_fp's
    u-thickness. Any empty probe proves a free-space gap between the near-seat contact and w_solid.
    """
    from build123d import Location

    if w_fp is None or w_solid is None:
        return False, False
    fp_lo, fp_hi = _u_proj_bounds(w_fp, u)
    w_lo, _ = _u_proj_bounds(w_solid, u)
    span = w_lo - fp_hi
    if span <= 1e-3:
        return False, False
    thickness = max(fp_hi - fp_lo, 1e-3)
    n_probes = min(MAX_GAP_PROBES, max(1, math.ceil(span / thickness)))
    fp_mid = 0.5 * (fp_lo + fp_hi)
    for k in range(n_probes):
        target_mid = fp_hi + span * ((k + 0.5) / n_probes)
        shift = target_mid - fp_mid
        probe = w_fp.moved(Location((float(u[0] * shift), float(u[1] * shift), float(u[2] * shift))))
        pieces = _intersect_solids(probe, a_solid, budget)
        if pieces is None:
            return False, True
        v_gap, _ = _hydraulic_metrics(pieces)
        if v_gap <= 1e-6:
            return True, False
    return False, False


def _verify_witness_near_seat(f_witness, a_solid, w_solid, t_witness, u, iface_max_free_play, budget):
    """Verify whether the blocked flex piece f_witness engages a_solid continuously within iface_max_free_play.

    Returns (outcome, fc_lo, fc_hi, steps) where outcome is one of:
      - 'near_seat': continuous macroscopic contact from <= iface_max_free_play through t_witness
      - 'excessive': no contact at iface_max_free_play, or a proven free-space gap before t_witness
      - 'uncertain': thin (< MIN_NEAR_SEAT_DEPTH_MM) continuous contact at iface_max_free_play
      - 'budget': boolean budget exhausted
    """
    from build123d import Location

    steps = 0
    if t_witness <= iface_max_free_play + 1e-6:
        fc_lo, fc_hi = _bracket_first_contact(f_witness, a_solid, u, 0.0, t_witness, budget)
        return 'near_seat', fc_lo, fc_hi, steps

    t_fp = max(0.0, float(iface_max_free_play))
    if t_fp <= 1e-6:
        t_probe = min(1e-4, 0.05 * t_witness)
        moved_0 = f_witness.moved(Location((float(u[0] * t_probe), float(u[1] * t_probe), float(u[2] * t_probe))))
        pieces_0 = _intersect_solids(moved_0, a_solid, budget)
        if pieces_0 is None:
            return 'budget', None, None, steps
        steps += 1
        v_0, _ = _hydraulic_metrics(pieces_0)
        if v_0 <= 1e-6:
            fc_lo, fc_hi = _bracket_first_contact(f_witness, a_solid, u, t_probe, t_witness, budget)
            return 'excessive', fc_lo, fc_hi, steps
        w_0 = _witness_solid(pieces_0)
        has_gap, hit_b = _has_feature_gap(w_0, w_solid, a_solid, u, budget)
        steps += 1
        if hit_b:
            return 'budget', None, None, steps
        if has_gap:
            target = w_solid if w_solid is not None else a_solid
            fc_lo, fc_hi = _bracket_first_contact(f_witness, target, u, t_probe, t_witness, budget)
            return 'excessive', fc_lo, fc_hi, steps
        return 'near_seat', 0.0, t_probe, steps

    moved_fp = f_witness.moved(Location((float(u[0] * t_fp), float(u[1] * t_fp), float(u[2] * t_fp))))
    pieces_fp = _intersect_solids(moved_fp, a_solid, budget)
    if pieces_fp is None:
        return 'budget', None, None, steps
    steps += 1
    v_fp, d_fp = _hydraulic_metrics(pieces_fp)
    if v_fp <= 1e-6:
        fc_lo, fc_hi = _bracket_first_contact(f_witness, a_solid, u, t_fp, t_witness, budget)
        return 'excessive', fc_lo, fc_hi, steps

    # Continuity check: confirm a_solid has no free-space gap between the contact at t_fp and w_solid
    # (separates disjoint lip grazes or shallow ledges from a distant locking stop).
    w_fp = _witness_solid(pieces_fp)
    has_gap, hit_b = _has_feature_gap(w_fp, w_solid, a_solid, u, budget)
    steps += 1
    if hit_b:
        return 'budget', None, None, steps
    if has_gap:
        target = w_solid if w_solid is not None else a_solid
        fc_lo, fc_hi = _bracket_first_contact(f_witness, target, u, t_fp, t_witness, budget)
        return 'excessive', fc_lo, fc_hi, steps

    fc_lo, fc_hi = _bracket_first_contact(f_witness, a_solid, u, 0.0, t_fp, budget)
    if d_fp >= MIN_NEAR_SEAT_DEPTH_MM:
        return 'near_seat', fc_lo, fc_hi, steps
    return 'uncertain', fc_lo, fc_hi, steps


def _eval_direction(
    dspec,
    flex_items,
    anchored_items,
    *,
    iface_min_lock,
    iface_min_vol,
    iface_max_free_play,
    iface_max_engagement,
    max_steps_per_direction,
    budget,
):
    from build123d import Location

    u = dspec['unit']
    dist = dspec['distance_mm']
    near_seat_limit = min(dist, iface_max_free_play + iface_max_engagement)

    # Full-stroke AABB pre-screen
    delta_full = u * dist
    near_pairs_full = [
        (f_it, a_it)
        for f_it in flex_items
        for a_it in anchored_items
        if _aabb_overlap(f_it['lo'] + np.minimum(0.0, delta_full), f_it['hi'] + np.maximum(0.0, delta_full), a_it['lo'], a_it['hi'])
    ]
    if not near_pairs_full:
        return {
            'label': dspec['label'],
            'vector': [round(float(c), 7) for c in u],
            'distance_mm': dist,
            'status': 'fail',
            'reason': 'free_withdrawal',
            'path_proven_open': True,
            'method': 'aabb_disjoint_bound',
            'evidence': {
                'at_travel_mm': None,
                'first_contact_mm': None,
                'first_contact_bracket_mm': None,
                'near_seat_passed': False,
                'interference_volume_mm3': 0.0,
                'lock_depth_mm': 0.0,
                'margin_mm': round(-iface_min_lock, 6),
                'steps_evaluated': 0,
            },
        }

    if len(near_pairs_full) > MAX_PAIRS_PER_INTERFACE:
        return {
            'label': dspec['label'],
            'vector': [round(float(c), 7) for c in u],
            'distance_mm': dist,
            'status': 'fail',
            'reason': 'complexity_cap_exceeded',
            'path_proven_open': False,
            'method': 'untested_complexity_cap',
            'evidence': {
                'at_travel_mm': None,
                'first_contact_mm': None,
                'first_contact_bracket_mm': None,
                'near_seat_passed': False,
                'interference_volume_mm3': 0.0,
                'lock_depth_mm': 0.0,
                'margin_mm': round(-iface_min_lock, 6),
                'steps_evaluated': 0,
            },
        }

    # Near-seat AABB screen for [0, near_seat_limit]
    delta_near = u * near_seat_limit
    near_pairs_seat = [
        (f_it, a_it)
        for f_it, a_it in near_pairs_full
        if _aabb_overlap(f_it['lo'] + np.minimum(0.0, delta_near), f_it['hi'] + np.maximum(0.0, delta_near), a_it['lo'], a_it['hi'])
    ]

    # Fast-path early witness for close-contact zero-adhesion locks:
    # Probe a small near-seat witness (~1 mm or ~3x min_lock_mm) first, back-project the
    # blocked piece of flex to rest pose, and verify continuous macroscopic contact within
    # max_free_play (works for thin heads while rejecting unrelated rubs and disjoint grazes).
    # Falls back lazily to full stepping + prism sweep whenever fast path does not prove lock.
    shallow_floor = min(MIN_SHALLOW_CONTACT_DEPTH_MM, 0.5 * iface_min_lock)
    fast_steps = 0
    fast_best = None
    fast_best_near = None
    hit_budget = False
    if near_pairs_seat:
        t_witness = min(near_seat_limit, max(3.0 * iface_min_lock, min(1.6, near_seat_limit)))
        t_close = min(iface_max_free_play, 0.15) if iface_max_free_play > 1e-6 else 0.0
        for f_it, a_it in near_pairs_seat:
            moved_w = f_it['solid'].moved(Location((float(u[0] * t_witness), float(u[1] * t_witness), float(u[2] * t_witness))))
            pieces_w = _intersect_solids(moved_w, a_it['solid'], budget)
            if pieces_w is None:
                hit_budget = True
                break
            fast_steps += 1
            v_w, d_w = _hydraulic_metrics(pieces_w)
            w_solid = _witness_solid(pieces_w)
            if v_w > 1e-6 and w_solid is not None:
                cand_w = (d_w, v_w, t_witness, a_it['name'], f_it['name'], f_it['solid'], a_it['solid'], w_solid)
                if fast_best is None or d_w > fast_best[0] or (d_w == fast_best[0] and v_w > fast_best[1]):
                    fast_best = cand_w
                if d_w >= shallow_floor and t_witness <= iface_max_free_play + 1e-6:
                    if fast_best_near is None or d_w > fast_best_near[0] or (d_w == fast_best_near[0] and v_w > fast_best_near[1]):
                        fast_best_near = cand_w
            if not (d_w >= iface_min_lock and v_w >= iface_min_vol and w_solid is not None):
                continue

            f_witness = _backproject_witness(w_solid, u, t_witness)
            # Fast shortcut at t_close <= iface_max_free_play with continuity check at midpoint
            if t_close > 1e-6 and t_close < t_witness - 1e-6:
                moved_c = f_witness.moved(Location((float(u[0] * t_close), float(u[1] * t_close), float(u[2] * t_close))))
                pieces_c = _intersect_solids(moved_c, a_it['solid'], budget)
                if pieces_c is None:
                    hit_budget = True
                    break
                fast_steps += 1
                v_c, d_c = _hydraulic_metrics(pieces_c)
                if v_c > 1e-6 and d_c >= MIN_NEAR_SEAT_DEPTH_MM:
                    w_c = _witness_solid(pieces_c)
                    has_gap, hit_b = _has_feature_gap(w_c, w_solid, a_it['solid'], u, budget)
                    fast_steps += 1
                    if hit_b:
                        hit_budget = True
                        break
                    if not has_gap:
                        return {
                            'label': dspec['label'],
                            'vector': [round(float(c), 7) for c in u],
                            'distance_mm': dist,
                            'status': 'pass',
                            'reason': 'locked',
                            'path_proven_open': False,
                            'method': 'fast_witness_brep_translation',
                            'evidence': {
                                'at_travel_mm': round(float(t_witness), 6),
                                'first_contact_mm': round(float(t_close), 6),
                                'first_contact_bracket_mm': [0.0, round(float(t_close), 6)],
                                'near_seat_passed': True,
                                'interference_volume_mm3': round(v_w, 6),
                                'lock_depth_mm': round(d_w, 6),
                                'margin_mm': round(d_w - iface_min_lock, 6),
                                'anchored_body': a_it['name'],
                                'flex_body': f_it['name'],
                                'steps_evaluated': fast_steps,
                            },
                        }
                # Check full free-play limit if t_close did not already clear it
                outcome, fc_lo, fc_hi, ns_steps = _verify_witness_near_seat(
                    f_witness, a_it['solid'], w_solid, t_witness, u, iface_max_free_play, budget
                )
                fast_steps += ns_steps
                if outcome == 'budget':
                    hit_budget = True
                    break
                if outcome == 'near_seat' and fc_hi <= iface_max_free_play + 1e-6:
                    return {
                        'label': dspec['label'],
                        'vector': [round(float(c), 7) for c in u],
                        'distance_mm': dist,
                        'status': 'pass',
                        'reason': 'locked',
                        'path_proven_open': False,
                        'method': 'fast_witness_brep_translation',
                        'evidence': {
                            'at_travel_mm': round(float(t_witness), 6),
                            'first_contact_mm': round(float(fc_hi), 6),
                            'first_contact_bracket_mm': [round(float(fc_lo), 6), round(float(fc_hi), 6)],
                            'near_seat_passed': True,
                            'interference_volume_mm3': round(v_w, 6),
                            'lock_depth_mm': round(d_w, 6),
                            'margin_mm': round(d_w - iface_min_lock, 6),
                            'anchored_body': a_it['name'],
                            'flex_body': f_it['name'],
                            'steps_evaluated': fast_steps,
                        },
                    }
            elif t_witness <= iface_max_free_play + 1e-6:
                # The whole piece, since a thin lip is met before the slice of it caught at full travel.
                fc_lo, fc_hi = _bracket_first_contact(f_it['solid'], a_it['solid'], u, 0.0, t_witness, budget)
                return {
                    'label': dspec['label'],
                    'vector': [round(float(c), 7) for c in u],
                    'distance_mm': dist,
                    'status': 'pass',
                    'reason': 'locked',
                    'path_proven_open': False,
                    'method': 'fast_witness_brep_translation',
                    'evidence': {
                        'at_travel_mm': round(float(t_witness), 6),
                        'first_contact_mm': round(float(fc_hi), 6),
                        'first_contact_bracket_mm': [round(float(fc_lo), 6), round(float(fc_hi), 6)],
                        'near_seat_passed': True,
                        'interference_volume_mm3': round(v_w, 6),
                        'lock_depth_mm': round(d_w, 6),
                        'margin_mm': round(d_w - iface_min_lock, 6),
                        'anchored_body': a_it['name'],
                        'flex_body': f_it['name'],
                        'steps_evaluated': fast_steps,
                    },
                }

    def _scan_window(pairs, t_min, t_max, step_cap, stop_on_lock=False):
        best_any = None   # (depth, vol, t, a_name, f_name, f_solid, a_solid, witness_solid)
        best_near = None  # deepest witness with depth >= shallow_floor verified near seat
        steps = 0
        per_pair = max(4, step_cap // max(1, len(pairs)))
        for f_it, a_it in pairs:
            travels = _candidate_travels(f_it, a_it, u, t_min, t_max, iface_min_lock, per_pair)
            for t in travels:
                moved = f_it['solid'].moved(Location((float(u[0] * t), float(u[1] * t), float(u[2] * t))))
                pieces = _intersect_solids(moved, a_it['solid'], budget)
                if pieces is None:
                    return best_any, best_near, steps, True
                steps += 1
                v, d = _hydraulic_metrics(pieces)
                if v > 1e-6:
                    w_solid = _witness_solid(pieces)
                    if w_solid is None:
                        continue
                    cand = (d, v, t, a_it['name'], f_it['name'], f_it['solid'], a_it['solid'], w_solid)
                    if best_any is None or d > best_any[0] or (d == best_any[0] and v > best_any[1]):
                        best_any = cand
                    if d >= shallow_floor:
                        is_near = False
                        if t <= iface_max_free_play + 1e-6:
                            is_near = True
                        elif iface_max_free_play > 1e-6 and (
                            best_near is None or d > best_near[0] or (d == best_near[0] and v > best_near[1])
                        ):
                            f_w = _backproject_witness(w_solid, u, t)
                            moved_fp = f_w.moved(Location((float(u[0] * iface_max_free_play), float(u[1] * iface_max_free_play), float(u[2] * iface_max_free_play))))
                            pieces_fp = _intersect_solids(moved_fp, a_it['solid'], budget)
                            if pieces_fp is None:
                                return best_any, best_near, steps, True
                            steps += 1
                            v_fp, d_fp = _hydraulic_metrics(pieces_fp)
                            if v_fp > 1e-6 and d_fp >= MIN_NEAR_SEAT_DEPTH_MM:
                                w_fp = _witness_solid(pieces_fp)
                                has_gap, hit_b = _has_feature_gap(w_fp, w_solid, a_it['solid'], u, budget)
                                steps += 1
                                if hit_b:
                                    return best_any, best_near, steps, True
                                if not has_gap:
                                    is_near = True
                        if is_near and (best_near is None or d > best_near[0] or (d == best_near[0] and v > best_near[1])):
                            best_near = cand
                        if stop_on_lock and is_near and d >= iface_min_lock and v >= iface_min_vol:
                            return best_any, best_near, steps, False
        return best_any, best_near, steps, False

    if hit_budget:
        best_any, best_near, steps_evaluated = fast_best, fast_best_near, fast_steps
    else:
        best_any, best_near, scan_steps, hit_budget = _scan_window(near_pairs_seat, 0.0, near_seat_limit, max_steps_per_direction, stop_on_lock=True)
        steps_evaluated = fast_steps + scan_steps
        if fast_best is not None and (best_any is None or fast_best[0] > best_any[0] or (fast_best[0] == best_any[0] and fast_best[1] > best_any[1])):
            best_any = fast_best
        if fast_best_near is not None and (best_near is None or fast_best_near[0] > best_near[0] or (fast_best_near[0] == best_near[0] and fast_best_near[1] > best_near[1])):
            best_near = fast_best_near
    best = best_near if best_near is not None else best_any
    method = 'sampled_brep_translation_witness' if best is not None else 'sampled_brep_translation_no_witness'
    prism_all_disjoint = False

    # Face-prism fallback inside near-seat window if sampled stepping found no sufficient lock
    if not hit_budget and near_pairs_seat and not (best is not None and best[0] >= iface_min_lock and best[1] >= iface_min_vol):
        all_disjoint = True
        for f_it, a_it in near_pairs_seat:
            p_status, witness = _prism_sweep_check(f_it['solid'], a_it['solid'], u, near_seat_limit, budget)
            if budget.exhausted:
                hit_budget = True
                all_disjoint = False
                break
            if p_status == 'witness' and witness is not None:
                all_disjoint = False
                v, d, t_star = witness
                if best is None or d > best[0] or (d == best[0] and v > best[1]):
                    moved_p = f_it['solid'].moved(Location((float(u[0] * t_star), float(u[1] * t_star), float(u[2] * t_star))))
                    p_pieces = _intersect_solids(moved_p, a_it['solid'], budget)
                    w_p = _witness_solid(p_pieces) if p_pieces else None
                    cand_p = (d, v, t_star, a_it['name'], f_it['name'], f_it['solid'], a_it['solid'], w_p)
                    if best_near is None:
                        best = cand_p
                        method = 'brep_prism_guided_witness'
                    elif t_star <= iface_max_free_play + 1e-6 and d >= shallow_floor:
                        best = cand_p
                        best_near = cand_p
                        method = 'brep_prism_guided_witness'
            elif p_status != 'disjoint':
                all_disjoint = False
        prism_all_disjoint = all_disjoint and (best is None)

    if hit_budget and not (best is not None and best[0] >= iface_min_lock and best[1] >= iface_min_vol):
        return {
            'label': dspec['label'],
            'vector': [round(float(c), 7) for c in u],
            'distance_mm': dist,
            'status': 'fail',
            'reason': 'untested_budget_exceeded',
            'path_proven_open': False,
            'method': 'untested_budget_cap',
            'evidence': {
                'at_travel_mm': round(float(best[2]), 6) if best is not None else None,
                'first_contact_mm': None,
                'first_contact_bracket_mm': None,
                'near_seat_passed': False,
                'interference_volume_mm3': round(best[1], 6) if best is not None else 0.0,
                'lock_depth_mm': round(best[0], 6) if best is not None else 0.0,
                'margin_mm': round((best[0] if best is not None else 0.0) - iface_min_lock, 6),
                'steps_evaluated': steps_evaluated,
            },
        }

    # If we found an interference witness in the near-seat window, back-project the witness
    # to rest pose and verify continuous near-seat engagement against a_solid.
    if best is not None:
        best_depth, best_vol, best_travel, a_name, f_name, f_solid, a_solid, w_solid = best
        f_probe = _backproject_witness(w_solid, u, best_travel) if w_solid is not None else f_solid
        outcome, fc_lo, fc_hi, ns_steps = _verify_witness_near_seat(
            f_probe, a_solid, w_solid, best_travel, u, iface_max_free_play, budget
        )
        steps_evaluated += ns_steps
        if outcome == 'budget':
            return {
                'label': dspec['label'],
                'vector': [round(float(c), 7) for c in u],
                'distance_mm': dist,
                'status': 'fail',
                'reason': 'untested_budget_exceeded',
                'path_proven_open': False,
                'method': 'untested_budget_cap',
                'evidence': {
                    'at_travel_mm': round(float(best_travel), 6),
                    'first_contact_mm': None,
                    'first_contact_bracket_mm': None,
                    'near_seat_passed': False,
                    'interference_volume_mm3': round(best_vol, 6),
                    'lock_depth_mm': round(best_depth, 6),
                    'margin_mm': round(best_depth - iface_min_lock, 6),
                    'anchored_body': a_name,
                    'flex_body': f_name,
                    'steps_evaluated': steps_evaluated,
                },
            }

        near_seat_ok = (outcome == 'near_seat') and (fc_hi <= iface_max_free_play + 1e-6)
        near_seat_uncertain = (outcome == 'uncertain') or ((not near_seat_ok) and (fc_lo <= iface_max_free_play + 1e-6))
        depth_vol_ok = (best_depth >= iface_min_lock) and (best_vol >= iface_min_vol)

        if depth_vol_ok and near_seat_ok:
            status, reason = 'pass', 'locked'
        elif near_seat_uncertain and best_depth >= shallow_floor:
            status, reason = 'fail', 'uncertain_free_play'
        elif not near_seat_ok:
            status, reason = 'fail', 'excessive_free_play'
        elif best_depth >= shallow_floor:
            # Real near-seat contact whose conservative 2*V/A lower bound is below min_lock_mm
            # (or whose volume is below min_lock_volume_mm3 for a small stud) does not prove slop.
            status, reason = 'fail', 'shallow_contact'
        else:
            status, reason = 'fail', 'contact_slop_below_lock_threshold'

        return {
            'label': dspec['label'],
            'vector': [round(float(c), 7) for c in u],
            'distance_mm': dist,
            'status': status,
            'reason': reason,
            'path_proven_open': False,
            'method': method,
            'evidence': {
                'at_travel_mm': round(float(best_travel), 6),
                'first_contact_mm': round(float(fc_hi), 6),
                'first_contact_bracket_mm': [round(float(fc_lo), 6), round(float(fc_hi), 6)],
                'near_seat_passed': near_seat_ok,
                'interference_volume_mm3': round(best_vol, 6),
                'lock_depth_mm': round(best_depth, 6),
                'margin_mm': round(best_depth - iface_min_lock, 6),
                'anchored_body': a_name,
                'flex_body': f_name,
                'steps_evaluated': steps_evaluated,
            },
        }

    # No interference found in near-seat window [0, near_seat_limit].
    # Probe distant window (near_seat_limit, dist] if applicable to detect distant obstacles (excessive free play).
    distant_witness = None
    if dist > near_seat_limit + 1e-6 and not budget.exhausted:
        d_best, _, d_steps, _ = _scan_window(near_pairs_full, near_seat_limit, dist, max(6, max_steps_per_direction // 2))
        steps_evaluated += d_steps
        if d_best is not None:
            d_depth, d_vol, d_travel, d_aname, d_fname, d_fsolid, d_asolid, d_wsolid = d_best
            d_probe = _backproject_witness(d_wsolid, u, d_travel) if d_wsolid is not None else d_fsolid
            dfc_lo, dfc_hi = _bracket_first_contact(d_probe, d_asolid, u, near_seat_limit, d_travel, budget)
            distant_witness = {
                'at_travel_mm': round(float(d_travel), 6),
                'first_contact_mm': round(float(dfc_hi), 6),
                'first_contact_bracket_mm': [round(float(dfc_lo), 6), round(float(dfc_hi), 6)],
                'interference_volume_mm3': round(d_vol, 6),
                'lock_depth_mm': round(d_depth, 6),
                'anchored_body': d_aname,
                'flex_body': d_fname,
            }
            return {
                'label': dspec['label'],
                'vector': [round(float(c), 7) for c in u],
                'distance_mm': dist,
                'status': 'fail',
                'reason': 'excessive_free_play',
                'path_proven_open': False,
                'method': 'sampled_brep_translation_witness',
                'evidence': {
                    'at_travel_mm': None,
                    'first_contact_mm': distant_witness['first_contact_mm'],
                    'first_contact_bracket_mm': distant_witness['first_contact_bracket_mm'],
                    'near_seat_passed': False,
                    'interference_volume_mm3': 0.0,
                    'lock_depth_mm': 0.0,
                    'margin_mm': round(-iface_min_lock, 6),
                    'distant_witness': distant_witness,
                    'steps_evaluated': steps_evaluated,
                },
            }

    # Distinguish proven open path vs uncertain (sampled with no witness)
    if not near_pairs_seat and dist <= near_seat_limit + 1e-6:
        return {
            'label': dspec['label'],
            'vector': [round(float(c), 7) for c in u],
            'distance_mm': dist,
            'status': 'fail',
            'reason': 'free_withdrawal',
            'path_proven_open': True,
            'method': 'aabb_disjoint_bound',
            'evidence': {
                'at_travel_mm': None,
                'first_contact_mm': None,
                'first_contact_bracket_mm': None,
                'near_seat_passed': False,
                'interference_volume_mm3': 0.0,
                'lock_depth_mm': 0.0,
                'margin_mm': round(-iface_min_lock, 6),
                'steps_evaluated': steps_evaluated,
            },
        }

    if prism_all_disjoint:
        return {
            'label': dspec['label'],
            'vector': [round(float(c), 7) for c in u],
            'distance_mm': dist,
            'status': 'fail',
            'reason': 'free_withdrawal',
            'path_proven_open': True,
            'method': 'brep_prism_sweep_disjoint',
            'evidence': {
                'at_travel_mm': None,
                'first_contact_mm': None,
                'first_contact_bracket_mm': None,
                'near_seat_passed': False,
                'interference_volume_mm3': 0.0,
                'lock_depth_mm': 0.0,
                'margin_mm': round(-iface_min_lock, 6),
                'steps_evaluated': steps_evaluated,
            },
        }

    return {
        'label': dspec['label'],
        'vector': [round(float(c), 7) for c in u],
        'distance_mm': dist,
        'status': 'fail',
        'reason': 'uncertain_no_witness_found',
        'path_proven_open': False,
        'method': 'sampled_brep_translation_no_witness',
        'evidence': {
            'at_travel_mm': None,
            'first_contact_mm': None,
            'first_contact_bracket_mm': None,
            'near_seat_passed': False,
            'interference_volume_mm3': 0.0,
            'lock_depth_mm': 0.0,
            'margin_mm': round(-iface_min_lock, 6),
            'steps_evaluated': steps_evaluated,
        },
    }


def _pick_top_reason(failed_dirs):
    reasons = {r['reason'] for r in failed_dirs}
    if reasons == {'contact_slop_below_lock_threshold'}:
        return 'contact_slop_below_lock_threshold'
    if reasons == {'excessive_free_play'}:
        return 'excessive_free_play'
    if 'free_withdrawal' in reasons:
        return 'free_withdrawal'
    if 'excessive_free_play' in reasons:
        return 'excessive_free_play'
    if 'contact_slop_below_lock_threshold' in reasons:
        return 'contact_slop_below_lock_threshold'
    if 'untested_budget_exceeded' in reasons:
        return 'untested_budget_exceeded'
    if 'uncertain_free_play' in reasons:
        return 'uncertain_free_play'
    if 'uncertain_no_witness_found' in reasons:
        return 'uncertain_no_witness_found'
    if 'shallow_contact' in reasons:
        return 'shallow_contact'
    return failed_dirs[0]['reason']


def _label_flex_components(flex_items):
    """Assign deterministic component labels to each disconnected positive-volume flex solid."""
    by_name = {}
    for item in flex_items:
        by_name.setdefault(item['name'], []).append(item)
    ordered = []
    seen = set()
    for item in flex_items:
        name = item['name']
        if name in seen:
            continue
        seen.add(name)
        group = by_name[name]
        if len(group) == 1:
            it = group[0]
            try:
                vol = float(it['solid'].volume)
            except Exception:
                vol = 0.0
            ordered.append({**it, 'component': name, 'component_index': 1, 'volume_mm3': round(vol, 3)})
        else:
            sorted_group = sorted(
                group,
                key=lambda x: (
                    round(float(x['lo'][0]), 3),
                    round(float(x['lo'][1]), 3),
                    round(float(x['lo'][2]), 3),
                    round(float(x['hi'][0]), 3),
                    round(float(x['hi'][1]), 3),
                    round(float(x['hi'][2]), 3),
                ),
            )
            for idx, it in enumerate(sorted_group, start=1):
                try:
                    vol = float(it['solid'].volume)
                except Exception:
                    vol = 0.0
                ordered.append({**it, 'component': f'{name}#{idx}', 'component_index': idx, 'volume_mm3': round(vol, 3)})
    return ordered


def _aggregate_component_direction(dspec, comp_results, iface_min_lock):
    """Aggregate one direction across all disconnected flex components.

    A direction passes ONLY when every disconnected positive-volume flex component passes it;
    one locked sibling cannot vouch for an unretained or wrong-axis sibling.
    """
    total = len(comp_results)
    failed = [(comp, row) for comp, row in comp_results if row['status'] != 'pass']
    passed = total - len(failed)
    if not failed:
        # Worst-case (minimum lock depth, maximum first contact) across components
        worst_comp, worst_row = min(
            comp_results,
            key=lambda pair: (
                pair[1].get('evidence', {}).get('lock_depth_mm', 0.0),
                -(pair[1].get('evidence', {}).get('first_contact_mm') or 0.0),
            ),
        )
        first_contacts = [
            row['evidence']['first_contact_mm']
            for _, row in comp_results
            if row.get('evidence', {}).get('first_contact_mm') is not None
        ]
        ev = dict(worst_row.get('evidence') or {})
        ev['flex_component'] = worst_comp['component']
        ev['components_passed'] = passed
        ev['components_total'] = total
        ev['min_lock_depth_mm'] = ev.get('lock_depth_mm', 0.0)
        if first_contacts:
            ev['max_first_contact_mm'] = max(first_contacts)
        return {
            **worst_row,
            'evidence': ev,
        }

    top_reason = _pick_top_reason([row for _, row in failed])
    primary_comp, primary_row = next(
        ((comp, row) for comp, row in failed if row['reason'] == top_reason),
        failed[0],
    )
    ev = dict(primary_row.get('evidence') or {})
    ev['flex_component'] = primary_comp['component']
    ev['components_passed'] = passed
    ev['components_total'] = total
    ev['failed_components'] = [comp['component'] for comp, _ in failed]
    return {
        'label': dspec['label'],
        'vector': primary_row['vector'],
        'distance_mm': primary_row['distance_mm'],
        'status': 'fail',
        'reason': top_reason,
        'path_proven_open': any(bool(row.get('path_proven_open')) for _, row in failed),
        'method': primary_row['method'],
        'failed_components': [comp['component'] for comp, _ in failed],
        'evidence': ev,
    }


def verify_interface(
    interface,
    solids,
    *,
    min_lock_mm=MIN_LOCK_MM,
    min_lock_volume_mm3=MIN_LOCK_VOLUME_MM3,
    max_initial_overlap_mm3=MAX_INITIAL_OVERLAP_MM3,
    max_initial_depth_mm=MAX_INITIAL_DEPTH_MM,
    max_free_play_mm=MAX_FREE_PLAY_MM,
    max_engagement_travel_mm=MAX_ENGAGEMENT_TRAVEL_MM,
    default_distance_mm=10.0,
    max_steps_per_direction=MAX_STEPS_PER_DIRECTION,
    max_directions_per_interface=MAX_DIRECTIONS_PER_INTERFACE,
    max_total_boolean_ops=MAX_TOTAL_BOOLEAN_OPS,
    _budget=None,
):
    """Verify positive near-seat geometric lock for one declared anchored/flex interface."""
    if not isinstance(interface, dict):
        return {
            'name': 'unnamed',
            'status': 'fail',
            'reason': 'invalid_interface',
            'says': 'Interface declaration must be a dictionary with anchored, flex, and directions.',
            'fix': 'Provide {"anchored": ..., "flex": ..., "directions": [...]} for each interface.',
        }

    anchored_names = interface.get('anchored')
    flex_names = interface.get('flex')
    name = interface.get('name')
    if not isinstance(name, str) or not name.strip():
        a_lbl = anchored_names if isinstance(anchored_names, str) else ','.join(map(str, anchored_names or []))
        f_lbl = flex_names if isinstance(flex_names, str) else ','.join(map(str, flex_names or []))
        name = f'{a_lbl}:{f_lbl}'
    kind = interface.get('kind')
    base_result = {
        'name': name,
        **({'kind': str(kind)} if isinstance(kind, str) and kind.strip() else {}),
        'anchored': [anchored_names] if isinstance(anchored_names, str) else (list(anchored_names) if isinstance(anchored_names, (list, tuple)) else []),
        'flex': [flex_names] if isinstance(flex_names, str) else (list(flex_names) if isinstance(flex_names, (list, tuple)) else []),
    }

    if not isinstance(solids, dict):
        return {
            **base_result,
            'status': 'fail',
            'reason': 'invalid_interface',
            'says': 'solids must be a dictionary mapping body names to BRep solids.',
            'fix': 'Pass assembled BRep solids in a dict {name: solid}.',
        }

    # Validate engine floors & reject any interface attempting to weaken engine thresholds
    if not (_number(min_lock_mm) and min_lock_mm > 0 and _number(min_lock_volume_mm3) and min_lock_volume_mm3 > 0):
        return {**base_result, 'status': 'fail', 'reason': 'invalid_interface', 'says': 'Engine min_lock_mm and min_lock_volume_mm3 must be positive finite numbers.', 'fix': 'Provide positive engine thresholds.'}
    if not (_number(max_free_play_mm) and 0.0 <= max_free_play_mm <= MAX_DISTANCE_MM and _number(max_engagement_travel_mm) and 0.0 < max_engagement_travel_mm <= MAX_DISTANCE_MM):
        return {**base_result, 'status': 'fail', 'reason': 'invalid_interface', 'says': 'Engine max_free_play_mm and max_engagement_travel_mm must be finite and within bounds.', 'fix': 'Set valid near-seat free-play and engagement limits.'}

    raw_min_lock = interface.get('min_lock_mm', min_lock_mm)
    raw_min_vol = interface.get('min_lock_volume_mm3', min_lock_volume_mm3)
    raw_free_play = interface.get('max_free_play_mm', max_free_play_mm)
    raw_engage = interface.get('max_engagement_travel_mm', max_engagement_travel_mm)
    raw_dist = interface.get('distance_mm', interface.get('travel_mm', default_distance_mm))

    if not (_number(raw_min_lock) and raw_min_lock > 0 and _number(raw_min_vol) and raw_min_vol > 0):
        return {**base_result, 'status': 'fail', 'reason': 'invalid_interface', 'says': f'Interface "{name}" requires positive finite min_lock_mm and min_lock_volume_mm3.', 'fix': 'Set positive finite lock thresholds.'}
    if float(raw_min_lock) < float(min_lock_mm) - 1e-12 or float(raw_min_vol) < float(min_lock_volume_mm3) - 1e-12:
        return {
            **base_result,
            'status': 'fail',
            'reason': 'threshold_below_engine_floor',
            'says': f'Interface "{name}" attempts to lower engine lock floor (got depth={raw_min_lock:g} mm, vol={raw_min_vol:g} mm^3; floors are {min_lock_mm:g} mm, {min_lock_volume_mm3:g} mm^3).',
            'fix': 'Remove per-interface threshold overrides or set them >= the engine floors.',
        }
    if not (_number(raw_free_play) and 0.0 <= float(raw_free_play) <= MAX_DISTANCE_MM):
        return {**base_result, 'status': 'fail', 'reason': 'invalid_interface', 'says': f'Interface "{name}" requires finite max_free_play_mm in [0, {MAX_DISTANCE_MM:g}].', 'fix': 'Set a nonnegative finite max_free_play_mm.'}
    if float(raw_free_play) > float(max_free_play_mm) + 1e-12:
        return {
            **base_result,
            'status': 'fail',
            'reason': 'threshold_below_engine_floor',
            'says': f'Interface "{name}" attempts to raise max_free_play_mm ({raw_free_play:g} mm) above engine cap ({max_free_play_mm:g} mm).',
            'fix': 'Keep max_free_play_mm at or below the engine cap.',
        }
    if not (_number(raw_engage) and 0.0 < float(raw_engage) <= float(max_engagement_travel_mm) + 1e-12):
        return {
            **base_result,
            'status': 'fail',
            'reason': 'threshold_below_engine_floor',
            'says': f'Interface "{name}" max_engagement_travel_mm must be in (0, {max_engagement_travel_mm:g}].',
            'fix': 'Keep max_engagement_travel_mm positive and at or below the engine cap.',
        }
    if not (_number(raw_dist) and 0.0 < float(raw_dist) <= MAX_DISTANCE_MM):
        return {**base_result, 'status': 'fail', 'reason': 'invalid_interface', 'says': f'Interface "{name}" distance_mm must be in (0, {MAX_DISTANCE_MM:g}].', 'fix': 'Set a positive finite withdrawal distance.'}

    iface_min_lock = float(raw_min_lock)
    iface_min_vol = float(raw_min_vol)
    iface_max_free_play = float(raw_free_play)
    iface_max_engagement = float(raw_engage)
    iface_dist = float(raw_dist)

    anchored_items, anch_meta, err = _extract_side(anchored_names, solids, 'anchored')
    if err:
        return {**base_result, 'status': 'fail', 'reason': err[0], 'says': err[1], 'fix': 'Provide unique, unambiguous closed BRep solids for every declared anchored body.'}
    flex_items, flex_meta, err = _extract_side(flex_names, solids, 'flex')
    if err:
        return {**base_result, 'status': 'fail', 'reason': err[0], 'says': err[1], 'fix': 'Provide unique, unambiguous closed BRep solids for every declared flex body.'}

    # Reject same body or alias appearing on both anchored and flex sides
    shared_keys = anch_meta['keys'] & flex_meta['keys']
    shared_ids = anch_meta['shape_ids'] & flex_meta['shape_ids']
    if shared_keys or shared_ids:
        return {
            **base_result,
            'status': 'fail',
            'reason': 'same_body_both_sides',
            'says': f'Interface "{name}" declares the same body or solid instance on both anchored and flex sides ({sorted(shared_keys) or "shared shape"}).',
            'fix': 'Declare distinct BRep bodies for anchored and flex sides.',
        }

    directions, err = _parse_directions(interface.get('directions'), iface_dist, max_directions_per_interface)
    if err:
        return {**base_result, 'status': 'fail', 'reason': err[0], 'says': err[1], 'fix': 'Declare unique nonzero signed withdrawal directions and distances within (0, 250] mm.'}

    budget = _budget if _budget is not None else _Budget(max_total_boolean_ops)

    # 1. Rest-pose initial overlap gate (t = 0)
    rest_vol = 0.0
    rest_depth = 0.0
    overlap_pair = None
    for f_it in flex_items:
        for a_it in anchored_items:
            if not _aabb_overlap(f_it['lo'], f_it['hi'], a_it['lo'], a_it['hi']):
                continue
            pieces = _intersect_solids(f_it['solid'], a_it['solid'], budget)
            if pieces is None:
                return {
                    **base_result,
                    'status': 'fail',
                    'reason': 'untested_budget_exceeded',
                    'failure_kind': 'insufficient_checking',
                    'directions': [],
                    'says': f'Interface "{name}" exceeded the aggregate BRep boolean budget during rest-pose overlap checking (no geometric defect proven).',
                    'fix': 'Reduce assembly solid count, interface count, or raise max_total_boolean_ops and re-run verification.',
                }
            v, d = _hydraulic_metrics(pieces)
            if v > 0.0:
                rest_vol += v
                if d > rest_depth:
                    rest_depth = d
                    overlap_pair = (a_it['name'], f_it['name'])

    init_ok = (rest_vol <= max_initial_overlap_mm3) and (rest_depth <= max_initial_depth_mm)
    initial_overlap = {
        'volume_mm3': round(rest_vol, 6),
        'depth_mm': round(rest_depth, 6),
        'passed': init_ok,
        **({'pair': list(overlap_pair)} if overlap_pair else {}),
    }
    if not init_ok:
        return {
            **base_result,
            'status': 'fail',
            'reason': 'initial_overlap',
            'initial_overlap': initial_overlap,
            'directions': [],
            'says': f'Interface "{name}" has rest-pose volumetric overlap ({rest_vol:.3f} mm^3, depth {rest_depth:.3f} mm); boolean cut bodies cleanly before verifying mechanical lock.',
            'fix': 'Boolean-subtract the flex and anchored bodies so they meet with zero or positive clearance at rest (no overlapping volume).',
        }

    # 2. Evaluate each demanded signed withdrawal direction.
    # Each disconnected positive-volume flex component is checked independently so one locked
    # sibling cannot vouch for an unretained or wrong-axis sibling.
    labeled_flex = _label_flex_components(flex_items)
    comp_rows = None
    if len(labeled_flex) == 1:
        dir_rows = [
            _eval_direction(
                dspec,
                labeled_flex,
                anchored_items,
                iface_min_lock=iface_min_lock,
                iface_min_vol=iface_min_vol,
                iface_max_free_play=iface_max_free_play,
                iface_max_engagement=iface_max_engagement,
                max_steps_per_direction=max_steps_per_direction,
                budget=budget,
            )
            for dspec in directions
        ]
    else:
        per_comp_dirs = []
        comp_rows = []
        for comp in labeled_flex:
            c_dirs = [
                _eval_direction(
                    dspec,
                    [comp],
                    anchored_items,
                    iface_min_lock=iface_min_lock,
                    iface_min_vol=iface_min_vol,
                    iface_max_free_play=iface_max_free_play,
                    iface_max_engagement=iface_max_engagement,
                    max_steps_per_direction=max_steps_per_direction,
                    budget=budget,
                )
                for dspec in directions
            ]
            per_comp_dirs.append((comp, c_dirs))
            c_failed = [r for r in c_dirs if r['status'] != 'pass']
            c_reason = 'locked' if not c_failed else _pick_top_reason(c_failed)
            c_entry = {
                'component': comp['component'],
                'body': comp['name'],
                'index': comp['component_index'],
                'volume_mm3': comp['volume_mm3'],
                'status': 'pass' if not c_failed else 'fail',
                'reason': c_reason,
                'failed_directions': [r['label'] for r in c_failed],
                'directions': c_dirs,
            }
            if c_failed:
                c_entry['failure_kind'] = 'insufficient_checking' if c_reason in INCONCLUSIVE_REASONS else 'geometric_defect'
            comp_rows.append(c_entry)
        dir_rows = [
            _aggregate_component_direction(
                dspec,
                [(comp, c_dirs[i]) for comp, c_dirs in per_comp_dirs],
                iface_min_lock,
            )
            for i, dspec in enumerate(directions)
        ]

    failed_dirs = [r for r in dir_rows if r['status'] != 'pass']
    comp_extra = {'flex_component_count': len(labeled_flex)}
    if comp_rows is not None:
        comp_extra['components'] = comp_rows

    if not failed_dirs:
        if len(labeled_flex) > 1:
            pass_says = (
                f'Interface "{name}" has positive near-seat geometric lock for all {len(labeled_flex)} disconnected '
                f'flex components in all {len(dir_rows)}/{len(dir_rows)} demanded withdrawal directions '
                f'(first contact <= {iface_max_free_play:g} mm, depth >= {iface_min_lock:g} mm, '
                f'volume >= {iface_min_vol:g} mm^3, zero assumed adhesion).'
            )
        else:
            pass_says = (
                f'Interface "{name}" has positive near-seat geometric lock in all {len(dir_rows)}/{len(dir_rows)} '
                f'demanded withdrawal directions (first contact <= {iface_max_free_play:g} mm, '
                f'depth >= {iface_min_lock:g} mm, volume >= {iface_min_vol:g} mm^3, zero assumed adhesion).'
            )
        return {
            **base_result,
            **comp_extra,
            'status': 'pass',
            'reason': 'locked',
            'initial_overlap': initial_overlap,
            'directions': dir_rows,
            'says': pass_says,
        }

    top_reason = _pick_top_reason(failed_dirs)
    failed_comps = [c for c in (comp_rows or []) if c['status'] != 'pass']
    comp_note = ''
    if failed_comps:
        c_names = ', '.join(c['component'] for c in failed_comps[:6])
        if len(failed_comps) > 6:
            c_names += f', +{len(failed_comps) - 6} more'
        comp_note = f' across {len(failed_comps)}/{len(labeled_flex)} disconnected flex components ({c_names})'

    labels = [r['label'] for r in failed_dirs[:6]]
    if top_reason in ('untested_budget_exceeded', 'complexity_cap_exceeded'):
        failure_kind = 'insufficient_checking'
        says = (
            f'Interface "{name}" did not finish verification in {len(failed_dirs)}/{len(dir_rows)} demanded directions'
            f'{comp_note} ({", ".join(labels)}; {top_reason}); no withdrawal escape was shown.'
        )
        fix = (
            'Verification stopped due to compute budget or complexity cap (no geometric defect proven). '
            'Reduce solid/interface count or raise max_total_boolean_ops and re-run before changing geometry.'
        )
    elif top_reason == 'shallow_contact':
        failure_kind = 'insufficient_checking'
        shallow_depths = [
            float(r['evidence']['lock_depth_mm'])
            for r in failed_dirs
            if r.get('reason') == 'shallow_contact' and isinstance(r.get('evidence'), dict) and _number(r['evidence'].get('lock_depth_mm'))
        ]
        depth_note = f' (measured hydraulic depth 2*V/A = {min(shallow_depths):.3f} mm < {iface_min_lock:g} mm floor)' if shallow_depths else ''
        says = (
            f'Interface "{name}" detected real near-seat contact below the conservative 2*V/A proof threshold '
            f'in {len(failed_dirs)}/{len(dir_rows)} demanded directions{comp_note} ({", ".join(labels)}; shallow_contact){depth_note}; '
            'no open escape path or grazing slop was proven.'
        )
        fix = (
            f'Measured contact depth along {", ".join(labels)} is below the conservative 2*V/A >= {iface_min_lock:g} mm proof floor '
            '(2*V/A is a strict lower bound on feature thickness, so shallow dovetails or thin walls can fall below it). '
            'Verify physical retention or deepen the undercut/shoulder if stronger engagement is needed.'
        )
    elif top_reason in ('uncertain_no_witness_found', 'uncertain_free_play'):
        failure_kind = 'insufficient_checking'
        says = (
            f'Interface "{name}" was inconclusive in {len(failed_dirs)}/{len(dir_rows)} demanded directions'
            f'{comp_note} ({", ".join(labels)}; {top_reason}); no open escape path was proven.'
        )
        fix = (
            f'Sampling or contact bracketing along {", ".join(labels)} was inconclusive (no proven open path). '
            'Inspect the seam clearance or increase sampling steps to confirm positive near-seat engagement.'
        )
    else:
        failure_kind = 'geometric_defect'
        says = f'Interface "{name}" failed positive near-seat lock in {len(failed_dirs)}/{len(dir_rows)} demanded directions{comp_note} ({", ".join(labels)}; primary reason: {top_reason}).'
        fix = (
            f'Add a positive near-seat mechanical stop (captive end-cap, wider dovetail shoulder, or insert-through key engaging within {iface_max_free_play:g} mm '
            f'free play with >= {iface_min_lock:g} mm hydraulic lock depth) blocking withdrawal along {", ".join(labels)}'
            + (f' for {len(failed_comps)}/{len(labeled_flex)} failing flex component(s)' if failed_comps else '')
            + '.'
        )
    return {
        **base_result,
        **comp_extra,
        'status': 'fail',
        'reason': top_reason,
        'failure_kind': failure_kind,
        'initial_overlap': initial_overlap,
        'directions': dir_rows,
        'says': says,
        'fix': fix,
    }


def verify_interlocks(
    interfaces,
    solids,
    *,
    min_lock_mm=MIN_LOCK_MM,
    min_lock_volume_mm3=MIN_LOCK_VOLUME_MM3,
    max_initial_overlap_mm3=MAX_INITIAL_OVERLAP_MM3,
    max_initial_depth_mm=MAX_INITIAL_DEPTH_MM,
    max_free_play_mm=MAX_FREE_PLAY_MM,
    max_engagement_travel_mm=MAX_ENGAGEMENT_TRAVEL_MM,
    default_distance_mm=10.0,
    max_steps_per_direction=MAX_STEPS_PER_DIRECTION,
    max_interfaces=MAX_INTERFACES,
    max_directions_per_interface=MAX_DIRECTIONS_PER_INTERFACE,
    max_total_boolean_ops=MAX_TOTAL_BOOLEAN_OPS,
):
    """Verify positive near-seat geometric interlocks across one or more declared interfaces."""
    iface_list = [interfaces] if isinstance(interfaces, dict) else list(interfaces) if isinstance(interfaces, (list, tuple)) else None
    assumptions = {
        'adhesion_assumed': False,
        'min_lock_mm': float(min_lock_mm) if _number(min_lock_mm) else min_lock_mm,
        'min_lock_volume_mm3': float(min_lock_volume_mm3) if _number(min_lock_volume_mm3) else min_lock_volume_mm3,
        'max_initial_overlap_mm3': float(max_initial_overlap_mm3) if _number(max_initial_overlap_mm3) else max_initial_overlap_mm3,
        'max_initial_depth_mm': float(max_initial_depth_mm) if _number(max_initial_depth_mm) else max_initial_depth_mm,
        'max_free_play_mm': float(max_free_play_mm) if _number(max_free_play_mm) else max_free_play_mm,
        'max_engagement_travel_mm': float(max_engagement_travel_mm) if _number(max_engagement_travel_mm) else max_engagement_travel_mm,
        'default_distance_mm': float(default_distance_mm) if _number(default_distance_mm) else default_distance_mm,
        'max_steps_per_direction': int(max_steps_per_direction),
        'max_total_boolean_ops': int(max_total_boolean_ops),
    }
    base_envelope = {
        'requirement': 'interlocks',
        'method': 'sampled_brep_interference_with_aabb_and_prism_bounds',
        'lock_depth_definition': LOCK_DEPTH_DEFINITION,
        'assumptions': assumptions,
        'limits': list(LIMITS),
    }
    if not iface_list:
        return {
            **base_envelope,
            'status': 'fail',
            'interfaces': [],
            'summary': {'total_interfaces': 0, 'passed_interfaces': 0, 'failed_interfaces': 0, 'total_directions': 0, 'locked_directions': 0, 'boolean_ops_used': 0, 'budget_exhausted': False},
            'says': 'No interlock interfaces declared.',
            'fix': 'Declare at least one interface with anchored body, flex body, and signed withdrawal directions.',
        }
    # Aggregate interface & direction count caps:
    # Preserve every declared row and report non-blocking 'not_checked' (complexity_cap_exceeded)
    # unless any declared entry is malformed (true malformed input still fails).
    total_declared_dirs = 0
    for iface in iface_list:
        if isinstance(iface, dict):
            d = iface.get('directions')
            total_declared_dirs += len(AXES) if d == 'axes' else (len(d) if isinstance(d, (list, tuple)) else 0)

    cap_exceeded = (len(iface_list) > max_interfaces) or (total_declared_dirs > MAX_TOTAL_DIRECTIONS)
    if cap_exceeded:
        if len(iface_list) > max_interfaces:
            cap_says = (
                f'Declared {len(iface_list)} interfaces, exceeding cap of {max_interfaces} '
                '(no geometric defect proven).'
            )
            cap_fix = f'Group comparable flex solids or keep declared interlock interfaces to at most {max_interfaces} to run full BRep verification.'
        else:
            cap_says = (
                f'Declared {total_declared_dirs} total directions across {len(iface_list)} interfaces, '
                f'exceeding aggregate cap of {MAX_TOTAL_DIRECTIONS} (no geometric defect proven).'
            )
            cap_fix = f'Group comparable flex solids or keep total declared directions to at most {MAX_TOTAL_DIRECTIONS} to run full BRep verification.'

        cap_rows = []
        malformed_count = 0
        for iface in iface_list:
            if not isinstance(iface, dict):
                malformed_count += 1
                cap_rows.append({
                    'name': 'unnamed',
                    'status': 'fail',
                    'reason': 'invalid_interface',
                    'failure_kind': 'geometric_defect',
                    'directions': [],
                    'says': 'Interface declaration must be a dictionary with anchored, flex, and directions.',
                    'fix': 'Provide {"anchored": ..., "flex": ..., "directions": [...]} for each interface.',
                })
                continue
            anchored_names = iface.get('anchored')
            flex_names = iface.get('flex')
            name = iface.get('name')
            if not isinstance(name, str) or not name.strip():
                a_lbl = anchored_names if isinstance(anchored_names, str) else ','.join(map(str, anchored_names or []))
                f_lbl = flex_names if isinstance(flex_names, str) else ','.join(map(str, flex_names or []))
                name = f'{a_lbl}:{f_lbl}'
            kind = iface.get('kind')
            d_raw = iface.get('directions')
            d_cnt = len(AXES) if d_raw == 'axes' else (len(d_raw) if isinstance(d_raw, (list, tuple)) else 0)
            row = {
                'name': name,
                **({'kind': str(kind)} if isinstance(kind, str) and kind.strip() else {}),
                'anchored': [anchored_names] if isinstance(anchored_names, str) else (list(anchored_names) if isinstance(anchored_names, (list, tuple)) else []),
                'flex': [flex_names] if isinstance(flex_names, str) else (list(flex_names) if isinstance(flex_names, (list, tuple)) else []),
                'status': 'not_checked',
                'reason': 'complexity_cap_exceeded',
                'failure_kind': 'insufficient_checking',
                'declared_directions': d_cnt,
                'directions': [],
                'says': cap_says,
                'fix': cap_fix,
            }
            cap_rows.append(row)

        inconclusive_count = len(cap_rows) - malformed_count
        return {
            **base_envelope,
            'status': 'fail' if malformed_count > 0 else 'not_checked',
            'reason': 'invalid_interface' if malformed_count > 0 else 'complexity_cap_exceeded',
            'failure_kind': 'geometric_defect' if malformed_count > 0 else 'insufficient_checking',
            'interfaces': cap_rows,
            'summary': {
                'total_interfaces': len(cap_rows),
                'declared_interfaces': len(cap_rows),
                'passed_interfaces': 0,
                'failed_interfaces': len(cap_rows),
                'geometric_defect_interfaces': malformed_count,
                'inconclusive_interfaces': inconclusive_count,
                'total_directions': total_declared_dirs,
                'declared_directions': total_declared_dirs,
                'locked_directions': 0,
                'untested_directions': total_declared_dirs,
                'boolean_ops_used': 0,
                'budget_exhausted': False,
            },
            'says': cap_says,
            'fix': cap_fix,
        }

    budget = _Budget(max_total_boolean_ops)
    rows = [
        verify_interface(
            iface,
            solids,
            min_lock_mm=min_lock_mm,
            min_lock_volume_mm3=min_lock_volume_mm3,
            max_initial_overlap_mm3=max_initial_overlap_mm3,
            max_initial_depth_mm=max_initial_depth_mm,
            max_free_play_mm=max_free_play_mm,
            max_engagement_travel_mm=max_engagement_travel_mm,
            default_distance_mm=default_distance_mm,
            max_steps_per_direction=max_steps_per_direction,
            max_directions_per_interface=max_directions_per_interface,
            max_total_boolean_ops=max_total_boolean_ops,
            _budget=budget,
        )
        for iface in iface_list
    ]
    passed_ifaces = sum(1 for r in rows if r['status'] == 'pass')
    failed_ifaces = len(rows) - passed_ifaces
    inconclusive_ifaces = sum(1 for r in rows if r['status'] != 'pass' and r.get('reason') in INCONCLUSIVE_REASONS)
    defect_ifaces = failed_ifaces - inconclusive_ifaces
    total_dirs = sum(len(r.get('directions', [])) for r in rows)
    locked_dirs = sum(1 for r in rows for d in r.get('directions', []) if d.get('status') == 'pass')
    untested_dirs = sum(1 for r in rows for d in r.get('directions', []) if d.get('reason') in INCONCLUSIVE_REASONS)
    flex_comps_checked = sum(int(r.get('flex_component_count', 0)) for r in rows)
    flex_comps_passed = sum(
        sum(1 for c in r['components'] if c.get('status') == 'pass')
        if 'components' in r
        else (int(r.get('flex_component_count', 0)) if r.get('status') == 'pass' else 0)
        for r in rows
    )
    ok = failed_ifaces == 0
    if ok:
        says = f'All {passed_ifaces}/{len(rows)} interlock interfaces passed ({locked_dirs}/{total_dirs} demanded withdrawal directions positively locked near seat, zero assumed adhesion).'
    elif defect_ifaces == 0 and inconclusive_ifaces > 0:
        says = (
            f'{inconclusive_ifaces}/{len(rows)} interlock interfaces had insufficient checking ({locked_dirs}/{total_dirs} checked directions locked, '
            f'{untested_dirs} inconclusive/untested; no geometric escape proven).'
        )
    else:
        says = (
            f'{failed_ifaces}/{len(rows)} interlock interfaces failed ({defect_ifaces} geometric defect, '
            f'{inconclusive_ifaces} insufficient checking; {locked_dirs}/{total_dirs} demanded withdrawal directions locked).'
        )
    out = {
        **base_envelope,
        'status': 'pass' if ok else 'fail',
        'interfaces': rows,
        'summary': {
            'total_interfaces': len(rows),
            'passed_interfaces': passed_ifaces,
            'failed_interfaces': failed_ifaces,
            'geometric_defect_interfaces': defect_ifaces,
            'inconclusive_interfaces': inconclusive_ifaces,
            'flex_components_checked': flex_comps_checked,
            'flex_components_passed': flex_comps_passed,
            'total_directions': total_dirs,
            'locked_directions': locked_dirs,
            'untested_directions': untested_dirs,
            'boolean_ops_used': budget.used,
            'budget_exhausted': budget.exhausted,
        },
        'says': says,
    }
    if not ok:
        first_fail = next(r for r in rows if r['status'] != 'pass')
        out['fix'] = first_fail.get('fix', 'Fix failing interlock interfaces to ensure positive near-seat geometric lock with zero initial overlap.')
    return out
