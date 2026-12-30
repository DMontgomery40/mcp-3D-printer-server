"""Bind zero-adhesion withdrawal tests to the solids the user will actually print."""
import re
import numpy as np
from interlocks import (
    AXES,
    INCONCLUSIVE_REASONS,
    MAX_INTERFACES,
    MAX_TOTAL_DIRECTIONS,
    _solids,
    verify_interlocks,
)

# Include 'shallow_contact' and 'uncertain_free_play' alongside engine inconclusive reasons.
_INCONCLUSIVE = frozenset(INCONCLUSIVE_REASONS) | {'shallow_contact', 'uncertain_free_play', 'complexity_cap_exceeded'}
_TOUCH_TOL_MM = 0.04  # geometric contact tolerance for bonded rigid decorative stripes (excludes 0.2–0.5 mm print-in-place gaps)
_MAX_SCREEN_COMPONENTS = 12
_MAX_SCREEN_ANCHORS = 8
_SCREEN_TOTAL_BOOLEAN_OPS = 600
_SCREEN_STEPS_PER_DIR = 8
_SCREEN_DISTANCE_MM = 8.0
_SCREEN_ASSUMED_PLAY_MM = 0.5

_PLAIN_RIGID_POLYMERS = frozenset({
    'pla', 'petg', 'pctg', 'abs', 'asa', 'pc', 'pp', 'hips', 'pet', 'pe',
    'pa', 'pa6', 'pa12', 'pps', 'ppa',
})
_FLEX_PREFIXES = ('tpu', 'tpe', 'tpc', 'eva', 'peba')
_CARDINAL_AXES = (
    ('+X', np.array([1.0, 0.0, 0.0])),
    ('-X', np.array([-1.0, 0.0, 0.0])),
    ('+Y', np.array([0.0, 1.0, 0.0])),
    ('-Y', np.array([0.0, -1.0, 0.0])),
    ('+Z', np.array([0.0, 0.0, 1.0])),
    ('-Z', np.array([0.0, 0.0, -1.0])),
)


_FIELDS = {'name', 'kind', 'anchored', 'flex', 'directions', 'distance_mm', 'travel_mm',
           'min_lock_mm', 'min_lock_volume_mm3', 'max_free_play_mm', 'max_engagement_travel_mm',
           'printed_object'}

_RULE_KEYS = ('kind', 'directions', 'distance_mm', 'travel_mm', 'min_lock_mm',
              'min_lock_volume_mm3', 'max_free_play_mm', 'max_engagement_travel_mm')


def declarations(purpose):
    if 'interlocks' not in purpose:
        return []
    items = purpose['interlocks']
    items = [items] if isinstance(items, dict) else items
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_INTERFACES:
        raise ValueError('Give a nonempty list of interlocks or omit the field')
    for item in items:
        if (not isinstance(item, dict) or item.keys() - _FIELDS or
                any(k not in item for k in ('anchored', 'flex', 'directions'))):
            raise ValueError('Each interlock needs anchored, flex and signed directions in the named pose')
        if 'printed_object' in item and (not isinstance(item['printed_object'], str) or not item['printed_object'].strip()):
            raise ValueError('Name the matching 3MF printed_object for the co-printed interlock')
    return items


def _freeze(value):
    if isinstance(value, list):
        return tuple(_freeze(v) for v in value)
    if isinstance(value, dict):
        return tuple((k, _freeze(v)) for k, v in sorted(value.items()))
    return value


def _rule_signature(item):
    return tuple((k, _freeze(item.get(k))) for k in _RULE_KEYS if k in item)


def _direction_count(item):
    d = item.get('directions')
    return len(AXES) if d == 'axes' else (len(d) if isinstance(d, (list, tuple)) else 0)


def _aabb_gap(a, b):
    ba, bb = a.bounding_box(), b.bounding_box()
    dx = max(0.0, ba.min.X - bb.max.X, bb.min.X - ba.max.X)
    dy = max(0.0, ba.min.Y - bb.max.Y, bb.min.Y - ba.max.Y)
    dz = max(0.0, ba.min.Z - bb.max.Z, bb.min.Z - ba.max.Z)
    return (dx * dx + dy * dy + dz * dz) ** 0.5


def _min_distance_to_anchors(solid, anchor_solids, reach):
    best = float('inf')
    for anchor in anchor_solids:
        gap = _aabb_gap(solid, anchor)
        if gap > reach:
            best = min(best, gap)
            continue
        try:
            d = float(solid.distance_to(anchor))
        except Exception:
            d = gap
        best = min(best, d)
        if best <= 0.0:
            return 0.0
    return best


def _solid_volume(solid):
    try:
        return abs(float(solid.volume))
    except Exception:
        return 0.0


def _positive_component_count(solid):
    """Count disconnected positive-volume closed BRep solids inside a shape."""
    comps = _solids(solid)
    if comps:
        return sum(1 for s in comps if _solid_volume(s) > 1e-6)
    return 1 if _solid_volume(solid) > 1e-6 else 0


def _bundle_solids(values):
    if len(values) == 1:
        return values[0]
    from build123d import Compound
    return Compound(children=list(values))


def _is_flexible_key(stock_key):
    if not stock_key:
        return False
    k = str(stock_key).strip().lower()
    if k.startswith('bambu-'):
        k = k[6:]
    return k.startswith(_FLEX_PREFIXES)


def _shore_rank(stock_key):
    """Higher value = stiffer elastomer (68D > 95A > 90A > 85A > 75A), for anchor role preference."""
    k = str(stock_key or '').lower()
    if 'ams' in k or '68d' in k:
        return 168
    m = re.search(r'(\d{2,3})([ad])\b', k)
    if not m:
        return 90
    val, scale = int(m.group(1)), m.group(2)
    return (100 + val) if scale == 'd' else val


def retention_group(stock_key):
    """Group actually equivalent plain unfilled rigid grades of the same base polymer
    (e.g. PLA Basic + PLA Matte -> 'pla', PETG + PETG HF -> 'petg') so redundant
    mechanical interlock advice is suppressed for colour/finish swaps only.

    Strictly preserves separation for filled (-CF/-GF/-HT/-ESD), support, foaming (Aero/LW),
    flexible/elastomer grades (TPU 75A vs 90A vs 95A vs TPU-AMS), and unknown grades.
    Does not claim strong bond proof from family names alone.
    """
    if not stock_key:
        return None
    from purpose import ALIASES, GRADES, _grade_key
    k = _grade_key(stock_key)
    if not k:
        return None
    rec = GRADES.get(k) or GRADES.get(f'bambu-{k}') or GRADES.get(ALIASES.get(k, ''))
    if rec is not None:
        role = str(rec.get('role') or '').lower()
        poly = _grade_key(rec.get('polymer') or '')
        if role != 'standard':
            return k  # filled, foam, support: always separate
        if _is_flexible_key(poly) or _is_flexible_key(k):
            return k  # keep every TPU/TPE hardness separate
        if 'silk' in k:
            return k  # silk PLA blends have materially lower interlayer/interface bonding
        if poly in _PLAIN_RIGID_POLYMERS:
            return poly
        return k
    if _is_flexible_key(k):
        return k
    if any(tok in k for tok in ('-cf', '-gf', '-ht', '-esd', 'support', 'aero', 'pva', 'bvoh', 'lw', 'silk')):
        return k
    # Unbranded plain rigid suffix variants (e.g. petg-hf, pla-matte, pla-basic)
    base = k.split('-', 1)[0]
    if base in _PLAIN_RIGID_POLYMERS:
        rest = k[len(base) + 1:] if len(k) > len(base) else ''
        if not rest or rest in ('basic', 'matte', 'hf', 'plus', 'pro', 'rapid', 'tough', 'translucent', 'transparent', 'clear', 'hs', 'high-speed', 'high-flow'):
            return base
    return k


