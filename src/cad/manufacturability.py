"""Pre-slice geometric manufacturability screen for horizontal unsupported roofs, cantilevers, and open-mouth bridges.

Samples nearby manifold3d cross-sections and estimates penetration into unsupported
space with boundary and interior probes. Bridge directions and spans are sampled.
Actual extrusion paths, anchorage, cooling and support material require a slice.
Shared by bambu-printer-mcp and mcp-3D-printer-server.
"""
import math
import re
import time
import numpy as np
import manifold3d as mf


def _material_thresholds(material):
    m = (material or "").upper()
    if re.search(r"(?<![A-Z0-9])(?:PET[- ]?G|TPU|TPE|ASA|ABS|P?PA(?:HT)?|NYLON|PC(?:TG)?|PVB|HIPS)(?![A-Z])", m):
        return {"bridge_mm": 15.0, "mouth_mm": 12.0, "cantilever_mm": 5.0}
    if re.search(r"(?<![A-Z0-9])PLA(?![A-Z])", m):
        return {"bridge_mm": 24.0, "mouth_mm": 18.0, "cantilever_mm": 5.0}
    return {"bridge_mm": 18.0, "mouth_mm": 14.0, "cantilever_mm": 5.0}


def _safe_slice_union(mm, z, eps=1e-4):
    """Union across [z - eps, z, z + eps] so an exact-plane mesh degeneracy never drops a supported sector."""
    acc = None
    for dz in (-eps, 0.0, eps):
        s = mm.slice(float(z + dz))
        if s.is_empty():
            continue
        acc = s if acc is None else (acc + s)
    return acc if acc is not None else mf.CrossSection()


def _safe_slice_intersect(mm, z, eps=1e-4):
    """Intersect across [z - eps, z + eps] so a degenerate thin sliver never looks like a real solid ceiling."""
    a = mm.slice(float(z - eps))
    b = mm.slice(float(z + eps))
    if a.is_empty() or b.is_empty():
        return mf.CrossSection()
    return a ^ b


def _poly_edges(polys):
    """Flatten list of 2D Nx2 polygon loops into (p0, p1) segment arrays."""
    starts, ends = [], []
    for loop in polys:
        pts = np.asarray(loop, dtype=float)
        if len(pts) < 3:
            continue
        starts.append(pts)
        ends.append(np.roll(pts, -1, axis=0))
    if not starts:
        return np.zeros((0, 2)), np.zeros((0, 2))
    return np.vstack(starts), np.vstack(ends)


def _point_to_segments_min_dist(points, seg_a, seg_b):
    """Exact minimum 2D Euclidean distance from each point in (M, 2) to segment set (S, 2)-(S, 2)."""
    if not len(points) or not len(seg_a):
        return np.full(len(points), np.inf)
    ab = seg_b - seg_a  # (S, 2)
    ab_len2 = np.einsum("ij,ij->i", ab, ab)
    out = np.full(len(points), np.inf)
    chunk = 256
    for i in range(0, len(points), chunk):
        p = points[i:i + chunk]  # (C, 2)
        ap = p[:, None, :] - seg_a[None, :, :]  # (C, S, 2)
        denom = np.maximum(ab_len2[None, :], 1e-18)
        t = np.clip(np.einsum("csj,sj->cs", ap, ab) / denom, 0.0, 1.0)
        proj = seg_a[None, :, :] + t[:, :, None] * ab[None, :, :]
        diff = p[:, None, :] - proj
        d2 = np.einsum("csj,csj->cs", diff, diff)
        out[i:i + chunk] = np.sqrt(np.min(d2, axis=1))
    return out


def _point_in_polys(points, seg_a, seg_b):
    """Vectorized even-odd point-in-polygon test for (M, 2) points against segment loops."""
    if not len(points) or not len(seg_a):
        return np.zeros(len(points), dtype=bool)
    px = points[:, 0:1]
    py = points[:, 1:2]
    y0 = seg_a[None, :, 1]
    y1 = seg_b[None, :, 1]
    x0 = seg_a[None, :, 0]
    x1 = seg_b[None, :, 0]
    cond = (y0 > py) != (y1 > py)
    x_int = x0 + (py - y0) * (x1 - x0) / np.where(cond, (y1 - y0), 1.0)
    crosses = cond & (px < x_int)
    return (np.sum(crosses, axis=1) % 2) == 1


