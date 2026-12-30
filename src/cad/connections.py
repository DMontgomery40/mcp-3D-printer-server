"""Physical interfaces between printed members in use(). Measurements only.
The TypeScript engine resolves the measured magnetic layout before final selection.
"""
import math
import re
import numpy as np

WAYS = {"adhesive", "glue", "weld", "screw", "bolt", "thread", "pin", "key", "dovetail",
        "slide", "snap", "hook", "latch", "clip", "press_fit", "hinge", "printed_in_place", "magnet"}


def _name(s):
    if not isinstance(s, str) or not s.strip() or len(s) > 96 or not s.isprintable():
        raise ValueError("use a short, distinct body or connection name")
    return s.strip().removeprefix("hardware:").replace(" ", "_")


def _pair(v):
    if not isinstance(v, (tuple, list)) or len(v) != 2 or _name(v[0]) == _name(v[1]):
        raise ValueError("name two different members in each pair")
    return tuple(map(_name, v))


def connections(p):
    rows = p.get("connections", [])
    if not isinstance(rows, (tuple, list)) or len(rows) > 48:
        raise ValueError("give a list of up to 48 connections in PURPOSE")
    used, names, items, seam_sites = {}, set(), [], set()
    common = {"name", "by", "between", "postprocess_note"}
    magnetic = {"pairs", "poles", "retention", "grade", "grade_basis", "br_t", "service_c", "rated_c",
                "opening_n", "release_max_n", "factor", "mu", "tangent_n", "release_mm", "install_note",
                "floor_retention_mm", "thickness_tolerance_mm"}
    for row in rows:
        if not isinstance(row, dict) or row.get("by") not in WAYS:
            raise ValueError("each connection needs name, between, and by (e.g. magnet, screw, snap, adhesive, key or hinge)")
        name = _name(row.get("name"))
        unknown = set(row) - (common | magnetic if row["by"] == "magnet" else common)
        if unknown:
            raise ValueError(f"Unsupported field {min(unknown)} in {row['by']} connection {name}")
        if name in names:
            raise ValueError(f"duplicate connection {name}")
        names.add(name)
        item = dict(row, between=_pair(row.get("between")))
        if "postprocess_note" in row:
            pp = row["postprocess_note"]
            if not isinstance(pp, str) or not (1 <= len(pp.strip()) <= 200) or any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in pp):
                raise ValueError(f"invalid postprocess_note in connection {name}")
            item["postprocess_note"] = pp.strip()
        if item["by"] == "magnet":
            pairs = row.get("pairs")
            if not isinstance(pairs, (tuple, list)) or not 1 <= len(pairs) <= 16:
                raise ValueError(f"{name} needs 1 to 16 pairs of hardware labels in fixed, moving order")
            item["pairs"] = [_pair(j) for j in pairs]
            poles = item.get("poles", "N"*len(pairs))
            if not isinstance(poles, str) or len(poles) != len(pairs) or set(poles)-set("NS"):
                raise ValueError(f"{name} needs one N or S on the fixed face per pair")
            item["poles"] = poles
            if "grade" in item and (not isinstance(item["grade"], str) or
                    not re.fullmatch(r'N[0-9]{2}(?:M|H|SH|UH|EH|AH)?', item["grade"])):
                raise ValueError("use an NdFeB grade like N42 or omit it for an estimate")
            if "grade_basis" in row:
                gb = row["grade_basis"]
                if gb not in ("confirmed", "sensitivity", "illustrative"):
                    raise ValueError(f"invalid grade_basis in connection {name} (use confirmed or sensitivity)")
                if gb in ("sensitivity", "illustrative"):
                    item["grade_basis"] = "sensitivity"
                    if "grade" in item:
                        item["illustrative_grade"] = item.pop("grade")
                else:
                    item["grade_basis"] = "confirmed"
            if "grade" in row and "br_t" in row:
                raise ValueError("supply grade or br_t, not both")
            for k, lo, hi in (("br_t", .01, 2), ("service_c", -273, 1500), ("rated_c", -273, 1500),
                              ("opening_n", 0, 1e7), ("release_max_n", .001, 1e7), ("factor", 1, 1000),
                              ("mu", 0, 10), ("tangent_n", 0, 1e7), ("release_mm", .01, 1000)):
                if k in row and (type(row[k]) not in (int, float) or not lo <= row[k] <= hi):
                    raise ValueError(f"invalid {k} in connection {name}")
            labels = [s for p in item["pairs"] for s in p]
            if len(set(labels))!=len(labels):
                raise ValueError(f"{name} counts the same magnet twice on one seam")
            if "install_note" in row:
                note = row["install_note"]
                if not isinstance(note, str) or not (1 <= len(note.strip()) <= 200) or any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in note):
                    raise ValueError(f"invalid install_note in connection {name}")
                item["install_note"] = note.strip()
            if "floor_retention_mm" in row:
                fr = row["floor_retention_mm"]
                if isinstance(fr, dict):
                    fr_map = {}
                    for k_lbl, v_mm in fr.items():
                        nm = _name(k_lbl)
                        if nm not in labels or type(v_mm) not in (int, float) or not (0 <= v_mm <= 50):
                            raise ValueError(f"invalid floor_retention_mm in connection {name}")
                        fr_map[nm] = float(v_mm)
                    item["floor_retention_mm"] = fr_map
                elif type(fr) in (int, float) and 0 <= fr <= 50:
                    item["floor_retention_mm"] = {lbl: float(fr) for lbl in labels}
                else:
                    raise ValueError(f"invalid floor_retention_mm in connection {name}")
            if "thickness_tolerance_mm" in row:
                tt = row["thickness_tolerance_mm"]
                if isinstance(tt, dict):
                    tt_map = {}
                    for k_lbl, v_mm in tt.items():
                        nm = _name(k_lbl)
                        if nm not in labels or type(v_mm) not in (int, float) or not (0 <= v_mm <= 5):
                            raise ValueError(f"invalid thickness_tolerance_mm in connection {name}")
                        tt_map[nm] = float(v_mm)
                    item["thickness_tolerance_mm"] = tt_map
                elif type(tt) in (int, float) and 0 <= tt <= 5:
                    item["thickness_tolerance_mm"] = {lbl: float(tt) for lbl in labels}
                else:
                    raise ValueError(f"invalid thickness_tolerance_mm in connection {name}")
            allowed = ("bond", "cap", "capture", "press_fit", "enclose")
            how = item.get("retention")
            if isinstance(how, dict):
                how = {_name(k):v for k,v in how.items()}
                if set(how)!=set(labels) or any(v not in allowed for v in how.values()):
                    raise ValueError(f"{name} needs a retention method for every magnet")
            elif how in allowed:
                how = dict.fromkeys(labels,how)
            else:
                raise ValueError(f"{name} needs magnet retention (bond, cap, capture, press_fit, or enclose)")
            item["retention"] = how
            # Each physical site belongs to one pair per seam, even when a
            # second entry reverses the two hosts. A centre disc can also
            # participate on its other face in a different seam.
            seam = tuple(sorted(item["between"]))
            for pair in item["pairs"]:
                for label in pair:
                    if (seam, label) in seam_sites:
                        raise ValueError(f"{name} reuses hardware:{label} on the same magnetic seam")
                    seam_sites.add((seam, label))
                for label,host in zip(pair,item["between"]):
                    info = (host,how[label],item.get("grade"),item.get("br_t"))
                    if label in used and used[label]!=info:
                        raise ValueError(f"hardware:{label} needs a single host, installation method and grade")
                    used[label] = info
        items.append(item)
    return items