def _direction_coverage(dir_rows):
    """Exact 3D positive-spanning check for tested signed withdrawal directions.

    Returns {complete_3d, tested, untested_axes}. Works for both orthogonal ('axes')
    and non-orthogonal 3D spanning sets (e.g. 4 tetrahedral normals).
    """
    tested_labels = [d.get('label') for d in dir_rows if d.get('label')]
    vecs = []
    for d in dir_rows:
        v = d.get('vector')
        if isinstance(v, (list, tuple)) and len(v) == 3:
            arr = np.array(v, dtype=float)
            n = float(np.linalg.norm(arr))
            if n > 1e-9:
                vecs.append(arr / n)
    if not vecs:
        return {'complete_3d': False, 'tested': tested_labels, 'untested_axes': [lbl for lbl, _ in _CARDINAL_AXES]}

    mat = np.array(vecs, dtype=float)
    complete_3d = False
    if len(vecs) >= 4 and int(np.linalg.matrix_rank(mat, tol=1e-6)) == 3:
        # In R^3 with rank 3, 0 is strictly in int(conv(vecs)) iff no plane through 0
        # spanned by a pair (u_i, u_j) leaves all vectors in one closed half-space.
        complete_3d = True
        m = len(vecs)
        for i in range(m):
            for j in range(i + 1, m):
                normal = np.cross(vecs[i], vecs[j])
                nn = float(np.linalg.norm(normal))
                if nn <= 1e-6:
                    continue
                dots = mat @ (normal / nn)
                if not (np.any(dots > 1e-6) and np.any(dots < -1e-6)):
                    complete_3d = False
                    break
            if not complete_3d:
                break

    if complete_3d:
        untested_axes = []
    else:
        untested_axes = [
            lbl for lbl, axis in _CARDINAL_AXES
            if not any(float(np.dot(u, axis)) >= 0.707 for u in vecs)
        ]
    return {
        'complete_3d': complete_3d,
        'tested': tested_labels,
        'untested_axes': untested_axes,
    }


def _multimaterial_breakdown(piece):
    """Identify anchor candidates and secondary-material parts on one multi-material printed_object.

    Returns None when the piece is single-filament or combines only equivalent plain unfilled
    rigid grades of the same polymer (e.g. two PLA colours, PLA Basic + PLA Matte, PETG + PETG HF).
    Prefers the stiffer (non-flexible) family as the rigid anchor so a large TPU grip over a
    smaller rigid core does not reverse anchor/flex roles.
    """
    from purpose import _plain

    parts = piece.get('parts') or []
    filaments = piece.get('filaments') or []
    if len(parts) < 2 or len(filaments) != len(parts):
        return None
    slots = {slot for slot in filaments if slot is not None}
    if len(slots) < 2:
        return None

    stock = piece.get('stock')
    kinds = stock.get('kinds') if isinstance(stock, dict) and isinstance(stock.get('kinds'), dict) else None
    names_map = stock.get('names') if isinstance(stock, dict) and isinstance(stock.get('names'), dict) else None

    grouped_kinds = None
    if kinds is not None:
        grouped_kinds = {}
        for k, sol_list in kinds.items():
            g = retention_group(k) or k
            grouped_kinds.setdefault(g, []).extend(sol_list or [])
        if len(grouped_kinds) < 2:
            # Proven equivalent plain rigid grades of one polymer (e.g. PLA Basic + PLA Matte):
            # suppress redundant mechanical interlock advice.
            return None

    anchors = {}   # orig_name -> vol
    sec_map = {}   # (orig_name, slot) -> {part, filament_slot, component_count, volume_mm3, material?}

    if grouped_kinds is not None and len(grouped_kinds) >= 2 and names_map is not None:
        fam_vol = {}
        if isinstance(stock.get('volumes'), dict):
            for k, v in stock['volumes'].items():
                g = retention_group(k) or k
                fam_vol[g] = fam_vol.get(g, 0.0) + float(v)
        else:
            for g, sol_list in grouped_kinds.items():
                fam_vol[g] = sum(_solid_volume(s) for s in (sol_list or []))
        if not fam_vol:
            return None
        # Prefer stiffer (rigid) family as anchor; among flexibles prefer higher Shore hardness; tie-break by volume.
        primary_family = max(
            fam_vol,
            key=lambda g: (0 if _is_flexible_key(g) else 1, _shore_rank(g) if _is_flexible_key(g) else 0, fam_vol[g]),
        )
        for (name, solid), slot in zip(parts, filaments):
            if slot is None:
                continue
            vol = _solid_volume(solid)
            n_comp = _positive_component_count(solid)
            if n_comp <= 0:
                continue
            raw_fams = names_map.get(_plain(name)) or set()
            part_groups = {retention_group(f) or f for f in raw_fams}
            if part_groups and primary_family in part_groups and len(part_groups) == 1:
                anchors[name] = anchors.get(name, 0.0) + vol
            else:
                key = (name, slot)
                rec = sec_map.get(key)
                if rec is None:
                    mat_label = '+'.join(sorted(raw_fams)) if raw_fams else None
                    rec = {
                        'part': name,
                        'filament_slot': slot,
                        'component_count': 0,
                        'volume_mm3': 0.0,
                        **({'material': mat_label} if mat_label else {}),
                    }
                    sec_map[key] = rec
                rec['component_count'] += n_comp
                rec['volume_mm3'] += vol
    else:
        slot_vol = {}
        for (_, solid), slot in zip(parts, filaments):
            if slot is None:
                continue
            slot_vol[slot] = slot_vol.get(slot, 0.0) + _solid_volume(solid)
        if not slot_vol:
            return None
        primary_slot = max(slot_vol, key=lambda s: (slot_vol[s], -s if isinstance(s, int) else 0))
        for (name, solid), slot in zip(parts, filaments):
            if slot is None:
                continue
            vol = _solid_volume(solid)
            n_comp = _positive_component_count(solid)
            if n_comp <= 0:
                continue
            if slot == primary_slot:
                anchors[name] = anchors.get(name, 0.0) + vol
            else:
                key = (name, slot)
                rec = sec_map.get(key)
                if rec is None:
                    rec = {
                        'part': name,
                        'filament_slot': slot,
                        'component_count': 0,
                        'volume_mm3': 0.0,
                    }
                    sec_map[key] = rec
                rec['component_count'] += n_comp
                rec['volume_mm3'] += vol

    secondary_parts = []
    for rec in sec_map.values():
        secondary_parts.append({**rec, 'volume_mm3': round(rec['volume_mm3'], 2)})
    if not secondary_parts:
        return None

    anchor_candidates = [name for name, _ in sorted(anchors.items(), key=lambda kv: -kv[1])]
    obj_label = piece.get('object') or 'printed_object'
    return {
        'printed_object': obj_label,
        'anchored_candidates': anchor_candidates,
        'secondary_parts': secondary_parts,
        'unverified_components': sum(s['component_count'] for s in secondary_parts),
        **({'materials': sorted(kinds.keys())} if kinds else {}),
    }


