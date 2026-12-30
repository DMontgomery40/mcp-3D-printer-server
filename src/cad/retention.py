"""Directional rigid escape screen on the in-use solids, in mm.

Follow a fixed surface point backwards into the payload frame, or a payload
surface point forwards into a fixed part. An entrance through an opposed face
followed by a point strictly inside the other solid witnesses a collision.
Subtract the combined geometric allowance and measured mesh errors from the
distance to the nearest boundary, including interior holes. A few missed
samples can reject a workable stop. A miss never establishes a clear path.
"""
import math

import numpy as np

AXES = [[s if j == i else 0 for j in range(3)] for i in range(3) for s in (1, -1)]
MAX_RAYS = 24000
# Least cosine between the escape direction and a stop's face. A ball meets its socket's
# mouth on a face 65 to 80 degrees off the pull, and still cannot pass.
CONTRAST = .1


def validate(d):
    def number(x):
        return type(x) in (float, int) and -1e6 < x < 1e6
    if not isinstance(d, dict) or set(d) != {'directions', 'travel_mm', 'allowance_mm'}:
        raise ValueError('A capture needs directions ("axes" for ±X/Y/Z, or a list of vectors), travel_mm and allowance_mm')
    travel, allowance = d['travel_mm'], d['allowance_mm']
    if not number(travel) or not number(allowance) or not 0 <= allowance < travel <= 250:
        raise ValueError('Use a nonnegative combined capture allowance smaller than the permitted travel (0 to 250 mm)')
    dirs = d['directions']
    if dirs == 'axes':
        return AXES
    if not isinstance(dirs, (list, tuple)) or not 1 <= len(dirs) <= 26 or any(
            not isinstance(v, (list, tuple)) or len(v) != 3 or not all(map(number, v)) or math.hypot(*v) < 1e-9 for v in dirs):
        raise ValueError('Use "axes" or 1 to 26 nonzero xyz vectors for capture directions')
    return [list(np.array(v, float) / math.hypot(*v)) for v in dirs]