def _distance_outside_below(points, below_a, below_b):
    """Distance from each point to S_below (0.0 if inside S_below, inf if S_below is empty)."""
    if not len(points):
        return np.zeros(0, dtype=float)
    if not len(below_a):
        return np.full(len(points), np.inf)
    inside = _point_in_polys(points, below_a, below_b)
    dists = _point_to_segments_min_dist(points, below_a, below_b)
    return np.where(inside, 0.0, dists)


def _max_projection_depth_mm(comp_polys, comp_bounds, below_a, below_b):
    """Maximum sampled distance from a boundary or interior point of `comp` to `S_below`.

    This estimates the unsupported projection of a ledge rather than its
    length along the wall. Sampling can miss peaks between points.
    """
    if not len(below_a):
        return float("inf")
    comp_a, comp_b = _poly_edges(comp_polys)
    if not len(comp_a):
        return 0.0

    # Sample boundary segments (up to 64 subdivisions) and an interior grid.
    samples = []
    for loop in comp_polys:
        pts = np.asarray(loop, dtype=float)
        n = len(pts)
        if n < 3:
            continue
        samples.append(pts)
        for i in range(n):
            p0 = pts[i]
            p1 = pts[(i + 1) % n]
            seg_len = float(np.hypot(p1[0] - p0[0], p1[1] - p0[1]))
            if seg_len > 1.5:
                k = min(64, int(math.ceil(seg_len / 1.0)))
                ts = (np.arange(1, k)) / k
                samples.append(p0[None, :] + ts[:, None] * (p1 - p0)[None, :])

    x0, y0, x1, y1 = [float(v) for v in comp_bounds]
    w, h = x1 - x0, y1 - y0
    if w > 0.2 and h > 0.2:
        nx = min(32, max(3, int(math.ceil(w / max(0.75, w / 32.0)))))
        ny = min(32, max(3, int(math.ceil(h / max(0.75, h / 32.0)))))
        xs = np.linspace(x0 + w / (2 * nx), x1 - w / (2 * nx), nx)
        ys = np.linspace(y0 + h / (2 * ny), y1 - h / (2 * ny), ny)
        gx, gy = np.meshgrid(xs, ys)
        grid_pts = np.column_stack([gx.ravel(), gy.ravel()])
        inside_comp = _point_in_polys(grid_pts, comp_a, comp_b)
        if np.any(inside_comp):
            samples.append(grid_pts[inside_comp])

    if not samples:
        return 0.0
    all_pts = np.vstack(samples)
    dists = _distance_outside_below(all_pts, below_a, below_b)
    return float(np.max(dists)) if len(dists) else 0.0


def _boundary_support_stats(comp_polys, below_a, below_b, touch_tol=0.55):
    """Sample the unsupported component's boundary to compute supported fraction and longest free edge."""
    total_len = 0.0
    supported_len = 0.0
    max_free_edge = 0.0
    sample_step = 0.6

    for loop in comp_polys:
        pts = np.asarray(loop, dtype=float)
        n = len(pts)
        if n < 3:
            continue
        samples = []
        weights = []
        for i in range(n):
            p0 = pts[i]
            p1 = pts[(i + 1) % n]
            seg_len = float(np.hypot(p1[0] - p0[0], p1[1] - p0[1]))
            if seg_len < 1e-6:
                continue
            k = max(1, int(math.ceil(seg_len / sample_step)))
            ds = seg_len / k
            ts = (np.arange(k) + 0.5) / k
            pts_k = p0[None, :] + ts[:, None] * (p1 - p0)[None, :]
            samples.append(pts_k)
            weights.append(np.full(k, ds))
        if not samples:
            continue
        all_pts = np.vstack(samples)
        all_w = np.concatenate(weights)
        dists = _distance_outside_below(all_pts, below_a, below_b)
        is_sup = dists <= touch_tol

        total_len += float(np.sum(all_w))
        supported_len += float(np.sum(all_w[is_sup]))

        if not np.any(is_sup):
            max_free_edge = max(max_free_edge, float(np.sum(all_w)))
        else:
            first_sup = int(np.argmax(is_sup))
            sup_rot = np.roll(is_sup, -first_sup)
            w_rot = np.roll(all_w, -first_sup)
            cur = 0.0
            for flag, w in zip(sup_rot, w_rot):
                if not flag:
                    cur += float(w)
                    if cur > max_free_edge:
                        max_free_edge = cur
                else:
                    cur = 0.0

    frac = (supported_len / total_len) if total_len > 1e-6 else 0.0
    return frac, max_free_edge