def _screen_undeclared_soft_parts(pieces, objects):
    """Compact, bounded, advisory-only 6-axis withdrawal screen for recognizable soft/flexible
    parts against rigid anchors in the same printed_object when PURPOSE.interlocks is omitted.

    Reuses already-loaded solids (zero CAD reparsing), skips rigid-only/unknown/colour-only
    objects, shares one boolean-op budget across the whole screen, catches per-part kernel
    errors as inconclusive (never blocking the design), separates open paths from assumed
    play-limit failures, and reports unscreened counts when capped.
    """
    from purpose import _plain

    screened_objects = []
    total_soft = 0
    total_screened = 0
    total_locked = 0
    total_open = 0
    total_play = 0
    total_slop = 0
    total_inc = 0
    total_ov = 0
    any_capped = False
    remaining_ops = _SCREEN_TOTAL_BOOLEAN_OPS

    for piece, info in zip(pieces, objects):
        stock = piece.get('stock')
        if not isinstance(stock, dict) or not isinstance(stock.get('names'), dict):
            continue
        names_map = stock['names']

        # Collect recognizable soft/flexible secondary parts in this printed_object first.
        soft_secs = [
            sec for sec in info.get('secondary_parts') or []
            if sec.get('material') and any(_is_flexible_key(m) for m in str(sec['material']).split('+'))
        ]
        if not soft_secs:
            continue

        # Collect rigid anchor solids (only non-flexible anchor candidates).
        anchor_set = set(info.get('anchored_candidates') or [])
        rigid_anchors = []
        rigid_anchor_names = []
        for (name, solid), slot in zip(piece.get('parts') or [], piece.get('filaments') or []):
            if slot is None or name not in anchor_set:
                continue
            raw_fams = names_map.get(_plain(name)) or set()
            if not raw_fams or any(_is_flexible_key(f) for f in raw_fams):
                continue
            for s in (_solids(solid) or [solid]):
                if _solid_volume(s) > 1e-6:
                    rigid_anchors.append(s)
            if name not in rigid_anchor_names:
                rigid_anchor_names.append(name)

        if not rigid_anchors:
            continue

        obj_soft_total = sum(int(sec.get('component_count', 0)) for sec in soft_secs)
        total_soft += obj_soft_total

        if len(rigid_anchors) > _MAX_SCREEN_ANCHORS:
            any_capped = True
            continue

        anchor_shape = _bundle_solids(rigid_anchors)
        obj_part_results = []

        for sec in soft_secs:
            if total_screened >= _MAX_SCREEN_COMPONENTS or remaining_ops <= 0:
                any_capped = True
                break
            target_name = sec['part']
            target_slot = sec['filament_slot']
            soft_solids = []
            for (name, solid), slot in zip(piece.get('parts') or [], piece.get('filaments') or []):
                if name == target_name and slot == target_slot:
                    for s in (_solids(solid) or [solid]):
                        if _solid_volume(s) > 1e-6:
                            soft_solids.append(s)
            if not soft_solids:
                continue
            budget_left = _MAX_SCREEN_COMPONENTS - total_screened
            part_capped = len(soft_solids) > budget_left
            if part_capped:
                soft_solids = soft_solids[:budget_left]
                any_capped = True

            n_checked = len(soft_solids)
            total_screened += n_checked

            n_locked = 0
            n_open = 0
            n_play = 0
            n_slop = 0
            n_inc = 0
            n_ov = 0
            open_axes = []
            play_axes = []
            reasons = set()

            try:
                res = verify_interlocks(
                    [{
                        'name': target_name,
                        'anchored': 'anchor',
                        'flex': 'soft',
                        'directions': 'axes',
                        'distance_mm': _SCREEN_DISTANCE_MM,
                        'max_free_play_mm': _SCREEN_ASSUMED_PLAY_MM,
                    }],
                    {'anchor': anchor_shape, 'soft': _bundle_solids(soft_solids)},
                    max_steps_per_direction=_SCREEN_STEPS_PER_DIR,
                    max_total_boolean_ops=max(1, remaining_ops),
                )
            except Exception:
                n_inc = n_checked
                reasons.add('screen_error')
                res = None

            if res is not None:
                ops_used = int((res.get('summary') or {}).get('boolean_ops_used', 0))
                remaining_ops = max(0, remaining_ops - ops_used)
                row = (res.get('interfaces') or [{}])[0]

                def _tally(item_row, count):
                    nonlocal n_locked, n_open, n_play, n_slop, n_inc, n_ov
                    st = item_row.get('status')
                    rsn = item_row.get('reason') or ''
                    if st == 'pass':
                        n_locked += count
                        return
                    if rsn == 'initial_overlap':
                        n_ov += count
                        reasons.add('initial_overlap')
                        return
                    if rsn in _INCONCLUSIVE:
                        n_inc += count
                        reasons.add(rsn)
                        return
                    if rsn == 'free_withdrawal':
                        n_open += count
                        reasons.add(rsn)
                    elif rsn == 'excessive_free_play':
                        n_play += count
                        reasons.add(rsn)
                    elif rsn == 'contact_slop_below_lock_threshold':
                        n_slop += count
                        reasons.add(rsn)
                    else:
                        n_inc += count
                        if rsn:
                            reasons.add(rsn)
                    for d in item_row.get('directions') or []:
                        drsn = d.get('reason') or ''
                        lbl = d.get('label')
                        if not lbl or d.get('status') == 'pass':
                            continue
                        if drsn == 'free_withdrawal' and lbl not in open_axes:
                            open_axes.append(lbl)
                        elif drsn == 'excessive_free_play' and lbl not in play_axes:
                            play_axes.append(lbl)

                if row.get('reason') == 'initial_overlap':
                    n_ov = n_checked
                    reasons.add('initial_overlap')
                elif 'components' in row:
                    for comp in row['components']:
                        _tally(comp, 1)
                else:
                    _tally(row, n_checked)

            total_locked += n_locked
            total_open += n_open
            total_play += n_play
            total_slop += n_slop
            total_inc += n_inc
            total_ov += n_ov

            part_rec = {
                'part': target_name,
                'screened_components': n_checked,
                'locked_all_axes': n_locked,
                'open_path': n_open,
                'free_withdrawal': n_open,
                'excessive_play': n_play,
                'contact_slop': n_slop,
                'inconclusive': n_inc,
                'initial_overlap': n_ov,
            }
            if open_axes:
                part_rec['open_axes'] = open_axes
            if play_axes:
                part_rec['excessive_play_axes'] = play_axes
            if reasons:
                part_rec['reasons'] = sorted(reasons)
            if part_capped:
                part_rec['capped'] = True
            obj_part_results.append(part_rec)

        if obj_part_results:
            screened_objects.append({
                'printed_object': info['printed_object'],
                'anchored': rigid_anchor_names,
                'parts': obj_part_results,
            })

    if total_screened == 0 and not any_capped:
        return None

    not_screened = max(0, total_soft - total_screened)
    if not_screened > 0:
        any_capped = True

    return {
        'advisory_only': True,
        'status': 'advisory',
        'basis': 'rigid_body_axis_withdrawal_proxy_without_declared_intent',
        'assumed_free_play_mm': _SCREEN_ASSUMED_PLAY_MM,
        'total_soft_components': total_soft,
        'screened_components': total_screened,
        'not_screened': not_screened,
        'locked_all_axes': total_locked,
        'open_path': total_open,
        'free_withdrawal': total_open,
        'excessive_play': total_play,
        'contact_slop': total_slop,
        'inconclusive': total_inc,
        'initial_overlap': total_ov,
        'capped': any_capped,
        'objects': screened_objects,
    }