def unique(items, label, kind="printed member"):
    hits = [i for i, b in enumerate(items) if _name(b['name']) == label]
    if len(hits) != 1:
        raise ValueError(f"show one {kind} named {label} in use(), found {len(hits)}")
    return hits[0]


def validate(bodies, joined, fused, hardware=()):
    """Name the two actual pieces. Do not treat a declaration between
    arbitrary labels as permission to bridge unsupported empty space."""
    links, errors = [], []
    for c in joined:
        try:
            a, b = (unique(bodies, n) for n in c["between"])
            if tuple(sorted((a, b))) in fused:
                raise ValueError("both sides are one printed object")
            distance = float(bodies[a]["solid"].distance_to(bodies[b]["solid"]))
            if c["by"]=="magnet" and distance>.03:
                raise ValueError(f"members are {distance:.2f} mm apart. Show the closed position with bearing contact or model a spacer and its stops")
            if distance > .50:
                # Allow non-magnet connections bridged by modelled hardware (e.g. a bolt, rod, or spacer chain).
                bridged = False
                if c["by"] != "magnet" and hardware:
                    touch_a = [k for k, h in enumerate(hardware) if float(h["solid"].distance_to(bodies[a]["solid"])) <= .50]
                    touch_b = {k for k, h in enumerate(hardware) if float(h["solid"].distance_to(bodies[b]["solid"])) <= .50}
                    if touch_a and touch_b:
                        seen, todo = set(touch_a), list(touch_a)
                        while todo and not (seen & touch_b):
                            cur = todo.pop()
                            for nxt, h in enumerate(hardware):
                                if nxt not in seen and float(hardware[cur]["solid"].distance_to(h["solid"])) <= .50:
                                    seen.add(nxt); todo.append(nxt)
                        bridged = bool(seen & touch_b)
                if not bridged:
                    raise ValueError(f"members are {distance:.2f} mm apart, model the connecting geometry or hardware")
            links.append((a, b, c))
        except ValueError as e:
            errors.append({"requirement": "connection " + c["name"], "status": "fail", "says": str(e)})
    return links, errors


def surrounds(normals, axis):
    """A channel needs contact around its axis. If an open semicircle
    contains every face normal, one side is still free."""
    if len(normals) < 3:
        return False
    u = np.cross(axis, np.eye(3)[np.argmin(np.abs(axis))])
    x, y = normals @ u, normals @ np.cross(axis, u)
    active = x*x + y*y > 1e-12
    angles = np.sort(np.arctan2(y[active], x[active]))
    return bool(len(angles) >= 3 and np.max(np.diff(angles, append=angles[0] + 2*np.pi)) < np.pi - 1e-5)


def descent(patch):
    """Find a downhill translation tangent to, or leaving, every fitted
    face. Normal area cannot tell us the way out of a shallow pocket.
    Use a tiny slack for triangulation noise on opposing, parallel faces.
    """
    from scipy.optimize import linprog
    if patch is None:
        return None, False
    normals = np.unique(patch['normals'], axis=0)
    down = np.array([0., 0., -1.])
    # Compound rotations introduce small facet deviations when STEP is
    # tessellated. Use angular slack here, then test the fitted travel on
    # the exact solids. Suppress spurious drift on an effectively level rail.
    slack = 1e-4
    motion = linprog(-down, A_ub=normals, b_ub=np.full(len(normals), slack),
                     bounds=(-1, 1), method='highs')
    if not motion.success:
        raise ArithmeticError('No contact solution')
    if motion.x[2] >= -50 * slack:
        return None, surrounds(normals, down)
    slide = motion.x / np.linalg.norm(motion.x)
    sides = normals[np.abs(normals @ slide) < 10 * slack]
    if not surrounds(sides, slide):
        return slide, False
    # Refine against only tangent faces. A broad ceiling perpendicular
    # to the exit cannot vote for a sideways slide.
    _, axes = np.linalg.eigh(sides.T @ sides)
    axis = axes[:, 0]
    return (-axis if axis[2] > 0 else axis), True