def _best_bridge_scanlines(comp_polys, below_a, below_b, touch_tol=0.60):
    """Evaluate 12 straight extrusion angles and score genuinely opposed two-ended bridge spans.

    A chord only counts as a two-ended bridge when BOTH endpoints touch S_below AND its midpoint
    sits genuinely out over the void (`mid_dist >= max(1.5, 0.20 * span)`). This prevents chords
    running longitudinally alongside a single bearing wall (slopes or narrow ledges) from
    masquerading as huge bridges.
    """
    comp_a, comp_b = _poly_edges(comp_polys)
    if not len(comp_a):
        return {"angle_deg": 0.0, "anchored_fraction": 0.0, "max_span_mm": 0.0, "p90_span_mm": 0.0}

    found = []
    for deg in range(0, 180, 15):
        rad = math.radians(deg)
        c, s = math.cos(rad), math.sin(rad)
        a_u = comp_a[:, 0] * c + comp_a[:, 1] * s
        a_v = -comp_a[:, 0] * s + comp_a[:, 1] * c
        b_u = comp_b[:, 0] * c + comp_b[:, 1] * s
        b_v = -comp_b[:, 0] * s + comp_b[:, 1] * c

        v_min, v_max = float(min(a_v.min(), b_v.min())), float(max(a_v.max(), b_v.max()))
        if v_max - v_min < 0.2:
            continue
        step = max(0.8, (v_max - v_min) / 64.0)
        vs = np.arange(v_min + step * 0.5, v_max, step)

        chords = []  # (span_len, x0, y0, x1, y1)
        for v in vs:
            crosses = ((a_v <= v) & (b_v > v)) | ((b_v <= v) & (a_v > v))
            if not np.any(crosses):
                continue
            dv = b_v[crosses] - a_v[crosses]
            us = np.sort(a_u[crosses] + (v - a_v[crosses]) * (b_u[crosses] - a_u[crosses]) / dv)
            for k in range(0, len(us) - 1, 2):
                u0, u1 = float(us[k]), float(us[k + 1])
                span = u1 - u0
                if span < 0.5:
                    continue
                x0, y0 = u0 * c - v * s, u0 * s + v * c
                x1, y1 = u1 * c - v * s, u1 * s + v * c
                chords.append((span, x0, y0, x1, y1))

        if not chords:
            continue
        n_c = len(chords)
        p0s = np.array([[p[1], p[2]] for p in chords], dtype=float)
        p1s = np.array([[p[3], p[4]] for p in chords], dtype=float)
        mids = 0.5 * (p0s + p1s)
        spans = np.array([p[0] for p in chords], dtype=float)

        d0 = _distance_outside_below(p0s, below_a, below_b)
        d1 = _distance_outside_below(p1s, below_a, below_b)
        dm = _distance_outside_below(mids, below_a, below_b)

        # Require both endpoints anchored AND midpoint genuinely unsupported across the gap.
        opposed_bridge = (d0 <= touch_tol) & (d1 <= touch_tol) & (dm >= np.maximum(1.5, 0.20 * spans))
        total_len = float(np.sum(spans))
        anchored_len = float(np.sum(spans[opposed_bridge]))
        anchored_frac = anchored_len / total_len if total_len > 1e-6 else 0.0
        bridge_spans = spans[opposed_bridge]
        max_span = float(np.max(bridge_spans)) if len(bridge_spans) else float(np.max(spans))
        p90_span = float(np.percentile(bridge_spans, 90)) if len(bridge_spans) else float(np.percentile(spans, 90))

        found.append({"angle_deg": float(deg), "anchored_fraction": anchored_frac, "max_span_mm": max_span, "p90_span_mm": p90_span})

    if found:
        # A slicer lays bridges the short way across. The midpoint test drops chords beside a side wall, so a square
        # room scores best on its diagonal. Among directions that do bridge it, take the shortest span.
        most = max(row["anchored_fraction"] for row in found)
        across = [row for row in found if row["anchored_fraction"] >= max(0.35, 0.5 * most)]
        best = min(across, key=lambda row: row["max_span_mm"]) if across else max(found, key=lambda row: (row["anchored_fraction"], -row["max_span_mm"]))
        return best
    return {"angle_deg": 0.0, "anchored_fraction": 0.0, "max_span_mm": 0.0, "p90_span_mm": 0.0}