def _sites(surface, other, vector, travel, count):
    """Sample both large planes and small ledges. Exclude backfaces and distant triangles."""
    m = surface['mesh']
    lo, hi = other['mesh'].bounds
    delta = vector * travel
    low, high = lo - np.maximum(delta, 0), hi - np.minimum(delta, 0)
    tri = m.triangles
    keep = np.flatnonzero(((tri.max(axis=1) >= low - .001) & (tri.min(axis=1) <= high + .001)).all(axis=1)
                           & (m.face_normals @ vector >= CONTRAST))
    if not len(keep):
        return [], []
    ranked = keep[np.argsort(-m.area_faces[keep], kind='stable')]
    if len(ranked) > count // 2:
        top = max(1, count // 4)
        ranked = np.concatenate((ranked[:top],ranked[np.linspace(top,len(ranked)-1,top,dtype=int)]))
    triangles = tri[ranked]
    # Probe near vertices and edges as well as face interiors to catch a narrow return.
    barycentric = ((1/3,)*3, (.9,.05,.05), (.05,.9,.05), (.05,.05,.9),
                   (.48,.48,.04), (.04,.48,.48), (.48,.04,.48), (.98,.01,.01),
                   (.01,.98,.01), (.01,.01,.98), (.2,.4,.4), (.4,.2,.4), (.4,.4,.2))
    pts = np.einsum('ji,kil->jkl', np.array(barycentric),triangles).reshape((-1,3))
    outward = np.tile(m.face_normals[ranked], (len(barycentric), 1))
    inside = ((pts >= low - .001) & (pts <= high + .001)).all(axis=1)
    return pts[inside][:count], outward[inside][:count]


def _stop(site, other, vector, travel, allowance, count):
    from geometry import fast_closest_distance
    body = other['closed']
    if body is None or site['closed'] is None:
        return None
    err = float(site['mesh'].metadata['off'] + other['mesh'].metadata['off'])
    radius = err + allowance
    if not math.isfinite(err) or radius >= travel:
        return None
    samples, origins, inwards, depths, approach = [], [], [], [], []
    site_body = site['closed']
    # Include a tangency at the start, but reject a point embedded at rest.
    for p, outward in zip(*_sites(site, other, vector, travel, count)):
        eps = 1e-6
        hits = body.ray_cast(p - eps * vector, p + travel * vector)
        if not hits:
            continue
        entry = (travel + eps)*hits[0].distance - eps
        cosine = -np.dot(vector, hits[0].normal)
        if entry < -1e-7 or cosine < CONTRAST:
            continue
        leave = travel
        if len(hits)>1:
            leave = min(travel, (travel+eps)*hits[1].distance-eps)
        if leave-entry <= radius:
            continue
        # Test in the interior of the first interval, and also at the end if still inside.
        for d in ([travel, (entry+leave)/2] if len(hits)==1 else [(entry+leave)/2]):
            if d-entry > radius:
                samples.append(p + d * vector)
                origins.append(p)
                inwards.append(-outward)
                approach.append(max(entry, 0.))
                depths.append(d)
    if not samples:
        return None
    distances = fast_closest_distance(other['mesh'], np.asarray(samples))
    order = np.argsort(-distances, kind='stable')
    solids_other = list(other['solid'].solids())
    solids_site = list(site['solid'].solids())
    for idx in order:
        i = int(idx)
        margin = float(distances[i]) - radius
        if not math.isfinite(margin) or margin <= 1e-6:
            break
        # Triangle rays can graze a sharp edge. Confirm occupancy on the original
        # solids, including voids, before crediting any stop to a mesh hit; do not
        # let one grazing outlier poison deeper valid samples.
        point = tuple(map(float, samples[i]))
        if not any(s.is_inside(point) for s in solids_other):
            continue
        # Reject sub-allowance specks/foils on `site` itself: the blocking feature
        # must extend deeper than `radius` behind the contact point and have
        # cross-sectional clearance exceeding half `radius`.
        # Look straight in from the face, since a sloped one is barely entered along the pull.
        orig, inward = origins[i], inwards[i]
        probe_len = max(travel, 2.0 * radius + 1.0)
        in_hits = site_body.ray_cast(orig + 1e-4 * inward, orig + probe_len * inward)
        site_span = probe_len if not in_hits else (probe_len - 1e-4) * in_hits[0].distance + 1e-4
        if site_span <= radius:
            continue
        site_mid = orig + min(0.5 * site_span, radius) * inward
        if not any(s.is_inside(tuple(map(float, site_mid))) for s in solids_site):
            continue
        site_clear = float(fast_closest_distance(site['mesh'], np.asarray([site_mid]))[0])
        if not math.isfinite(site_clear) or site_clear <= 0.5 * radius:
            continue
        return dict(at_travel_mm=round(depths[i],6), nominal_entry_mm=round(approach[i],6),
                    boundary_distance_mm=round(float(distances[i]),6), mesh_error_mm=round(err,6),
                    residual_mm=round(margin,6))
    return None


def inspect(held, parts, declaration):
    """Do not count the world, other payloads, a screen or unattached hardware."""
    dirs = validate(declaration)
    travel, allowance = declaration['travel_mm'], declaration['allowance_mm']
    lo, hi = held['mesh'].bounds
    per = MAX_RAYS // (2*len(dirs))
    rows=[]
    for u in dirs:
        v = np.asarray(u, float)
        low = lo + np.minimum(0., v*travel)
        high = hi + np.maximum(0., v*travel)
        near = [p for p in parts if np.all(p['mesh'].bounds[1] >= low) and np.all(p['mesh'].bounds[0] <= high)]
        best=None
        for p in near[:per//4]:
            for site, other, vector in ((p, held, -v),(held, p, v)):
                result=_stop(site, other, vector, travel, allowance, max(4,per//len(near)))
                if result and (not best or result['residual_mm'] > best['residual_mm']):
                    best=dict(result, part=p['name'])
        rows.append(dict(direction=[round(float(x),7) for x in u], witness=best))
    missing=[r['direction'] for r in rows if not r['witness']]
    name=held['name']
    return {'requirement':f'capture {name}', 'status':'fail' if missing else 'pass',
            'travel_mm':travel,'allowance_mm':allowance,'directions':rows,
            'says':f'{len(rows)-len(missing)}/{len(rows)} specified straight escape directions for {name} meet a geometric stop within {travel:g} mm allowing {allowance:g} mm combined error.',
            **({'fix':f'No resolved stop for {name} along {missing[:6]}. Check the pose, intended play and tolerance stack. Add or reposition a shoulder, lip or closure and check its opening path. A close sliding fit gives no holding force.'} if missing else {})}