def unassessed_multimaterial_check(pieces):
    """Structured, non-blocking not_checked result when PURPOSE.interlocks is omitted on a
    multi-material printed_object. Returns None for single-material or proven same-material
    multi-colour objects so ordinary colour swaps never trigger a warning or blocker.
    """
    matched_pieces = []
    objects = []
    for piece in pieces or []:
        info = _multimaterial_breakdown(piece)
        if info is not None:
            matched_pieces.append(piece)
            objects.append(info)
    if not objects:
        return None

    total_components = sum(o['unverified_components'] for o in objects)
    total_parts = sum(len(o['secondary_parts']) for o in objects)

    summary_bits = []
    examples = []
    for obj in objects:
        part_bits = [
            f'{s["part"]} ({s["component_count"]} components)' if s['component_count'] > 1 else s['part']
            for s in obj['secondary_parts']
        ]
        summary_bits.append(f'{obj["printed_object"]}: {", ".join(part_bits)}')
        if obj['anchored_candidates'] and len(examples) < 3:
            anchor = obj['anchored_candidates'][0]
            for sec in obj['secondary_parts']:
                if len(examples) >= 3:
                    break
                examples.append({
                    'printed_object': obj['printed_object'],
                    'anchored': anchor,
                    'flex': sec['part'],
                    'directions': 'axes',
                    'name': f'{obj["printed_object"]}: {sec["part"]}',
                })

    try:
        inferred_screen = _screen_undeclared_soft_parts(matched_pieces, objects)
    except Exception:
        inferred_screen = None

    advisory_note = ''
    extra_limits = []
    if inferred_screen is not None and (inferred_screen['screened_components'] > 0 or inferred_screen['not_screened'] > 0):
        sc = inferred_screen['screened_components']
        tot = inferred_screen['total_soft_components']
        ns = inferred_screen['not_screened']
        lk = inferred_screen['locked_all_axes']
        op = inferred_screen['open_path']
        ep = inferred_screen['excessive_play']
        sl = inferred_screen['contact_slop']
        inc = inferred_screen['inconclusive']
        ov = inferred_screen['initial_overlap']
        play_lim = inferred_screen['assumed_free_play_mm']

        all_open_axes = []
        all_play_axes = []
        for obj_s in inferred_screen.get('objects') or []:
            for pr in obj_s.get('parts') or []:
                for ax in pr.get('open_axes') or []:
                    if ax not in all_open_axes:
                        all_open_axes.append(ax)
                for ax in pr.get('excessive_play_axes') or []:
                    if ax not in all_play_axes:
                        all_play_axes.append(ax)

        header = (
            f'Advisory screen ({sc} of {tot} screened, {ns} not screened; no declared intent): '
            if ns > 0
            else f'Advisory screen ({sc} soft component(s); no declared intent): '
        )
        findings = []
        if op > 0:
            ax_str = f' along {", ".join(all_open_axes)}' if all_open_axes else ''
            findings.append(f'{op} with an open path{ax_str}')
        if ep > 0:
            ax_str = f' along {", ".join(all_play_axes)}' if all_play_axes else ''
            findings.append(f'{ep} with more than {play_lim:g} mm of play{ax_str} (assumed limit)')
        if sl > 0:
            findings.append(f'{sl} with shallow/grazing contact only')
        if lk > 0:
            findings.append(f'{lk} with 6-axis near-seat interference')
        if ov > 0:
            findings.append(f'{ov} with rest-pose overlap')
        if inc > 0:
            findings.append(f'{inc} inconclusive')
        advisory_note = ' ' + header + ('; '.join(findings) + '.' if findings else 'no soft components screened.')
        extra_limits.append(
            f'Advisory screen is a rigid-body 6-axis withdrawal proxy (assumed {play_lim:g} mm free-play limit) '
            'without declared load intent; it does not guarantee retention, peel/pull-through strength, or assume a part is load-bearing.'
        )

    out = {
        'requirement': 'interlocks',
        'status': 'not_checked',
        'reason': 'interlocks_not_declared',
        'blocking': False,
        'unverified_components': total_components,
        'unverified_parts': total_parts,
        'objects': objects,
        'says': (
            f'Co-printed multi-material retention not checked: PURPOSE.interlocks is omitted, '
            f'leaving {total_components} disconnected secondary-material component(s) across '
            f'{total_parts} part(s) unverified ({"; ".join(summary_bits)}).'
            + advisory_note
        ),
        'fix': (
            'Declare PURPOSE.interlocks for each retained secondary-material part with its rigid anchor '
            'and signed withdrawal directions so every disconnected component is checked independently '
            '(leave undeclared only for purely decorative/non-retained accents).'
        ),
        'limits': [
            (
                f'Co-printed multi-material retention not checked: PURPOSE.interlocks is omitted '
                f'({total_components} disconnected secondary-material component(s) across {total_parts} part(s): '
                f'{"; ".join(summary_bits)}).'
            ),
            'Purely same-material colour changes are excluded; dissimilar-material joints remain unverified until declared.',
            *extra_limits,
        ],
    }
    if inferred_screen is not None:
        out['inferred_screen'] = inferred_screen
    if examples:
        out['example_declaration'] = examples
    return out


def unassessed_multimaterial_notes(pieces):
    """Informational not_checked notes when a printed_object combines multiple materials
    without any PURPOSE.interlocks declaration. Never fails a design on its own.
    """
    notes = []
    for piece in pieces or []:
        info = _multimaterial_breakdown(piece)
        if info is None:
            continue
        obj = info['printed_object']
        listed = ', '.join(
            f'{s["part"]} ({s["component_count"]} components)' if s['component_count'] > 1 else s['part']
            for s in info['secondary_parts']
        )
        notes.append(
            f'Co-printed multi-material retention not declared in PURPOSE.interlocks on {obj} '
            f'(secondary-material parts: {listed}); declare interlocks if any are load-bearing.'
        )
    return notes