def stopped_guide(anchor, slider, slide, play, budget):
    """Check the real solids along gravity and the downhill channel. An
    inconclusive probe is neither evidence of support nor proof of escape."""
    from interlocks import verify_interface, INCONCLUSIVE_REASONS
    directions = [[0., 0., -1.]]
    if slide is not None and slide[2] > -1 + 1e-6:
        directions.append(slide.tolist())
    record = {'bearing': anchor['name'], 'member': slider['name'], 'directions': directions,
              'assumed_play_mm': play, 'method': 'rigid_translation', 'capacity_verified': False}
    if budget.exhausted:
        return {**record, 'status': 'not_checked', 'reason': 'untested_budget_exceeded'}
    try:
        result = verify_interface(
            {'anchored': 'seat', 'flex': 'insert', 'directions': directions,
             'distance_mm': 4 * play, 'max_free_play_mm': play},
            {'seat': anchor['solid'], 'insert': slider['solid']}, _budget=budget)
    except Exception:
        return {**record, 'status': 'not_checked', 'reason': 'probe_error'}
    # The independent body collision check still rejects excessive overlap.
    # A small interference fit needs measured pull data, not a rigid sweep.
    unknown = result['reason'] in INCONCLUSIVE_REASONS or result['reason'] == 'initial_overlap'
    tested = result.get('directions', ())
    if (len(tested) == 2 and tested[0]['status'] == 'pass' and
            tested[1].get('path_proven_open') and not unknown):
        # Solve mg sin(theta) <= mu mg cos(theta) for a resting surface.
        # This never rescues a part free to translate straight down.
        record['required_static_mu'] = float(abs(slide[2]) / math.hypot(*slide[:2]))
    return {**record, 'status': 'not_checked' if unknown else result['status'], 'reason': result['reason']}


def bearing_paths(n, standing, touching, fused, how, links, members, pivots, *, stop=None):
    """Gravity can pass through a seat or a continuous printed solid.
    Face proximity alone cannot transmit tension. Track the extra edges
    required for support independently of the mass accounting graph."""
    guides={"key","pin","slide","dovetail"}
    attachments = {tuple(sorted((a,b))) for a,b,c in links if c["by"] not in guides|{"magnet"}} | set(fused)
    hinges = []
    for left, right in pivots:
        for i in left:
            for j in right:
                if i < n and j < n and i != j and j in touching[i]:
                    hinges.append((i,j))
    supports = [set() for _ in members]
    for i, near in enumerate(touching):
        for j in near:
            if j >= n and members[j].get("kind") != "hardware":
                # The independent payload support check owns this case.
                # A body can rest on a payload whose support is shared.
                supports[i].add(j)
            elif how(i, j) == "rests":
                supports[i].add(j)
            elif i >= n and members[i].get("kind") != "hardware" and how(i, j) == "grips":
                supports[i].add(j)
    def reach(additional=()):
        carried = set(standing).union(additional)
        queue = list(carried)
        while queue:
            for j in supports[queue.pop()] - carried:
                carried.add(j)
                queue.append(j)
        return carried
    by_weight = reach()
    for i,j in attachments:
        supports[i].add(j)
        supports[j].add(i)
    # A hinge can transmit transverse force. A claimed torque says
    # nothing about straight withdrawal along a vertical joint axis.
    for i,j in hinges:
        if how(i,j) != "rests" and how(j,i) != "rests":
            supports[i].add(j)
            supports[j].add(i)
    paths=[set(row) for row in supports]
    for a,b,c in links:
        if c["by"]=="magnet":
            supports[a].add(b)
            supports[b].add(a)
    carried, unchecked = reach(), set()
    if stop is not None:
        # Only consider real contact with an already supported printed member.
        # A cycle of loose keys cannot hold itself up. Keep these edges directed.
        tried = set()
        while True:
            extended = False
            for i in sorted(carried):
                if i >= n:
                    continue
                for j in sorted(touching[i] - carried):
                    if j >= n or (i, j) in tried or how(i, j) != 'grips':
                        continue
                    tried.add((i, j))
                    outcome = stop(i, j)
                    if outcome is None:
                        unchecked.add(j)
                    elif outcome:
                        paths[i].add(j)
                        supports[i].add(j)
                        extended = True
            if not extended:
                break
            carried = reach()
    # Unverified seats and the parts that rest on them stay separate from
    # verified load paths. They never take weight off a fastener.
    pending = reach(unchecked) - carried if unchecked else set()
    return by_weight, carried, paths, pending


def _disc(solid):
    """Read the analytic STEP cylinder. A bounding box alone also
    accepts tilted, hollow, or much smaller magnetic components."""
    from build123d import CenterOf, GeomType
    faces = list(solid.faces())
    caps = [f for f in faces if f.geom_type == GeomType.PLANE]
    barrel = [f for f in faces if f.geom_type == GeomType.CYLINDER]
    if len(caps)!=2 or len(barrel)!=1 or len(faces)!=3:
        raise ValueError("give each axial disc one cylindrical hardware body")
    a, b = (np.array(list(f.center(CenterOf.MASS)), float) for f in caps)
    t, r = float(np.linalg.norm(b-a)), float(barrel[0].radius)
    if not (.1 <= t <= 200 and .1 <= 2*r <= 200 and abs(float(solid.volume) - math.pi*r*r*t) < .001*t*r*r):
        raise ValueError("magnet shape or size is outside the solid disc model")
    return (a+b)/2, (b-a)/t, 2*r, t