def _elevated_start(z_c, comp_bounds, assembly):
    """Match the footprint, not a centre point somewhere in a region's bounding box.

    A part on a small post can project into unsupported space on every side.
    An unrelated floating body need not share even a single point of the roof.
    """
    above = assembly.get("above_bed") if isinstance(assembly, dict) else None
    if not isinstance(above, list):
        return None
    matches = []
    for row in above:
        if not isinstance(row, dict):
            continue
        z = row.get("starts_mm_above_bed")
        bounds = row.get("bounds_xy_mm")
        if z is None or abs(z_c - z) > 0.025 or not isinstance(bounds, (tuple, list)) or len(bounds) != 4:
            continue
        if max(abs(x-y) for x, y in zip(comp_bounds, bounds)) <= 0.05:
            matches.append(row)
    return matches[0] if len(matches) == 1 else None


def _shallow_slopes(m, chosen):
    """The chosen faces in groups that share an edge."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    faces = np.flatnonzero(chosen)
    if not len(faces):
        return []
    edges = np.sort(np.asarray(m.faces)[faces][:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
    _, edge = np.unique(edges, axis=0, return_inverse=True)
    of = np.repeat(np.arange(len(faces)), 3)
    joined = coo_matrix((np.ones(len(of)), (of, edge.ravel()))).tocsr()
    count, group = connected_components(joined @ joined.T, directed=False)
    order = np.argsort(group, kind="stable")
    return np.split(faces[order], np.flatnonzero(np.diff(group[order])) + 1) if count else []


def _shadow(triangles):
    """What downward faces cover of the plate, seen from below."""
    return mf.CrossSection([t for t in triangles[:, ::-1, :2]], mf.FillRule.NonZero)


MIN_AREA_MM2 = 25.0
SLOPE_NZ = -0.96   # within about 16 degrees of flat, where a 0.2 mm layer steps out 0.7 mm and its outer bead lies on air
MIN_PROJECTION_MM = 2.5


def check_manufacturability(mm, m, material=None, allowable_step_mm=0.35, assembly=None):
    """Screen a manifold mesh for large unsupported horizontal roofs, cantilevers, and open-mouth bridges."""
    started = time.monotonic()
    if mm is None or mm.status() != mf.Error.NoError or not len(m.faces):
        return {
            "checked": False,
            "complete": False,
            "reason": "mesh is not a valid closed manifold",
            "regions": [],
            "issues": [],
            "seconds": 0.0,
        }

    thresh = _material_thresholds(material)
    scope = {"basis": "Geometric heuristic for broad, near-horizontal undersides. Check real paths, cooling and supports in the slice.",
             "min_area_mm2": MIN_AREA_MM2, "min_projection_mm": MIN_PROJECTION_MM,
             "allowable_step_mm": allowable_step_mm, "alert_thresholds_mm": thresh}
    z_min_model = float(m.bounds[0][2])
    normals = np.asarray(m.face_normals, dtype=float)
    areas = np.asarray(m.area_faces, dtype=float)
    tris = np.asarray(m.vertices, dtype=float)[m.faces]
    tri_z_mean = tris[:, :, 2].mean(axis=1)

    # Candidate horizontal/near-horizontal downward faces above the build plate (Z > z_min + 0.15 mm).
    down = (normals[:, 2] <= -0.85) & (tri_z_mean > z_min_model + 0.15) & (areas > 1e-4)
    if not np.any(down):
        return {
            "checked": True,
            "complete": True,
            "scope": scope,
            "material": material,
            "regions": [],
            "issues": [],
            "seconds": round(time.monotonic() - started, 3),
        }

    down_z = tri_z_mean[down]
    down_a = areas[down]
    order = np.argsort(down_z)
    down_z, down_a = down_z[order], down_a[order]

    # Cluster truly coplanar mesh faces (within 0.02 mm) for sharp ceilings.
    candidate_clusters = []  # (total_area, z_below, z_above, z_rep)
    cur_z_sum, cur_a_sum, cur_z_ref = 0.0, 0.0, float(down_z[0])
    for z_val, a_val in zip(down_z, down_a):
        if z_val - cur_z_ref <= 0.02:
            cur_z_sum += float(z_val) * float(a_val)
            cur_a_sum += float(a_val)
        else:
            if cur_a_sum >= MIN_AREA_MM2:
                zc = cur_z_sum / cur_a_sum
                candidate_clusters.append((cur_a_sum, zc - 0.04, zc + 0.04, zc))
            cur_z_ref = float(z_val)
            cur_z_sum = float(z_val) * float(a_val)
            cur_a_sum = float(a_val)
    if cur_a_sum >= MIN_AREA_MM2:
        zc = cur_z_sum / cur_a_sum
        candidate_clusters.append((cur_a_sum, zc - 0.04, zc + 0.04, zc))

    # A slope this shallow steps out by more than two beads on every layer, so the whole slope hangs from where it starts.
    # Thin bands of it each look narrow. Measure each connected slope from the section just below its lowest point.
    # The flat crown of an arch belongs to the slopes on both sides of it.
    for faces in _shallow_slopes(m, down & (normals[:, 2] <= SLOPE_NZ)):
        sloped = faces[normals[faces, 2] > -0.9999]
        if float((areas[sloped] * -normals[sloped, 2]).sum()) >= MIN_AREA_MM2:
            low = float(tris[faces][:, :, 2].min())
            # A ball or a bowl starts from its first layer, not from a point.
            candidate_clusters.append((float((areas[faces] * -normals[faces, 2]).sum()), max(z_min_model + 0.2, low - 0.04), faces, low))

    # Prioritize candidate elevations by DESCENDING downward area so large unsupported roofs
    # are never evicted by many small lower stepped features.
    candidate_clusters.sort(key=lambda item: -item[0])

    incomplete_reasons = []
    if len(candidate_clusters) > 24:
        incomplete_reasons.append(f"screened largest 24 of {len(candidate_clusters)} candidate ceiling elevations")
    candidate_slices = [(z_lo, z_hi, z_rep) for _, z_lo, z_hi, z_rep in candidate_clusters[:24]]

    regions = []
    issues = []
    slopes_seen = []
    touch_tol_bound = max(0.55, allowable_step_mm + 0.25)
    touch_tol_scan = max(0.60, allowable_step_mm + 0.25)

    for z_lo, z_hi, z_c in candidate_slices:
        if time.monotonic() - started > 4.0:
            incomplete_reasons.append("hit 4.0 s manufacturability screening budget")
            break
        slope = isinstance(z_hi, np.ndarray)
        s_above = _shadow(tris[z_hi]) if slope else _safe_slice_intersect(mm, z_hi, eps=1e-4)
        if s_above.is_empty():
            continue
        s_below = _safe_slice_union(mm, z_lo, eps=1e-4)
        s_below_dilated = s_below.offset(allowable_step_mm, mf.JoinType.Round) if not s_below.is_empty() else mf.CrossSection()
        unsupported = s_above - s_below_dilated
        if unsupported.is_empty() or unsupported.area() < MIN_AREA_MM2:
            continue

        # Recover un-eroded spans against s_below so bridge lengths are not shrunk by 2 * allowable_step_mm
        # and wider nozzle allowances never misclassify anchored bridges as floating islands.
        raw_unsupported = s_above - s_below if not s_below.is_empty() else s_above
        below_polys = s_below.to_polygons() if not s_below.is_empty() else []
        below_a, below_b = _poly_edges(below_polys)

        # Only the faces of an already measured, edge-connected slope at this
        # slice can account for a flat crown. Its full XY shadow can reach an
        # unrelated ledge on the same part, even many layers above it.
        crowns = []
        if not slope:
            for low, high, faces, seen in slopes_seen:
                if low - 0.02 <= z_c <= high + 0.02:
                    z = tris[faces, :, 2]
                    here = faces[(z.min(axis=1) <= z_hi) & (z.max(axis=1) >= z_lo)]
                    if len(here):
                        crowns.append(seen ^ _shadow(tris[here]).offset(0.1, mf.JoinType.Round))
        for comp in unsupported.decompose():
            if float(comp.area()) < MIN_AREA_MM2:
                continue
            raw_comp = raw_unsupported ^ comp.offset(allowable_step_mm + 0.05, mf.JoinType.Round)
            meas_comp = raw_comp if (not raw_comp.is_empty() and float(raw_comp.area()) >= float(comp.area()) * 0.9) else comp
            area = float(meas_comp.area())
            if area < MIN_AREA_MM2:
                continue
            comp_polys = meas_comp.to_polygons()
            if not comp_polys:
                continue
            if any(float((meas_comp - crown).area()) <= 0.05 * area for crown in crowns):
                continue  # the flat part of a slope already measured from where the slope starts
            b = meas_comp.bounds()
            max_depth = _max_projection_depth_mm(comp_polys, b, below_a, below_b)

            # A narrow progressive-overhang ribbon (< 2.5 mm away from S_below everywhere)
            # is not a discrete horizontal ceiling, bridge, or cantilever.
            if math.isfinite(max_depth) and max_depth < MIN_PROJECTION_MM:
                continue

            sup_frac, max_free_edge = _boundary_support_stats(comp_polys, below_a, below_b, touch_tol=touch_tol_bound)
            scan = _best_bridge_scanlines(comp_polys, below_a, below_b, touch_tol=touch_tol_scan)

            if sup_frac < 0.05:
                start = _elevated_start(z_c, b, assembly)
                if start and "rests_on" in start:
                    # The gap to a lower body may exceed the slice offset.
                    # Only a complete projection covers the whole starting layer.
                    if start.get("projection_fraction", 0.) >= 1. - 1e-6:
                        continue
                    kind = "partial_support"
                elif start and not start.get("support_not_measured"):
                    continue  # already reported as floating by the solid check
                else:
                    kind = "floating_island"
            elif scan["anchored_fraction"] < 0.35:
                kind = "cantilever"
            elif max_free_edge >= 10.0:
                kind = "open_mouth_roof"
            else:
                kind = "bridge"

            z_rel = round(z_c - z_min_model, 2)
            # Compare unrounded spans with thresholds. Round only for display.
            effective_span = max_depth if (kind == "cantilever" and math.isfinite(max_depth)) else scan["max_span_mm"]
            row = {
                "kind": kind,
                "z_mm": z_rel,
                "area_mm2": round(area, 1),
                "max_span_mm": round(effective_span, 4),
                "p90_span_mm": round(effective_span if kind == "cantilever" else scan["p90_span_mm"], 4),
                "max_projection_depth_mm": round(max_depth, 2) if math.isfinite(max_depth) else None,
                "best_bridge_angle_deg": scan["angle_deg"],
                "anchored_fraction": round(scan["anchored_fraction"], 6),
                "supported_boundary_fraction": round(sup_frac, 3),
                "max_free_edge_mm": round(max_free_edge, 2),
                "bounds_xy_mm": [[round(float(b[0]), 2), round(float(b[1]), 2)], [round(float(b[2]), 2), round(float(b[3]), 2)]],
            }
            regions.append(row)
            if slope:
                slopes_seen.append((z_c, float(tris[z_hi, :, 2].max()), z_hi, meas_comp.offset(0.1, mf.JoinType.Round)))

            mat_label = (material or "this material")
            if kind == "partial_support":
                row["projection_fraction"] = start.get("projection_fraction")
                issues.append(f"Partial projected support under the first layer at Z={z_rel} mm ({row['area_mm2']} mm²). Check the entire span and actual support paths.")
            elif kind == "floating_island":
                issues.append(
                    f"Potentially unsupported underside at Z={z_rel} mm ({row['area_mm2']} mm²). Little or no anchorage was found in the section immediately below it."
                )
            elif kind == "cantilever" and effective_span >= thresh["cantilever_mm"]:
                issues.append(
                    f"Unsupported cantilever at Z={z_rel} mm ({row['area_mm2']} mm², projection {effective_span:.4g} mm): one-sided overhang exceeds the geometric screen. Check supports and toolpaths."
                )
            elif kind == "open_mouth_roof" and (effective_span >= thresh["bridge_mm"] or max_free_edge >= thresh["mouth_mm"]):
                issues.append(
                    f"Broad open-mouth unsupported roof at Z={z_rel} mm ({row['area_mm2']} mm², span {effective_span:.4g} mm, {row['max_free_edge_mm']} mm open edge) in {mat_label}: likely to sag or fail without supports (and unsuitable for a tight mating surface). Redesign the underside, reorient, or enable supports and verify with slice_stl."
                )
            elif kind == "bridge" and effective_span >= thresh["bridge_mm"]:
                issues.append(
                    f"Broad unsupported horizontal ceiling at Z={z_rel} mm ({row['area_mm2']} mm², best bridge span {effective_span:.4g} mm) in {mat_label}: likely to sag without supports; redesign, reorient, or enable supports and verify with slice_stl."
                )

    if len(regions) > 16:
        incomplete_reasons.append(f"truncated reported regions to 16 of {len(regions)}")
    if len(issues) > 8:
        incomplete_reasons.append(f"truncated reported issues to 8 of {len(issues)}")
    complete = len(incomplete_reasons) == 0

    result = {
        "checked": True,
        "complete": complete,
        "scope": scope,
        "material": material,
        "regions": regions[:16],
        "issues": issues[:8],
        "seconds": round(time.monotonic() - started, 3),
    }
    if not complete:
        result["incomplete_reason"] = "; ".join(incomplete_reasons)
    return result