def measure(items, part, pieces):
    """By default test named parts from use() in assembled coordinates. A printed_object
    selects the exact pre-fusion 3MF constituents and their original model axes, even
    if use() displayed only the finished piece. Never collide two *plate* placements.

    When co-printed interlocks are declared on a multi-material printed_object, omitted
    same-filament pieces touching the same rigid anchor under a single unambiguous capture
    rule are automatically extended and audited rather than silently certifying a subset.
    Omitted pieces that fail an implicit extension or cannot be unambiguously extended are
    reported as omitted/unverified without automatically failing the design on an assumption.
    """
    from purpose import _plain
    sources, mapped, contextual, meta = {}, [], {}, {}
    piece_parts = {}  # obj_plain -> list of (orig_name, plain_name, solid, slot)
    piece_by_obj = {}  # obj_plain -> piece dict
    obj_display = {}  # obj_plain -> original printed_object label

    for name, solid in part:
        sources.setdefault(None, {}).setdefault(_plain(name), []).append(solid)
    for piece in pieces or []:
        key = _plain(piece['object'])
        obj_display.setdefault(key, piece['object'])
        piece_by_obj.setdefault(key, piece)
        for (name, solid), slot in zip(piece['parts'], piece['filaments']):
            pname = _plain(name)
            sources.setdefault(key, {}).setdefault(pname, []).append(solid)
            meta.setdefault((key, pname), set()).add(slot)
            piece_parts.setdefault(key, []).append((name, pname, solid, slot))

    shapes = {}

    def bind(row, side, obj):
        refs = row[side] if isinstance(row[side], list) else [row[side]]
        if not refs or not all(isinstance(ref, str) and ref.strip() for ref in refs):
            raise ValueError('Use a distinct body or list of bodies for each interlock side')
        bound = []
        for ref in refs:
            name = _plain(ref)
            values = sources.get(obj, {}).get(name)
            if not values:
                raise ValueError(f'Interlock could not locate {ref} in ' + (f'printed object {obj}' if obj else 'use()'))
            if len(values) > 1:
                # On a printed_object, one 3MF part may contain multiple disconnected solids on a single
                # filament slot (e.g. grouped pads). Bundle them so verify_interlocks checks EVERY
                # disconnected positive-volume component independently; reject ambiguous use() names or
                # parts split across conflicting filament slots.
                if obj is None or len(meta.get((obj, name), set())) > 1:
                    raise ValueError(f'Interlock {ref} names more than one solid. Label each constituent separately')
            key = (obj, name)
            ident = contextual.setdefault(key, 'region_' + str(len(contextual)))
            bound.append(ident)
            shapes[ident] = _bundle_solids(values)
        return bound

    # 1. Bind explicit declarations and index co-printed rules by (object, flex_slot).
    explicit_covered = {}   # obj_plain -> set of plain part names referenced in any explicit item
    explicit_anchor_slots = {}  # obj_plain -> set of filament slots used on anchored side
    explicit_anchor_rigid_groups = {}  # obj_plain -> set of plain rigid retention_group keys on anchored side
    explicit_anchor_solids = {}  # obj_plain -> list of anchor solids bound on anchored side
    use_covered_vols = {}  # plain name -> list of volumes of use()-frame explicit bodies
    slot_rules = {}         # (obj_plain, flex_slot) -> dict of rule_key -> template info
    explicit_count = len(items)

    for item in items:
        obj = _plain(item['printed_object']) if 'printed_object' in item else None
        if obj is not None:
            frames = {(q['plate'], q['object']) for q in pieces or [] if _plain(q['object']) == obj}
            if len(frames) != 1:
                raise ValueError(f'Give a unique 3MF object for the co-printed interlock on {obj}')
        anchored_ids = bind(item, 'anchored', obj)
        flex_ids = bind(item, 'flex', obj)
        mapped.append({**item, 'anchored': anchored_ids, 'flex': flex_ids})

        if obj is None:
            names_by_id = {v: k[1] for k, v in contextual.items() if k[0] is None}
            for k in flex_ids:
                if k in names_by_id:
                    use_covered_vols.setdefault(names_by_id[k], []).append(_solid_volume(shapes[k]))
        else:
            names_by_id = {v: k[1] for k, v in contextual.items() if k[0] == obj}
            a_plains = [names_by_id[k] for k in anchored_ids if k in names_by_id]
            f_plains = [names_by_id[k] for k in flex_ids if k in names_by_id]
            cov = explicit_covered.setdefault(obj, set())
            cov.update(a_plains)
            cov.update(f_plains)
            a_slots = {s for p in a_plains for s in meta.get((obj, p), ()) if s is not None}
            f_slots = {s for p in f_plains for s in meta.get((obj, p), ()) if s is not None}
            explicit_anchor_slots.setdefault(obj, set()).update(a_slots)
            explicit_anchor_solids.setdefault(obj, []).extend(shapes[aid] for aid in anchored_ids)
            stock_names = (piece_by_obj.get(obj, {}).get('stock') or {}).get('names') or {}
            for p in a_plains:
                for raw_fam in stock_names.get(p) or ():
                    g = retention_group(raw_fam) or raw_fam
                    if g and not _is_flexible_key(g):
                        explicit_anchor_rigid_groups.setdefault(obj, set()).add(g)
            if len(f_slots) == 1:
                f_slot = next(iter(f_slots))
                if f_slot not in a_slots:
                    rkey = (tuple(sorted(a_plains)), _rule_signature(item))
                    slot_rules.setdefault((obj, f_slot), {})[rkey] = {
                        'item': item,
                        'anchored_ids': list(anchored_ids),
                        'anchored_plains': list(a_plains),
                        'template_name': item.get('name') or ', '.join(f_plains),
                    }

    # 2. Discover omitted comparable pieces (for automatic extension) and unassessed pieces.
    implicit_meta = []   # parallel to implicit mapped entries
    unassessed = []      # omitted pieces not evaluated by verify_interlocks
    assembly_frame_only = []  # printed_object secondary parts verified only via use() frame
    projected_dirs = sum(_direction_count(m) for m in mapped)

    # Pre-compute secondary part name multiplicity across uncovered printed_objects so a use()-frame
    # check on "Pad A" never clears an ambiguous same-named "Pad A" on a different printed_object.
    uncovered_breakdowns = {}
    sec_name_objects = {}
    for obj, parts_list in piece_parts.items():
        distinct_slots = {slot for _, _, _, slot in parts_list if slot is not None}
        if len(distinct_slots) < 2 or obj in explicit_covered:
            continue
        info = _multimaterial_breakdown(piece_by_obj.get(obj, {}))
        if info is not None:
            uncovered_breakdowns[obj] = info
            for sec in info['secondary_parts']:
                sec_name_objects.setdefault(_plain(sec['part']), set()).add(obj)

    for obj, parts_list in piece_parts.items():
        distinct_slots = {slot for _, _, _, slot in parts_list if slot is not None}
        if len(distinct_slots) < 2:
            continue
        obj_label = obj_display.get(obj, obj)
        if obj not in explicit_covered:
            # Multi-material printed_object with zero printed_object interlock declarations:
            # report secondary-material parts as unassessed unless unambiguously matched to use().
            info = uncovered_breakdowns.get(obj)
            if info is None:
                continue
            for sec in info['secondary_parts']:
                sp = _plain(sec['part'])
                use_vols = use_covered_vols.get(sp)
                unique_obj = len(sec_name_objects.get(sp, ())) == 1
                sec_vol = float(sec.get('volume_mm3', 0.0))
                vol_matches = bool(use_vols) and any(
                    abs(v - sec_vol) <= max(1.0, 0.02 * max(v, sec_vol)) for v in use_vols
                )
                if use_vols and unique_obj and vol_matches:
                    assembly_frame_only.append({
                        'printed_object': obj_label,
                        'part': sec['part'],
                        'filament_slot': sec['filament_slot'],
                        'component_count': sec['component_count'],
                        'detail': f'{sec["part"]} on {obj_label} was verified in the use() assembly frame only (not bound to printed_object).',
                    })
                    continue
                unassessed.append({
                    'printed_object': obj_label,
                    'part': sec['part'],
                    'filament_slot': sec['filament_slot'],
                    'component_count': sec['component_count'],
                    'coverage': 'unassessed',
                    'reason': 'no_interlock_declared_on_object',
                    'detail': f'No interlock declared on {obj_label}; declare in PURPOSE.interlocks if load-bearing.',
                })
            continue

        covered = explicit_covered[obj]
        anchor_slots = explicit_anchor_slots.get(obj, set())
        anchor_rigid_groups = explicit_anchor_rigid_groups.get(obj, set())
        anchor_solids_obj = [s for a in explicit_anchor_solids.get(obj, []) for s in (_solids(a) or [a])]
        stock_names = (piece_by_obj.get(obj, {}).get('stock') or {}).get('names') or {}

        # Per-solid bonding check (with bonded same-rigid-stock stripe chain propagation) at _TOUCH_TOL_MM.
        # Keeps flush/chained decorative stripes suppressed while catching slim 0.2–0.5 mm print-in-place
        # hinge gaps and loose siblings inside a multi-solid part.
        omitted_entries = []
        seen_omitted = set()
        for orig_name, pname, solid, slot in parts_list:
            if pname in covered or pname in seen_omitted:
                continue
            seen_omitted.add(pname)
            if slot is None:
                continue
            vals = sources.get(obj, {}).get(pname, [])
            raw_fams = stock_names.get(pname) or set()
            part_groups = {retention_group(f) or f for f in raw_fams}
            is_flex_part = bool(part_groups) and any(_is_flexible_key(g) for g in part_groups)
            same_rigid_stock = bool(part_groups and anchor_rigid_groups and part_groups.issubset(anchor_rigid_groups))
            can_bond = (not is_flex_part) and (same_rigid_stock or slot in anchor_slots)
            omitted_entries.append((orig_name, pname, slot, vals, can_bond))

        bonded_solids = list(anchor_solids_obj)
        unbonded_by_pname = {}
        if bonded_solids:
            pending = []
            for _, pname, _, vals, can_bond in omitted_entries:
                if not can_bond or not vals:
                    continue
                part_solids = [s for v in vals for s in (_solids(v) or [v]) if _solid_volume(s) > 1e-6]
                unbonded_by_pname[pname] = list(part_solids)
                for idx, s in enumerate(part_solids):
                    pending.append((pname, idx, s))
            bonded_flags = set()
            changed = True
            while changed and pending:
                changed = False
                next_pending = []
                for pname, idx, s in pending:
                    if _min_distance_to_anchors(s, bonded_solids, _TOUCH_TOL_MM) <= _TOUCH_TOL_MM:
                        bonded_flags.add((pname, idx))
                        bonded_solids.append(s)
                        changed = True
                    else:
                        next_pending.append((pname, idx, s))
                pending = next_pending
            for pname in list(unbonded_by_pname):
                unbonded_by_pname[pname] = [
                    s for idx, s in enumerate(unbonded_by_pname[pname])
                    if (pname, idx) not in bonded_flags
                ]

        for orig_name, pname, slot, vals, can_bond in omitted_entries:
            if can_bond and pname in unbonded_by_pname:
                remaining = unbonded_by_pname[pname]
                if not remaining:
                    continue  # all solids of this rigid decorative/anchor part are bonded to the anchor
                vals = remaining
            if not vals or len(meta.get((obj, pname), set())) > 1:
                unassessed.append({
                    'printed_object': obj_label,
                    'part': orig_name,
                    'filament_slot': slot,
                    'coverage': 'unassessed',
                    'reason': 'ambiguous_part_name',
                    'detail': f'Multiple solids across conflicting filament slots share name {orig_name} on {obj_label}; label each constituent separately to audit.',
                })
                continue
            comp_count = sum(_positive_component_count(s) for s in vals)
            rules = slot_rules.get((obj, slot), {})
            if not rules:
                unassessed.append({
                    'printed_object': obj_label,
                    'part': orig_name,
                    'filament_slot': slot,
                    'component_count': comp_count,
                    'coverage': 'unassessed',
                    'reason': 'undeclared_material_slot',
                    'detail': f'No capture rule declared for filament slot {slot} on {obj_label}; declare in PURPOSE.interlocks if load-bearing.',
                })
                continue
            if len(rules) > 1:
                unassessed.append({
                    'printed_object': obj_label,
                    'part': orig_name,
                    'filament_slot': slot,
                    'component_count': comp_count,
                    'coverage': 'unassessed',
                    'reason': 'multiple_capture_rules',
                    'detail': f'Multiple anchors or capture rules are declared for filament slot {slot} on {obj_label}; declare explicitly to audit.',
                })
                continue

            tmpl = next(iter(rules.values()))
            tmpl_item = tmpl['item']
            anchor_solids = [shapes[aid] for aid in tmpl['anchored_ids']]
            free_play = tmpl_item.get('max_free_play_mm')
            reach = max(1.0, float(free_play) if isinstance(free_play, (int, float)) else 0.35)
            dist = min(_min_distance_to_anchors(s, anchor_solids, reach) for s in vals)
            if dist > reach:
                unassessed.append({
                    'printed_object': obj_label,
                    'part': orig_name,
                    'filament_slot': slot,
                    'component_count': comp_count,
                    'coverage': 'unassessed',
                    'reason': 'not_in_contact_with_anchor',
                    'distance_mm': round(dist, 4),
                    'detail': f'Separated from declared anchor by {dist:.2f} mm; not assumed to share its capture rule.',
                })
                continue

            add_dirs = _direction_count(tmpl_item)
            if len(mapped) >= MAX_INTERFACES or projected_dirs + add_dirs > MAX_TOTAL_DIRECTIONS:
                unassessed.append({
                    'printed_object': obj_label,
                    'part': orig_name,
                    'filament_slot': slot,
                    'component_count': comp_count,
                    'coverage': 'unassessed',
                    'reason': 'coverage_cap_exceeded',
                    'detail': f'Automatic extension skipped to stay within checker caps ({MAX_INTERFACES} interfaces / {MAX_TOTAL_DIRECTIONS} directions).',
                })
                continue

            key = (obj, pname)
            ident = contextual.setdefault(key, 'region_' + str(len(contextual)))
            shapes[ident] = _bundle_solids(vals)
            ext_item = {k: tmpl_item[k] for k in _RULE_KEYS if k in tmpl_item}
            ext_item['printed_object'] = obj_label
            ext_item['name'] = orig_name
            ext_item['anchored'] = list(tmpl['anchored_ids'])
            ext_item['flex'] = [ident]
            mapped.append(ext_item)
            implicit_meta.append({
                'printed_object': obj_label,
                'part': orig_name,
                'filament_slot': slot,
                'component_count': comp_count,
                'inferred_from': tmpl['template_name'],
            })
            projected_dirs += add_dirs

    # 3. Verify all explicit + implicitly extended interfaces in one budgeted pass.
    result = verify_interlocks(mapped, shapes)
    names = {v: k for k, v in contextual.items()}
    all_items = list(items) + [
        {'printed_object': m['printed_object'], 'name': m['part']} for m in implicit_meta
    ]
    rows = result.get('interfaces', [])
    for idx, (item, row) in enumerate(zip(all_items, rows)):
        obj = item.get('printed_object')
        row['frame'] = 'print' if obj else 'use'
        if obj:
            row['printed_object'] = obj
            row['material_slots'] = {names[k][1]: sorted(meta[names[k]]) for side in ('anchored', 'flex')
                                     for k in row.get(side, []) if k in names}
        for side in ('anchored', 'flex'):
            row[side] = [names[k][1] for k in row.get(side, []) if k in names]
        row['name'] = item.get('name') or ', '.join(row['anchored']) + ' / ' + ', '.join(row['flex'])
        if row.get('reason') == 'complexity_cap_exceeded':
            row['failure_kind'] = 'insufficient_checking'
            row['fix'] = (
                'Checker solid/complexity cap exceeded (no geometric defect proven). '
                'Split large multi-solid arrays into smaller named groups or inspect representative pads.'
            )
        if row.get('directions'):
            row['direction_coverage'] = _direction_coverage(row['directions'])
        for direction in row.get('directions', []):
            for container in (direction, direction.get('evidence'), (direction.get('evidence') or {}).get('distant_witness')):
                if not isinstance(container, dict):
                    continue
                for key in ('anchored_body', 'flex_body'):
                    if container.get(key) in names:
                        container[key] = names[container[key]][1]
        if idx < explicit_count:
            row['coverage'] = 'explicit'
        else:
            im = implicit_meta[idx - explicit_count]
            row['inferred_from'] = im['inferred_from']
            row['coverage'] = 'implicit' if row.get('status') == 'pass' else 'implicit_unverified'

    # 4. Separate explicit verdict from implicit/unassessed coverage so assumptions never auto-fail.
    # Handle global cap short-circuit (e.g. MAX_INTERFACES or MAX_TOTAL_DIRECTIONS exceeded -> rows == []).
    global_cap_hit = (
        not rows
        and explicit_count > 0
        and (
            result.get('status') == 'not_checked'
            or result.get('reason') == 'complexity_cap_exceeded'
            or 'exceeding' in str(result.get('says', '')).lower()
            or 'cap' in str(result.get('says', '')).lower()
        )
    )
    explicit_rows = rows[:explicit_count]
    implicit_rows = rows[explicit_count:]
    explicit_passed = sum(1 for r in explicit_rows if r.get('status') == 'pass')
    explicit_failed_rows = [r for r in explicit_rows if r.get('status') != 'pass']
    explicit_failed = len(explicit_failed_rows)
    explicit_defect_rows = [r for r in explicit_failed_rows if r.get('reason') not in _INCONCLUSIVE]
    explicit_inconclusive_rows = [r for r in explicit_failed_rows if r.get('reason') in _INCONCLUSIVE]
    explicit_inconclusive_only = global_cap_hit or (
        explicit_failed > 0 and len(explicit_defect_rows) == 0
    )
    implicit_passed = sum(1 for r in implicit_rows if r.get('status') == 'pass')
    implicit_unverified_rows = [r for r in implicit_rows if r.get('status') != 'pass']

    omitted_unverified = list(unassessed)
    for r in implicit_unverified_rows:
        failed_dirs = [d.get('label') for d in r.get('directions', []) if d.get('status') != 'pass']
        omitted_unverified.append({
            'printed_object': r.get('printed_object'),
            'part': r.get('name'),
            'anchored': r.get('anchored', []),
            'component_count': int(r.get('flex_component_count', 1)),
            'coverage': 'implicit_unverified',
            'reason': r.get('reason') or 'failed_implicit_capture',
            'failed_directions': failed_dirs,
            'inferred_from': r.get('inferred_from'),
            'detail': (
                f'Omitted part {r.get("name")} on {r.get("printed_object")} did not satisfy the capture rule '
                f'inferred from {r.get("inferred_from")} ({r.get("reason") or "failed"}); declare in PURPOSE.interlocks '
                f'and add mechanical capture if load-bearing, or leave undeclared if ornamental/non-structural.'
            ),
        })

    # Finding F: combine passing directions across rows sharing the same (frame, printed_object, anchored, flex)
    # AND include passing implicitly-extended rows so extended partial rules are counted too.
    passing_rows = [r for r in explicit_rows + implicit_rows if r.get('status') == 'pass' and r.get('directions')]
    pair_groups = {}
    for r in passing_rows:
        pkey = (
            r.get('frame'),
            r.get('printed_object'),
            tuple(sorted(r.get('anchored', []))),
            tuple(sorted(r.get('flex', []))),
        )
        pair_groups.setdefault(pkey, []).append(r)

    partial_dir_entries = []
    for pkey, group_rows in pair_groups.items():
        combined_dirs = [d for gr in group_rows for d in gr.get('directions', []) if d.get('status') == 'pass']
        combined_dc = _direction_coverage(combined_dirs)
        if len(group_rows) > 1:
            for gr in group_rows:
                gr['combined_direction_coverage'] = combined_dc
        if not combined_dc['complete_3d']:
            pair_name = group_rows[0]['name'] if len(group_rows) == 1 else ' + '.join(gr['name'] for gr in group_rows)
            partial_dir_entries.append({
                'name': pair_name,
                'tested': combined_dc['tested'],
                'untested_axes': combined_dc['untested_axes'],
                'coverage': group_rows[0].get('coverage', 'explicit'),
            })

    unverified_components = sum(int(o.get('component_count', 1)) for o in omitted_unverified)
    declared_count = explicit_count if global_cap_hit else len(explicit_rows)
    total_candidates = declared_count + implicit_passed + len(omitted_unverified)
    total_verified = explicit_passed + implicit_passed
    explicit_ok = (not global_cap_hit) and explicit_failed == 0 and len(explicit_rows) > 0

    coverage = {
        'total_candidates': total_candidates,
        'explicit_declared': declared_count,
        'explicit_passed': explicit_passed,
        'implicit_extended': len(implicit_rows),
        'implicit_passed': implicit_passed,
        'implicit_unverified': len(implicit_unverified_rows),
        'unassessed': len(unassessed),
        'total_verified': total_verified,
        'total_unverified': unverified_components,
        'unverified_parts': len(omitted_unverified),
        'unverified_components': unverified_components,
        'omitted_unverified': omitted_unverified,
        'partial_directions': len(partial_dir_entries),
    }
    if partial_dir_entries:
        coverage['partial_direction_interfaces'] = [
            {
                'name': e['name'],
                'tested': e['tested'],
                'untested_axes': e['untested_axes'],
            }
            for e in partial_dir_entries
        ]
    if assembly_frame_only:
        coverage['assembly_frame_only'] = assembly_frame_only
    result['coverage'] = coverage
    if isinstance(result.get('summary'), dict):
        result['summary'].update({
            'explicit_interfaces': declared_count,
            'implicit_interfaces': len(implicit_rows),
            'implicit_passed_interfaces': implicit_passed,
            'implicit_unverified_interfaces': len(implicit_unverified_rows),
            'unassessed_interfaces': len(unassessed),
            'unverified_components': unverified_components,
            'partial_direction_interfaces': len(partial_dir_entries),
            'total_candidate_interfaces': total_candidates,
        })

    def _omitted_phrase():
        omitted_names = ', '.join(
            f'{o["part"]} ({o["printed_object"]}: {o["reason"]})' for o in omitted_unverified
        )
        piece_label = (
            f'{unverified_components} unverified pieces across {len(omitted_unverified)} omitted part(s)'
            if unverified_components != len(omitted_unverified)
            else f'{unverified_components} omitted unverified'
        )
        return f'{piece_label}: {omitted_names}'

    # Recompute top-level status/says/fix:
    # - Global cap or inconclusive-only explicit rows become non-blocking not_checked (still reporting omitted unverified pieces).
    # - Real explicit geometric defects always stay fail, picking the first real defect for fix/says even if an inconclusive row came first.
    # - Passed explicit subsets with omitted unverified pieces or partial 3D directions never claim a blanket complete pass.
    if explicit_inconclusive_only:
        result['status'] = 'not_checked'
        result['inconclusive_only'] = True
        if global_cap_hit:
            result['reason'] = 'complexity_cap_exceeded'
            result['fix'] = result.get(
                'fix',
                'Interlock checker aggregate direction/interface cap exceeded (no geometric defect proven). '
                'Group comparable pads or inspect representative interfaces.',
            )
            base_says = (
                f'Interlock verification skipped at checker cap for {declared_count} declared interface(s) '
                f'(complexity_cap_exceeded; no geometric escape proven).'
            )
        else:
            first_inc = explicit_failed_rows[0]
            result['fix'] = first_inc.get(
                'fix',
                'Interlock verification did not complete due to checker limits or shallow contact (no geometric escape proven).',
            )
            inc_reasons = sorted({r.get('reason') or 'inconclusive' for r in explicit_failed_rows})
            base_says = (
                f'Interlock verification inconclusive for {explicit_failed}/{declared_count} declared interface(s) '
                f'({", ".join(inc_reasons)}; no geometric escape proven).'
            )
        if omitted_unverified:
            result['unverified_capacity'] = True
            result['says'] = f'{base_says} Also {_omitted_phrase()}.'
        else:
            result['says'] = base_says
    elif explicit_defect_rows:
        # Mixed or pure explicit geometric defects: always fail and prioritize the real defect over any earlier inconclusive row.
        result['status'] = 'fail'
        first_defect = explicit_defect_rows[0]
        result['fix'] = first_defect.get(
            'fix',
            'Fix failing interlock interfaces to ensure positive near-seat geometric lock with zero initial overlap.',
        )
        defect_names = ', '.join(f'{r["name"]} ({r.get("reason") or "failed"})' for r in explicit_defect_rows[:4])
        extra_bits = []
        if explicit_inconclusive_rows:
            inc_names = ', '.join(f'{r["name"]} ({r.get("reason") or "inconclusive"})' for r in explicit_inconclusive_rows[:4])
            extra_bits.append(f'{len(explicit_inconclusive_rows)} inconclusive ({inc_names})')
        if omitted_unverified:
            extra_bits.append(_omitted_phrase())
        result['says'] = (
            f'{len(explicit_defect_rows)}/{declared_count} declared interlock interface(s) failed: {defect_names}'
            + (f'; also {"; ".join(extra_bits)}' if extra_bits else '')
            + '.'
        )
    elif implicit_rows or omitted_unverified or partial_dir_entries:
        result['status'] = 'pass' if explicit_ok else 'fail'
        if explicit_ok:
            result.pop('fix', None)
            verified_dirs = sum(
                sum(1 for d in r.get('directions', []) if d.get('status') == 'pass')
                for r in explicit_rows + [r for r in implicit_rows if r.get('status') == 'pass']
            )
            checked_dirs = sum(
                len(r.get('directions', []))
                for r in explicit_rows + [r for r in implicit_rows if r.get('status') == 'pass']
            )
            denom = f'{total_verified}/{total_candidates}'
            breakdown = f'{explicit_passed} explicit' + (
                f' + {implicit_passed} implicitly extended' if implicit_passed else ''
            )
            if not omitted_unverified and not partial_dir_entries:
                result['says'] = (
                    f'All {denom} interlock interfaces passed ({breakdown}; '
                    f'{verified_dirs}/{checked_dirs} demanded withdrawal directions positively locked near seat, zero assumed adhesion).'
                )
            else:
                parts_msg = []
                if partial_dir_entries:
                    pbits = [
                        f'{e["name"]} (locked along {", ".join(e["tested"])}; '
                        f'not tested: {", ".join(e["untested_axes"]) or "non-spanning 3D"})'
                        for e in partial_dir_entries
                    ]
                    parts_msg.append(f'partial withdrawal directions only on {"; ".join(pbits)}')
                if omitted_unverified:
                    parts_msg.append(_omitted_phrase())
                result['says'] = (
                    f'{denom} interlock interfaces passed ({breakdown}; {verified_dirs}/{checked_dirs} verified directions locked); '
                    + '; '.join(parts_msg) + '.'
                )

    if partial_dir_entries:
        result['partial_directions'] = True
        if explicit_ok or explicit_inconclusive_only:
            result['unverified_capacity'] = True
        for e in partial_dir_entries:
            untested_str = ', '.join(e['untested_axes']) if e['untested_axes'] else 'unspanned 3D directions'
            result.setdefault('limits', []).append(
                f'Partial withdrawal directions on {e["name"]}: locked along {", ".join(e["tested"])}; '
                f'not tested: {untested_str}. Declare directions="axes" (or a 3D spanning set) if full capture is required, '
                'or keep partial if sliding along an untested axis is intended.'
            )

    if omitted_unverified:
        if explicit_ok or explicit_inconclusive_only:
            result['unverified_capacity'] = True
        by_obj = {}
        for o in omitted_unverified:
            cnt = int(o.get('component_count', 1))
            lbl = f'{o["part"]} ({cnt} pieces; {o["reason"]})' if cnt > 1 else f'{o["part"]} ({o["reason"]})'
            by_obj.setdefault(o.get('printed_object') or 'assembly', []).append(lbl)
        summary_parts = '; '.join(f'{obj}: {", ".join(items_)}' for obj, items_ in by_obj.items())
        result.setdefault('limits', []).append(
            f'Omitted co-printed multi-material parts not verified as load-bearing ({unverified_components} unverified '
            f'piece(s) across {len(omitted_unverified)} omitted part(s) — {summary_parts}). Declare any load-bearing part '
            'explicitly in PURPOSE.interlocks; leave ornamental/non-structural parts undeclared.'
        )

    if assembly_frame_only:
        names_list = ', '.join(f'{a["part"]} ({a["printed_object"]})' for a in assembly_frame_only)
        result.setdefault('limits', []).append(
            f'Checked in the use() assembly frame only (not bound to printed_object): {names_list}.'
        )

    return result