def _frame(n):
    x = np.eye(3)[int(np.argmin(np.abs(n)))]
    x -= np.dot(n,x)*n
    x /= np.linalg.norm(x)
    return np.column_stack((x, np.cross(n,x), n))


def _intervals(solid, centre, direction):
    from build123d import Axis
    cuts = solid.intersect(Axis(tuple(centre), tuple(direction)))
    out = []
    for edge in cuts.edges() if cuts else ():
        a,b = sorted(float((np.array(tuple(p))-centre)@direction) for p in (edge.position_at(0),edge.position_at(1)))
        if b-a>1e-5:
            out.append((a,b))
    return sorted(out)


def _seat(solid, centre, frame, diameter, thickness, method, name):
    """Section the pocket, including the backstop and the entry path.
    A qualifying seat has an annulus and a floor, not a disc floating
    outside a nearby face. The separate overlap check covers the volume."""
    r, t = diameter/2, thickness/2
    along = frame[:,2]
    max_cover = max(2.0 * thickness, 10.0)
    def margins(at, axis, size, *, radial=False):
        ranges = _intervals(solid, at, axis)
        allowance=min(.15,.03*r) if radial and method=="press_fit" else 1e-4
        if any(a<size-allowance and b>allowance-size for a,b in ranges):
            raise ValueError(f"{name} intersects its host. Match the recess to the insert.")
        return [min((a-size for a,b in ranges if a>0),default=None),
                min((-b-size for a,b in ranges if b<0),default=None)]
    across = [m for k in range(6) for m in margins(centre,frame[:,:2]@np.array([math.cos(k*math.pi/6),math.sin(k*math.pi/6)]),r,radial=True)]
    rad_lim = max(.75,.12*diameter)
    closed_rad = [m is not None and m <= rad_lim for m in across]
    if sum(closed_rad) < 9:
        raise ValueError(f"{name} has no close-fitting seat around its circumference")
    margins_z = [margins(centre+frame[:,0]*u*r+frame[:,1]*v*r,along,t)
                 for u,v in [(0,0),(.72,0),(0,.72),(-.72,0),(0,-.72)]]
    rim_z = [margins(centre+frame[:,0]*(.85*r*math.cos(k*math.pi/4))+frame[:,1]*(.85*r*math.sin(k*math.pi/4)),along,t)
             for k in range(8)]
    # The rim carries the disc, so a push-out hole in the middle of the floor leaves a sound seat.
    covers = [all(m[sign] is not None and m[sign] <= max_cover for m in margins_z[1:]) for sign in range(2)]
    front_lip = covers[0] or sum(m[0] is not None and m[0] <= max_cover for m in rim_z) >= 6
    depths = [m for row in margins_z for m in row if m is not None and m <= max_cover]
    if not depths or min(depths)>.5 or not (any(covers) or front_lip):
        raise ValueError(f"{name} has no backing seat against its host")
    enclosed = all(covers)
    # Detect an open side-entry slot (2+ missing adjacent radial rays) when both axial faces are covered.
    ring_closed = closed_rad[::2] + closed_rad[1::2]
    open_side_slot = any(not ring_closed[k] and not ring_closed[(k + 1) % 12] for k in range(12))
    if enclosed and method != "enclose" and not open_side_slot:
        raise ValueError(f"{name} is closed on both faces. Model an accessible entry, or enclose it during the print.")
    if not enclosed and method == "enclose":
        raise ValueError(f"{name} has no closing roof. Fit it after printing or model the captive recess.")
    if enclosed and method == "enclose" and open_side_slot:
        raise ValueError(f"{name} has an open side slot around its rim and is not fully enclosed. Close the side wall or use a slide-in retention method.")
    clear_axial = any(all(m[k] is None or m[k] > max_cover for m in margins_z) for k in (0,1))
    if not enclosed and not clear_axial and not (method in ("cap","capture") and front_lip and all(m[1] is None or m[1] > max_cover for m in margins_z)):
        raise ValueError(f"{name} has no clear axial insertion path. Check assembly order and the lip.")
    if method in ("cap","capture") and not front_lip:
        raise ValueError(f"{name} can pull straight out of its host. Model the retaining lip or front cover, or specify a bond or press fit.")
    measured = [float(v) for v in across if v is not None]
    if method=="press_fit" and min(measured)>1e-4:
        raise ValueError(f"{name} has positive clearance all round. Give it retention or use a measured interference fit.")
    return {"radial_allowance_mm":[min(measured),max(measured)], "captive":enclosed and not open_side_slot,
            "access":"enclose" if enclosed and not open_side_slot else "side" if enclosed else "seam" if not front_lip else "back"}


def _release(a,b,own,other,n,travel):
    """Straight withdrawal of the selected members, with their inserts.

    For translation, separation changes by at most the distance travelled.
    Two endpoint gaps therefore certify an interval when their sum spans
    it. Split the widest uncertified interval first, even between the
    original samples. Persistent sliding contact can exhaust this budget.
    """
    import heapq
    from build123d import Pos, Compound
    fixed, moving = Compound([a]+own), Compound([b]+other)
    gaps = {}
    def measure(d):
        away = Pos(*map(float, n*d)) * moving
        gap = float(fixed.distance_to(away))
        if not math.isfinite(gap):
            raise ValueError("Unresolved withdrawal distance. Check the member and pocket solids.")
        if gap <= 1e-6:
            overlap = fixed.intersect(away)
            if overlap and sum(abs(float(s.volume)) for s in overlap.solids()) > 1e-6:
                raise ValueError(f"members collide {d:.4g} mm into withdrawal. Check key, pull direction and retaining lip.")
        gaps[d] = max(0., gap)
    for d in sorted({0., min(.1,travel*.1), travel*.25, travel*.5, travel*.75, travel}):
        measure(d)
    heap = []
    def consider(lo, hi):
        if hi - lo > gaps[lo] + gaps[hi] + 1e-7:
            heapq.heappush(heap, (lo-hi, lo, hi))
    for lo, hi in zip(gaps, list(gaps)[1:]):
        consider(lo, hi)
    while heap and -heap[0][0] > .002 and len(gaps) < 129:
        _, lo, hi = heapq.heappop(heap)
        mid = (lo+hi)/2
        measure(mid)
        consider(lo, mid)
        consider(mid, hi)
    return {"sampled_mm":travel, "distance_mm":travel, "end_gap_mm":gaps[travel],
            "poses":len(gaps), "sampled_only":bool(heap),
            "largest_unresolved_interval_mm":-heap[0][0] if heap else 0.}


def _magnets(link, bodies, things):
    first,second,c = link
    targets = [bodies[first]["solid"],bodies[second]["solid"]]
    magnets, entries, facing, layouts = [[],[]], [], [], [[],[]]
    pair_specs = c.get("pair_specs") or [{"grade": c.get("grade"), "br_t": c.get("br_t")}] * len(c["pairs"])
    for idx,(labels,pole) in enumerate(zip(c["pairs"],c["poles"])):
        spec = pair_specs[idx] if idx < len(pair_specs) else {}
        hardware = [things[unique(things,k,"hardware item")] for k in labels]
        if any(t.get("kind")!="hardware" for t in hardware):
            raise ValueError("a magnetic site must use purchased hardware, not a held load")
        pair = [_disc(t["solid"]) for t in hardware]
        pa,axis,d0,t0 = pair[0]
        pb,_,d1,t1 = pair[1]
        delta = pb-pa
        if delta@axis < 0:
            axis = -axis
        if not facing:
            normal = axis
            frame = _frame(normal)
        for i,(at,orientation,span,height) in enumerate(pair):
            if abs(orientation@normal)<.99999:
                raise ValueError("use parallel axial discs in one connection")
            outward = normal if i==0 else -normal
            method = c["retention"][labels[i]]
            entry = _seat(targets[i],at,_frame(outward),span,height,method,labels[i])
            entry["method"] = method
            north = pole=="N" if i==0 else pole=="S"
            site_entry = dict(entry,body=labels[i],host=c["between"][i],centre_mm=at.tolist(),
                              face_normal=outward.tolist(),facing="N" if north else "S",
                              diameter_mm=float(span),thickness_mm=float(height))
            if spec.get("grade"):
                site_entry["grade"] = spec["grade"]
            entries.append(site_entry)
            mating_face = at + outward * (height / 2.0)
            layouts[i].append((mating_face, north, float(span), float(height), spec))
            magnets[i].append(hardware[i]["solid"])
        dz_center = float(delta @ normal)
        gap = dz_center - (t0 + t1) / 2.0
        offset = float(np.linalg.norm(delta - normal * dz_center))
        if offset < (d0 + d1) / 2.0 - 1e-3 and abs(dz_center) < (t0 + t1) / 2.0 - 1e-3:
            raise ValueError(f"the discs {labels[0]} and {labels[1]} physically collide (gap {gap:.2f}, offset {offset:.2f} mm)")
        if abs(gap) > 200 or offset > 1000:
            raise ValueError(f"the faces of {labels[0]} and {labels[1]} are outside the calculation window (gap {gap:.2f}, offset {offset:.2f} mm)")
        facing.append({"gap_mm":float(gap),"offset_mm":offset,
                       "fixed_diameter_mm":float(d0),"fixed_thickness_mm":float(t0),
                       "moving_diameter_mm":float(d1),"moving_thickness_mm":float(t1)})
    origin=np.mean([x[0] for x in layouts[0]],axis=0)
    def positions(group):
        out = []
        for face_pt, north, span, height, spec in group:
            x,y,z = (face_pt-origin)@frame
            if max(abs(x),abs(y))>1000 or abs(z)>200:
                raise ValueError("layout exceeds the 2 m x 0.4 m calculation window")
            item = {"x_mm":float(x),"y_mm":float(y),"z_mm":float(z),"pole":"N" if north else "S",
                    "diameter_mm":span,"thickness_mm":height}
            if spec.get("grade"):
                item["grade"] = spec["grade"]
            elif spec.get("br_t") is not None:
                item["br_t"] = float(spec["br_t"])
            out.append(item)
        return out
    all_d = [x[2] for g in layouts for x in g]
    all_t = [x[3] for g in layouts for x in g]
    nom_gap = max(0.0, max(e["gap_mm"] for e in facing))
    layout = {"fixed":positions(layouts[0]),"moving":positions(layouts[1]),"gap_mm":nom_gap,
              "diameter_mm":max(all_d),"thickness_mm":max(all_t),
              **{k:c[k] for k in ("br_t","grade") if k in c and c[k] is not None}}
    motion = _release(*targets,*magnets,normal,float(c["release_mm"])) if c.get("release_mm") else None
    if motion and motion["end_gap_mm"]<.01:
        raise ValueError("the stated withdrawal does not clear the other member")
    return {"normal":normal.tolist(),"origin_mm":origin.tolist(),"pairs":facing,
            "layout":layout,"seats":entries,"retention":c["retention"],"release":motion}


def _print_positions(record, bodies, pieces, floor_retention=None, install_note=None, thickness_tolerance=None, notes=None):
    """Transfer measured insert centres and pole directions from the installed
    solids into the actual build, using the same rigid identity test as use().
    In a symmetric part choose one consistent assembly for all sites, preferring
    translation alone. Never guess from bounding boxes, meshed or mirrored parts."""
    from purpose import _exact, _matching_properties, _lays, _turns
    from itertools import chain
    from build123d import Pos, Cylinder
    up = np.array([0., 0., 1.])
    poses = {}
    for s in record["seats"]:
        s["axial_play_mm"]=s["away_mm"]=0.
        if s["method"]!="enclose":
            continue
        r = s["diameter_mm"] / 2.0
        h = s["thickness_mm"]
        host, label = s["host"], s["body"]
        if host not in poses:
            matches = [(i,p) for i,p in enumerate(pieces) if _name(p["object"]) == host]
            if len(matches) != 1:
                raise ValueError(f"{host} must identify exactly one solid and object in project_3mf")
            _, piece = matches[0]
            used = _exact(bodies[unique(bodies,host)]["solid"])
            if not _matching_properties(used,piece):
                raise ValueError(f"{host} does not match the printed host")
            turn = next((t for t in chain([np.eye(3)],_turns(used,piece,False)) if
                         np.linalg.det(t)>.99999 and _lays(used,piece,t)), None)
            if turn is None:
                raise ValueError(f"{host} needs an unmirrored match to its printed solid")
            poses[host] = piece, turn, piece["com"]-turn@used["com"]
        piece, turn, shift = poses[host]
        at = turn @ np.array(s["centre_mm"]) + shift
        axis = turn @ np.array(s["face_normal"])
        if np.linalg.norm(axis[:2])*r > .001 or abs(axis[2]) < .99999:
            raise ValueError(f"{host}: put the open face of {label} parallel to the bed or fit it after printing")
        face = s["facing"] if axis[2] > 0 else ("S" if s["facing"]=="N" else "N")
        def bounds(point):
            ranges = _intervals(piece["solid"],point,up)
            floor = max((b for a,b in ranges if b<0),default=None)
            roof = min((a for a,b in ranges if a>0),default=None)
            if floor is None or roof is None:
                raise ValueError(f"{label} needs a complete pocket floor and roof")
            return floor+at[2], roof+at[2]
        samples = np.asarray([bounds(at)]+[bounds(at+.97*r*np.array([math.cos(t),math.sin(t),0.]))
                                           for t in np.arange(12)*math.pi/6])
        floor, roof = float(max(samples[:,0])), float(min(samples[:,1]))
        if np.ptp(samples[:,0])>.01 or np.ptp(samples[:,1])>.01:
            raise ValueError(f"{label} needs a flat seat and level closing roof")
        pad_mm = float(floor_retention[label]) if isinstance(floor_retention, dict) and label in floor_retention else 0.0
        tol_mm = float(thickness_tolerance[label]) if isinstance(thickness_tolerance, dict) and label in thickness_tolerance else 0.0
        if pad_mm > 0.0 or tol_mm > 0.0:
            net_headroom = roof - floor - h - pad_mm - tol_mm
            if net_headroom < .05 - 1e-5:
                parts_msg = ([f"{pad_mm:.3f} mm floor retention"] if pad_mm > 0.0 else []) + ([f"{tol_mm:.3f} mm thickness tolerance"] if tol_mm > 0.0 else [])
                raise ValueError(f"{label} has only {net_headroom:.3f} mm headroom after {' and '.join(parts_msg)}; deepen the pocket or tighten the stack.")
            if pad_mm > 0.0:
                floor_offset = float(at[2] - h/2 - floor)
                if floor_offset < pad_mm - .01:
                    raise ValueError(f"{label} sits {floor_offset:.3f} mm above the pocket floor in use(), less than the declared {pad_mm:.3f} mm floor retention thickness.")
        elif roof-floor-h<.05-1e-5:
            raise ValueError(f"{label} has too little headroom. Leave clearance for seating and layer rounding.")
        # A clear centre line is insufficient. The entire disc and its rim
        # need a vertical loading path through the walls below the first roof.
        radial = min(s["radial_allowance_mm"])
        slack = min(.025,radial*.5)
        if slack<.005:
            raise ValueError(f"allow installation clearance around {label}")
        tool = Pos(float(at[0]),float(at[1]),(floor+roof)/2)*Cylinder(r+slack,roof-floor-.002)
        cut = piece["solid"].intersect(tool)
        if cut and sum(v.volume for v in cut.solids())>1e-5:
            raise ValueError(f"{label} cannot pass the printed rim before the roof closes")
        build_entry = {"plate":piece["plate"],"object":piece["object"],"up":face,
                       "x_mm":float(at[0]),"y_mm":float(at[1]),"floor_mm":floor,"roof_mm":roof,
                       "min_radial_mm":float(radial),"diameter_mm":2*r,"thickness_mm":h}
        if pad_mm > 0.0:
            build_entry["floor_retention_mm"] = pad_mm
            s["floor_retention_mm"] = pad_mm
        if tol_mm > 0.0:
            build_entry["thickness_tolerance_mm"] = tol_mm
            s["thickness_tolerance_mm"] = tol_mm
        if install_note:
            build_entry["install_note"] = install_note
            s["install_note"] = install_note
        s["build"] = build_entry
        eff_floor = floor + pad_mm
        s["axial_play_mm"] = float(max(0.0, roof - eff_floor - h))
        s["away_mm"] = float(max(0.0, roof - at[2] - h/2) if axis[2] < 0 else max(0.0, at[2] - eff_floor - h/2))
    # Where seating is not constrained by adhesive, screen the opening
    # load at the widest possible separation and the release effort at the
    # closest. The nominal installed pose is still reported separately.
    seats = record["seats"]
    worst = max(e["gap_mm"]+sum(v["away_mm"] for v in seats[2*i:2*i+2]) for i,e in enumerate(record["pairs"]))
    best = min(e["gap_mm"]-sum(v["axial_play_mm"]-v["away_mm"] for v in seats[2*i:2*i+2]) for i,e in enumerate(record["pairs"]))
    if worst>200 or best<-.001:
        raise ValueError("allow a feasible gap at both limits of insert travel")
    record["gap_limits_mm"] = [float(max(0,best)),float(worst)]
    if notes is not None:
        by_plate = {}
        for s in seats:
            b = s.get("build")
            if b:
                by_plate.setdefault(b["plate"], []).append(b["roof_mm"])
        for plate_num, roofs in sorted(by_plate.items()):
            uniq = sorted({round(v, 3) for v in roofs})
            close_pairs = [(a, b) for a, b in zip(uniq, uniq[1:]) if 0.02 < (b - a) <= 1.0]
            if close_pairs:
                span_desc = ", ".join(f"{a:g} and {b:g} mm" for a, b in close_pairs)
                notes.append(f"Enclosed pocket roofs on plate {plate_num} are within 1 mm ({span_desc}), causing closely spaced pauses; wait for each assigned stop or align pocket roofs to one height for a single pause.")


def contact_levels(paths, seeds, excluded=frozenset()):
    """Shortest number of contact edges from a support, omitting unreachable nodes."""
    levels = {u:0 for u in seeds if u not in excluded}
    queue = list(levels)
    for u in queue:
        for v in paths[u]:
            if v not in levels and v not in excluded:
                levels[v] = levels[u]+1
                queue.append(v)
    return levels


def _plan(links,bodies,things,standing,paths):
    """Root each seam at the actual support. A lip resting on the
    member is a bearing. A neighbouring module touching it is not.
    Equal, parallel pairs split across entries are a single field."""
    n = len(bodies)
    supports = [set(row) for row in paths] if paths else [set() for _ in bodies+things]
    fixed = {i for i in standing}
    owners = {}
    for a,b,c in links:
        if c["by"]=="magnet":
            for x,y in c["pairs"]:
                owners[x], owners[y] = a,b
        else:
            if c["by"] not in ("key","pin","slide","dovetail"):
                supports[a].add(b)
                supports[b].add(a)
    # A seated magnet belongs to its own housing, even if it touches
    # the opposing disc. Only the magnetic connection crosses the seam.
    for i,t in enumerate(things,n):
        if t["kind"]!="hardware" or _name(t["name"]) not in owners:
            continue
        host = owners[_name(t["name"])]
        for row in supports:
            row.discard(i)
        supports[host].add(i)
        supports[i] = {v for v in supports[i] if v>=n and things[v-n]["kind"]=="held"}
    whole = [set(q) for q in supports]
    for a,b,c in links:
        if c["by"]=="magnet":
            whole[a].add(b)
            whole[b].add(a)
    roots = contact_levels(whole, fixed)
    merged = {}
    planned = []
    for a,b,c in links:
        if c["by"]!="magnet":
            planned.append((a,b,c,None))
            continue
        if roots.get(a,math.inf)>roots.get(b,math.inf):
            a,b = b,a
            c = dict(c,between=c["between"][::-1],pairs=[pair[::-1] for pair in c["pairs"]],
                     poles="".join("N" if p=="S" else "S" for p in c["poles"]))
        if (b,a) in merged:
            a,b = b,a
            c = dict(c,between=c["between"][::-1],pairs=[pair[::-1] for pair in c["pairs"]],
                     poles="".join("N" if p=="S" else "S" for p in c["poles"]))
        if (a,b) in merged:
            existing = merged[a,b]
            keys = ("release_mm","mu","factor","opening_n","tangent_n","release_max_n","service_c","rated_c","install_note","postprocess_note","grade_basis")
            if any(c.get(k)!=existing.get(k) for k in keys) or len(c["pairs"])+len(existing["pairs"])>16:
                raise ValueError("Group the magnets on one seam with a consistent load, rating and removal requirement (up to 16 pairs).")
            existing["retention"].update(c["retention"])
            if "floor_retention_mm" in c:
                existing.setdefault("floor_retention_mm", {}).update(c["floor_retention_mm"])
            if "thickness_tolerance_mm" in c:
                existing.setdefault("thickness_tolerance_mm", {}).update(c["thickness_tolerance_mm"])
            existing["pairs"].extend(c["pairs"])
            existing["poles"]+=c["poles"]
            existing["pair_specs"].extend([{"grade": c.get("grade"), "br_t": c.get("br_t")}] * len(c["pairs"]))
            if existing.get("grade") != c.get("grade"):
                existing.pop("grade", None)
            if existing.get("br_t") != c.get("br_t"):
                existing.pop("br_t", None)
            existing["name"]=(existing["name"]+"+"+c["name"])[:96]
            continue
        merged[a,b] = current = dict(c,pairs=list(c["pairs"]),
                                     pair_specs=[{"grade": c.get("grade"), "br_t": c.get("br_t")}] * len(c["pairs"]))
        # Analyze a cut through the magnetic connection. Stop at
        # members carried on the fixed side or an independent mount.
        cut=[set(q) for q in whole]
        cut[a].discard(b)
        cut[b].discard(a)
        separate=set(contact_levels(cut,fixed|{a},{b}))
        carried=set(contact_levels(cut,[b],separate))
        if b in fixed:
            carried={b}
        rests = b in supports[a]
        planned.append((a,b,current,(carried,rests,b in fixed)))
    return planned


def _loading(a,b,c,bodies,things,weights,group,normal,origin,jolt):
    n=len(bodies)
    moving,rests,independent=group
    forces=weights(sorted(moving))
    mass_g=sum(m for _,m,_ in forces)
    if not mass_g>0:
        raise ValueError("the carried member needs a positive mass")
    com=sum(m*x for _,m,x in forces)/mass_g
    g=9.80665*mass_g/1000.
    coords=_frame(normal)
    arm=(com-origin)@coords
    load=np.array([0.,0.,-g])
    withdrawal_gravity = float(load @ normal)
    # A mount already supporting this member takes its dead weight.
    # A real shoulder carries vertical shear. Keep the overturning moment
    # about that contact, including eccentric hanging loads.
    bearing=None
    if independent:
        load*=0
        bearing="separate mount"
    elif rests and abs(normal[2])<.001:
        from purpose import _lies
        # A sloping guide also exerts a horizontal reaction. A nearby shelf
        # across a play gap may not bear at all in the installed pose.
        from purpose import EXACT_MM
        contact = _lies(bodies[b], bodies[a], EXACT_MM)
        if contact:
            down = contact["normals"][:,2] < -1 + 1e-8
            area = contact["areas"][down]
            if area.sum()>0:
                at = np.average(contact["tri"][down].mean(axis=1),axis=0,weights=area)
                arm=(com-at)@coords
                bearing="printed shoulder"
    gravity=coords.T@load
    moment=np.cross(arm,gravity)
    if bearing:
        gravity*=0
    return {"mass_g":mass_g,"withdrawal_gravity_n":withdrawal_gravity,"gravity_n":gravity.tolist(),"moment_nmm":moment.tolist(),"bearing":bearing,
            "arm_mm":arm.tolist(),"mass_centre_mm":((com-origin)@coords).tolist(),"shock_n":jolt*g,
            "moving":[bodies[k]["name"] if k<n else things[k-n]["label"] for k in sorted(moving)]}


def inspect(links, bodies, things, weights, compiled, standing, paths, results, notes, pieces):
    from purpose import _patch
    records = []
    orientations = {}
    try:
        plan=_plan(links,bodies,things,standing,paths)
    except ValueError as e:
        results.append({"requirement":"assembly links","status":"fail","says":str(e),"fix":str(e)})
        return records
    for a,b,c,group in plan:
        what = "connection " + c["name"]
        try:
            record = {k:c[k] for k in ("name","between","by","opening_n","release_max_n","service_c","rated_c",
                                         "factor","mu","tangent_n","release_mm","install_note","postprocess_note",
                                         "grade_basis","illustrative_grade") if k in c}
            if c["by"]=="magnet":
                record.update(_magnets((a,b,c),bodies,things))
                normal, origin = np.array(record["normal"]), np.array(record["origin_mm"])
                # Small isolated pads can form a wide bearing polygon even
                # if total area falls below the general mount threshold.
                contact = _patch([bodies[b]["mesh"]], bodies[a]["mesh"], .03)
                support = []
                if contact:
                    from shapely.geometry import MultiPoint
                    face = contact["normals"]@normal < -.98
                    points = (contact["tri"][face].reshape(-1,3)-origin)@_frame(normal)
                    if len(points)>2:
                        plane = float(np.median(points[:,2]))
                        footprint = MultiPoint(points[:,:2]).convex_hull
                        if np.ptp(points[:,2])>.03:
                            record["plane_limits_mm"]=[float(points[:,2].min()),float(points[:,2].max())]
                        if footprint.area>1:
                            support = list(footprint.simplify(.005).exterior.coords)[:-1]
                            record["plane_mm"] = plane
                if len(support)>256:
                    support = support[::math.ceil(len(support)/256)]
                record["support_mm"] = support
                record["demand"] = _loading(a,b,c,bodies,things,weights,group,normal,origin,compiled["jolt_g"])
                for site in record["seats"]:
                    label=site["body"]
                    direction=np.asarray(site["face_normal"])*(1 if site["facing"]=="N" else -1)
                    if label in orientations:
                        previous, seam = orientations[label]
                        if np.dot(direction,previous)<.99999 or np.dot(seam,site["face_normal"])>-.99999:
                            raise ValueError(f"hardware:{label} must use opposite faces and one consistent polarity across both joints")
                        notes.append(f"{label} participates in two joints. Pair estimates omit the other members' fields. Test the full stack.")
                    orientations[label]=(direction,site["face_normal"])
                if not pieces:
                    raise ValueError("magnetic connections need build() to return project_3mf() so the printable 3MF carries the magnet guide and polarity instructions (fit-after magnets still use no layer pause)")
                if "enclose" in c["retention"].values():
                    _print_positions(record,bodies,pieces,c.get("floor_retention_mm"),c.get("install_note"),c.get("thickness_tolerance_mm"),notes)
                elif c.get("install_note"):
                    for s in record["seats"]:
                        s["install_note"] = c["install_note"]
                results.append({"requirement":what+" seats","status":"pass",
                    "says":f'{len(record["pairs"])} opposing pairs measured on {bodies[a]["name"]} and {bodies[b]["name"]}. '
                           f'Largest face gap {record["layout"]["gap_mm"]:.3f} mm.'})
                notes.append(f"physical seating, polarity and real release effort of {c['name']}")
            else:
                pp_msg = f' Post-processing: {c["postprocess_note"]}' if c.get("postprocess_note") else ""
                results.append({"requirement":what,"status":"pass","unverified_capacity":True,
                                "says":f'{c["by"]} between {bodies[a]["name"]} and {bodies[b]["name"]}. '
                                       f'Connection declared. Capacity needs separate evidence.{pp_msg}'})
                notes.append(f"load capacity of {c['name']} ({c['by']} between {bodies[a]['name']} and {bodies[b]['name']}): declaration checked, capacity unverified")
                if c.get("postprocess_note"):
                    notes.append(f"post-processing of {c['name']}: {c['postprocess_note']}")
            records.append(record)
        except ValueError as e:
            results.append({"requirement":what,"status":"fail","says":str(e),
                            "fix":f"Correct {c['name']}. {e}"})
    return records

