"""Studio product photography, exploded 'Inside' breakdowns, and structured assembly showcase metadata.

Pure NumPy + trimesh + Pillow software rendering — zero GPU, zero windowing, zero external design apps.
Keeps the technical CAD renders in geometry.py untouched while providing high-craft multi-color hero renders,
exploded part diagrams with leader callouts, and structured assembly/BOM metadata for Counterpart and agents.
"""
import ast
import json
import math
import zipfile
from pathlib import Path

import numpy as np
import trimesh
from PIL import Image, ImageDraw, ImageFilter, ImageFont

# Curated tactile matte-filament studio palette for multi-part assemblies without explicit 3MF colors.
STUDIO_PALETTE = [
    (44, 73, 117),   # deep slate navy
    (224, 101, 59),  # warm terracotta orange
    (216, 156, 58),  # anodized ochre gold
    (220, 214, 200), # warm studio bone
    (61, 122, 128),  # satin petrol teal
    (186, 62, 62),   # brick crimson
    (62, 112, 82),   # forest sage
    (74, 82, 96),    # graphite charcoal
]

DEFAULT_SINGLE_COLOR = (224, 108, 66)  # warm Counterpart filament accent for single-part studio renders

DENSITY_G_PER_CM3 = {
    'pla': 1.24,
    'petg': 1.27,
    'abs': 1.04,
    'asa': 1.07,
    'tpu': 1.21,
    'pc': 1.20,
    'pa': 1.14,
    'nylon': 1.14,
    'pp': 0.90,
}

BACKDROPS = {
    'dark': {'center': np.array([34.0, 39.0, 47.0]), 'edge': np.array([15.0, 18.0, 23.0]), 'floor': np.array([25.0, 29.0, 36.0]), 'shadow_strength': 0.62},
    'light': {'center': np.array([251.0, 250.0, 246.0]), 'edge': np.array([236.0, 234.0, 226.0]), 'floor': np.array([242.0, 240.0, 233.0]), 'shadow_strength': 0.24},
    'warm': {'center': np.array([248.0, 241.0, 230.0]), 'edge': np.array([224.0, 212.0, 196.0]), 'floor': np.array([234.0, 224.0, 210.0]), 'shadow_strength': 0.28},
}


def _hex_to_rgb(text, fallback=DEFAULT_SINGLE_COLOR):
    if not isinstance(text, str):
        return fallback
    cleaned = text.strip().lstrip('#')
    if len(cleaned) >= 6:
        try:
            return tuple(int(cleaned[i:i + 2], 16) for i in (0, 2, 4))
        except ValueError:
            pass
    return fallback


def _rgb_to_hex(rgb):
    r, g, b = (max(0, min(255, int(round(v)))) for v in rgb)
    return f'#{r:02X}{g:02X}{b:02X}'


def _font(size, bold=False):
    candidates = (
        ['/System/Library/Fonts/SFNS.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
         '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf']
        if bold else
        ['/System/Library/Fonts/SFNS.ttf', '/System/Library/Fonts/Supplemental/Arial.ttf',
         '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf']
    )
    for path in candidates:
        if Path(path).is_file():
            try:
                return ImageFont.truetype(path, size=size)
            except OSError:
                continue
    return ImageFont.load_default(size=size)


def _studio_backdrop(width, height, style='dark'):
    spec = BACKDROPS.get(style, BACKDROPS['dark'])
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    nx = (xx / max(width - 1, 1) - 0.5) * 2.0
    ny = (yy / max(height - 1, 1) - 0.44) * 2.0
    radial = np.clip(np.hypot(nx * 0.85, ny * 0.95), 0.0, 1.35) / 1.35
    radial = radial ** 1.35
    bg = spec['center'][None, None, :] * (1.0 - radial[:, :, None]) + spec['edge'][None, None, :] * radial[:, :, None]
    # Subtle studio sweep floor lift near lower third
    floor_band = np.clip((yy / max(height - 1, 1) - 0.62) / 0.38, 0.0, 1.0) ** 1.4
    bg = bg * (1.0 - 0.16 * floor_band[:, :, None]) + spec['floor'][None, None, :] * (0.16 * floor_band[:, :, None])
    return bg


def _clip_near_studio(corners, near):
    """Clip triangles crossing z == near. `corners` is (K, 3, 6): (xr, xu, zc, nx, ny, nz)."""
    beyond = corners[:, :, 2] > near
    pieces, sources = [], []
    for ahead in (1, 2):
        ids = np.flatnonzero(beyond.sum(axis=1) == ahead)
        if not len(ids):
            continue
        first = (beyond[ids] == (ahead == 1)).argmax(axis=1)
        a, b, c = (corners[ids, (first + i) % 3] for i in range(3))
        ab, ac = (a + ((near - a[:, 2]) / (o[:, 2] - a[:, 2]))[:, None] * (o - a) for o in (b, c))
        ab[:, 2] = ac[:, 2] = near
        for piece in ([(a, ab, ac)] if ahead == 1 else [(ab, b, c), (ab, c, ac)]):
            pieces.append(np.stack(piece, axis=1))
            sources.append(ids)
    if not pieces:
        return corners[:0], np.empty(0, dtype=np.int64)
    return np.concatenate(pieces), np.concatenate(sources)


def _rasterize_studio(V, F, N, vn, face_rgb, size, azimuth, elevation, focus=None, backdrop='dark',
                      ground_shadow=True, width=None, height=None, frame_fill=0.80, x_shift=0.0, y_shift=0.0):
    """Depth-buffered studio renderer with 3-point lighting, satin specular, Fresnel rim, SSAO, and soft ground shadow."""
    W_px = int(width or size)
    H_px = int(height or size)
    if not len(F) or not len(V):
        return Image.fromarray(_studio_backdrop(W_px, H_px, backdrop).clip(0, 255).astype(np.uint8), 'RGB'), None

    lo_b, hi_b = V.min(axis=0), V.max(axis=0)
    extents = np.maximum(hi_b - lo_b, 1e-6)
    centre, radius = focus or ((lo_b + hi_b) / 2.0, max(float(np.linalg.norm(extents)) / 2.0, 1e-6))

    az, el = math.radians(azimuth), math.radians(elevation)
    to_eye = np.array([math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)], dtype=float)
    d = -to_eye
    r = np.cross(d, [0.0, 0.0, 1.0])
    r = r / np.linalg.norm(r) if np.linalg.norm(r) > 1e-6 else np.array([math.cos(az), math.sin(az), 0.0])
    u = np.cross(r, d)
    eye = centre + to_eye * (radius / math.sin(math.radians(14.5)) * 1.12)

    q = V - eye
    xr = q @ r
    xu = q @ u
    zc = q @ d

    # 3-point studio lighting vectors
    key = -0.58 * r + 0.72 * u - 0.38 * d
    key /= np.linalg.norm(key)
    fill = 0.78 * r + 0.22 * u - 0.58 * d
    fill /= np.linalg.norm(fill)
    rim = 0.48 * r + 0.68 * u + 0.55 * d
    rim /= np.linalg.norm(rim)

    avail_w = W_px * (1.0 - abs(x_shift) * 1.45)
    cx = W_px * (0.5 + x_shift)
    cy = H_px * (0.5 + y_shift)

    if focus is None:
        near = max(1e-4, 0.02 * radius)
        zc_safe = np.maximum(zc, near)
        tx, ty = xr / zc_safe, xu / zc_safe
        span_x = max(float(np.ptp(tx)), 1e-12)
        span_y = max(float(np.ptp(ty)), 1e-12)
        zoom = frame_fill * min(avail_w / span_x, H_px / span_y)
        mid_x = (tx.min() + tx.max()) / 2.0
        mid_y = (ty.min() + ty.max()) / 2.0
    else:
        near = max(1e-4, 0.05 * radius)
        zc_safe = np.maximum(zc, near)
        dist = max(float(np.linalg.norm(eye - centre)), radius + 1e-9)
        half_fov = math.asin(min(0.999999, radius / dist))
        zoom = (frame_fill * 0.5) * min(avail_w, H_px) / max(math.tan(half_fov), 1e-9)
        mid_x = 0.0
        mid_y = 0.0
        ground_shadow = False

    X = cx + zoom * (xr / zc_safe - mid_x)
    Y = cy - zoom * (xu / zc_safe - mid_y)
    W_inv = 1.0 / zc_safe

    def project_point(pt):
        qp = np.asarray(pt, dtype=float) - eye
        zp = max(float(qp @ d), near)
        return (cx + zoom * (float(qp @ r) / zp - mid_x), cy - zoom * (float(qp @ u) / zp - mid_y))

    # Build smooth per-corner normals (crease split at 38 deg)
    corner_n = vn[F]
    smooth = np.einsum('tkj,tj->tk', corner_n, N) > math.cos(math.radians(38))
    cn = np.where(smooth[:, :, None], corner_n, N[:, None, :])
    cn_len = np.linalg.norm(cn, axis=2, keepdims=True)
    cn = cn / np.maximum(cn_len, 1e-9)

    beyond = zc[F] > near
    ahead = beyond.all(axis=1)
    crosses = (beyond.any(axis=1) & ~ahead) if focus is not None else np.zeros(len(F), dtype=bool)
    facing = np.einsum('ij,ij->i', N, V[F].mean(axis=1) - eye) < 0
    drawn_ahead = np.flatnonzero(facing & ahead)
    drawn_cross = np.flatnonzero(facing & crosses)
    if not len(drawn_ahead) and not len(drawn_cross):
        # Open or double-sided fallback
        cn = np.where(facing[:, None, None], cn, -cn)
        drawn_ahead = np.flatnonzero(ahead)
        drawn_cross = np.flatnonzero(crosses)

    x_parts, y_parts, w_parts, cn_parts, rgb_parts = [], [], [], [], []
    face_rgb_f = np.asarray(face_rgb, dtype=np.float32)
    if len(drawn_ahead):
        fa = F[drawn_ahead]
        x_parts.append(X[fa])
        y_parts.append(Y[fa])
        w_parts.append(W_inv[fa])
        cn_parts.append(cn[drawn_ahead])
        rgb_parts.append(face_rgb_f[drawn_ahead])
    if len(drawn_cross):
        fc = F[drawn_cross]
        corners = np.concatenate(
            [np.stack([xr[fc], xu[fc], zc[fc]], axis=2), cn[drawn_cross]],
            axis=2,
        )
        clipped, src = _clip_near_studio(corners, near)
        if len(clipped):
            cz = clipped[:, :, 2]
            x_parts.append(cx + zoom * (clipped[:, :, 0] / cz - mid_x))
            y_parts.append(cy - zoom * (clipped[:, :, 1] / cz - mid_y))
            w_parts.append(1.0 / cz)
            cn_c = clipped[:, :, 3:6]
            cn_c = cn_c / np.maximum(np.linalg.norm(cn_c, axis=2, keepdims=True), 1e-9)
            cn_parts.append(cn_c)
            rgb_parts.append(face_rgb_f[drawn_cross[src]])

    if not x_parts:
        return Image.fromarray(_studio_backdrop(W_px, H_px, backdrop).clip(0, 255).astype(np.uint8), 'RGB'), project_point

    x = np.concatenate(x_parts, axis=0)
    y = np.concatenate(y_parts, axis=0)
    w = np.concatenate(w_parts, axis=0)
    cn_d = np.concatenate(cn_parts, axis=0)
    rgb_d = np.concatenate(rgb_parts, axis=0)

    det = (x[:, 1] - x[:, 0]) * (y[:, 2] - y[:, 0]) - (x[:, 2] - x[:, 0]) * (y[:, 1] - y[:, 0])
    ok = np.abs(det) > 1e-10
    x, y, w, cn_d, rgb_d, det = x[ok], y[ok], w[ok], cn_d[ok], rgb_d[ok], det[ok]
    if not len(x):
        return Image.fromarray(_studio_backdrop(W_px, H_px, backdrop).clip(0, 255).astype(np.uint8), 'RGB'), project_point

    # Rasterize triangles to zbuf + barycentric coordinates for smooth normal interpolation
    x0, y0 = x[:, 0], y[:, 0]

    def plane(a):
        gx = ((a[:, 1] - a[:, 0]) * (y[:, 2] - y[:, 0]) - (a[:, 2] - a[:, 0]) * (y[:, 1] - y[:, 0])) / det
        gy = ((a[:, 2] - a[:, 0]) * (x[:, 1] - x[:, 0]) - (a[:, 1] - a[:, 0]) * (x[:, 2] - x[:, 0])) / det
        return a[:, 0], gx, gy

    w0, wx, wy = plane(w)
    # Barycentric weights b1 (for v1) and b2 (for v2), b0 = 1 - b1 - b2
    b1x = (y[:, 2] - y[:, 0]) / det
    b1y = -(x[:, 2] - x[:, 0]) / det
    b2x = -(y[:, 1] - y[:, 0]) / det
    b2y = (x[:, 1] - x[:, 0]) / det

    r0 = np.clip(np.ceil(y.min(axis=1) - 0.5), 0, H_px - 1).astype(np.int64)
    r1 = np.clip(np.floor(y.max(axis=1) - 0.5), 0, H_px - 1).astype(np.int64)
    rows = np.maximum(r1 - r0 + 1, 0)
    t = np.repeat(np.arange(len(x)), rows)
    row = r0[t] + (np.arange(len(t)) - np.repeat(np.cumsum(rows) - rows, rows))
    yc = row + 0.5
    lo, hi = np.full(len(t), np.inf), np.full(len(t), -np.inf)
    for a_i, b_i in ((0, 1), (1, 2), (2, 0)):
        ya, yb, xa, xb = y[t, a_i], y[t, b_i], x[t, a_i], x[t, b_i]
        crosses = ((ya <= yc) & (yc < yb)) | ((yb <= yc) & (yc < ya))
        xi = xa + (yc - ya) * (xb - xa) / np.where(crosses, yb - ya, 1.0)
        lo = np.where(crosses, np.minimum(lo, xi), lo)
        hi = np.where(crosses, np.maximum(hi, xi), hi)
    c0 = np.clip(np.ceil(np.where(np.isfinite(lo), lo, 0) - 0.5), 0, W_px - 1).astype(np.int64)
    c1 = np.clip(np.floor(np.where(np.isfinite(hi), hi, -1) - 0.5), -1, W_px - 1).astype(np.int64)
    cols = np.maximum(c1 - c0 + 1, 0)
    cols[~np.isfinite(lo) | (lo > W_px)] = 0

    k = np.repeat(np.arange(len(t), dtype=np.int32), cols)
    px = (c0[k] + (np.arange(len(k)) - np.repeat(np.cumsum(cols) - cols, cols))).astype(np.int32)
    tri, py = t[k].astype(np.int32), row[k].astype(np.int32)
    del k

    dx = (px + 0.5 - x0[tri]).astype(np.float64)
    dy = (py + 0.5 - y0[tri]).astype(np.float64)
    wv = w0[tri] + wx[tri] * dx + wy[tri] * dy
    pix = py.astype(np.int64) * W_px + px
    del px, py

    zbuf = np.zeros(H_px * W_px, dtype=np.float64)
    np.maximum.at(zbuf, pix, wv)
    win = wv >= zbuf[pix]
    wpix = pix[win]
    wtri = tri[win]
    wdx, wdy = dx[win].astype(np.float32), dy[win].astype(np.float32)
    del tri, dx, dy, wv, pix, win

    tid = np.full(H_px * W_px, -1, dtype=np.int32)
    tid[wpix] = wtri

    # Interpolate smooth normals on winning pixels only
    wb1 = np.clip(b1x[wtri] * wdx + b1y[wtri] * wdy, 0.0, 1.0)
    wb2 = np.clip(b2x[wtri] * wdx + b2y[wtri] * wdy, 0.0, 1.0)
    wb0 = np.clip(1.0 - wb1 - wb2, 0.0, 1.0)
    wn = (
        wb0[:, None] * cn_d[wtri, 0]
        + wb1[:, None] * cn_d[wtri, 1]
        + wb2[:, None] * cn_d[wtri, 2]
    ).astype(np.float32)
    wn /= np.maximum(np.linalg.norm(wn, axis=1, keepdims=True), 1e-6)

    # Studio 3-point + Blinn-Phong satin specular + Fresnel rim
    view_dir = to_eye.astype(np.float32)
    key_f = key.astype(np.float32)
    fill_f = fill.astype(np.float32)
    rim_f = rim.astype(np.float32)
    half_vec = key_f + view_dir
    half_vec /= np.linalg.norm(half_vec)

    ndotl_key = np.clip(wn @ key_f, 0.0, 1.0)
    ndotl_fill = np.clip(wn @ fill_f, 0.0, 1.0)
    ndotl_rim = np.clip(wn @ rim_f, 0.0, 1.0)
    ndotv = np.clip(wn @ view_dir, 0.0, 1.0)
    hemi = 0.5 + 0.5 * wn[:, 2]

    # Satin 3D-printed plastic specular + subtle Fresnel sheen
    spec = (np.clip(wn @ half_vec, 0.0, 1.0) ** 26.0) * 0.24
    fresnel = ((1.0 - ndotv) ** 2.6) * (0.14 + 0.26 * ndotl_rim)

    # Warm key, cool fill, gentle bounce ambient
    amb_r = 0.21 + 0.09 * hemi
    amb_g = 0.21 + 0.09 * hemi
    amb_b = 0.23 + 0.09 * hemi

    diff_r = amb_r + 0.68 * ndotl_key * 1.01 + 0.24 * ndotl_fill * 0.92
    diff_g = amb_g + 0.68 * ndotl_key * 0.99 + 0.24 * ndotl_fill * 0.96
    diff_b = amb_b + 0.68 * ndotl_key * 0.95 + 0.24 * ndotl_fill * 1.03

    base_col = rgb_d[wtri]
    lit = np.empty((len(wtri), 3), dtype=np.float32)
    lit[:, 0] = base_col[:, 0] * diff_r + (spec + fresnel) * 255.0 * 0.98
    lit[:, 1] = base_col[:, 1] * diff_g + (spec + fresnel) * 255.0 * 0.98
    lit[:, 2] = base_col[:, 2] * diff_b + (spec + fresnel) * 255.0 * 1.00

    # Screen-space ambient occlusion from depth buffer (pure vectorized shifts)
    zbuf_2d = zbuf.reshape(H_px, W_px)
    solid_2d = tid.reshape(H_px, W_px) >= 0
    depth_2d = np.where(solid_2d, 1.0 / np.maximum(zbuf_2d, 1e-12), 0.0)
    scale_ref = max(radius * 0.09, 1e-4)
    occ = np.zeros((H_px, W_px), dtype=np.float32)
    offsets = (
        (-3, 0), (3, 0), (0, -3), (0, 3),
        (-2, -2), (2, -2), (-2, 2), (2, 2),
        (-7, 0), (7, 0), (0, -7), (0, 7),
    )
    for dy_o, dx_o in offsets:
        y_s = slice(max(0, dy_o), H_px + min(0, dy_o))
        x_s = slice(max(0, dx_o), W_px + min(0, dx_o))
        y_d = slice(max(0, -dy_o), H_px + min(0, -dy_o))
        x_d = slice(max(0, -dx_o), W_px + min(0, -dx_o))
        nb_solid = solid_2d[y_d, x_d]
        delta = depth_2d[y_s, x_s] - depth_2d[y_d, x_d]
        # Neighbor closer to eye than current pixel (positive delta) within cavity range occludes it
        hit = nb_solid & solid_2d[y_s, x_s] & (delta > scale_ref * 0.06) & (delta < scale_ref * 2.2)
        occ[y_s, x_s] += np.where(hit, np.clip(delta / (scale_ref * 0.9), 0.0, 1.0), 0.0)
    ao = 1.0 - 0.34 * np.clip(occ / (len(offsets) * 0.45), 0.0, 1.0)

    # Composite onto studio backdrop + soft projected ground shadow
    bg = _studio_backdrop(W_px, H_px, backdrop)
    if ground_shadow and abs(key[2]) > 0.15:
        z_floor = float(lo_b[2])
        shadow_mask = Image.new('L', (W_px, H_px), 0)
        sdraw = ImageDraw.Draw(shadow_mask)
        # Soft cast shadow along key light onto Z = z_floor
        t_proj = (V[:, 2] - z_floor) / max(key[2], 0.35)
        sv = V - t_proj[:, None] * key[None, :]
        sv[:, 2] = z_floor
        sq = sv - eye
        szc = np.maximum(sq @ d, near)
        sx = cx + zoom * ((sq @ r) / szc - mid_x)
        sy = cy - zoom * ((sq @ u) / szc - mid_y)
        # Draw downsampled shadow triangles (cap to keep fast on dense scans)
        step = max(1, len(F) // 18000)
        s_tris = F[::step]
        pts = np.stack([sx[s_tris], sy[s_tris]], axis=2)
        for tri_pts in pts.reshape(-1, 6).tolist():
            sdraw.polygon(tri_pts, fill=215)
        blur_r = max(6, int(min(W_px, H_px) * 0.022))
        soft_shadow = np.asarray(shadow_mask.filter(ImageFilter.GaussianBlur(radius=blur_r)), dtype=np.float32) / 255.0

        # Tight ambient contact shadow directly under the footprint
        contact_mask = Image.new('L', (W_px, H_px), 0)
        cdraw = ImageDraw.Draw(contact_mask)
        low_v = V.copy()
        low_v[:, 2] = z_floor
        cq = low_v - eye
        czc = np.maximum(cq @ d, near)
        ccx = cx + zoom * ((cq @ r) / czc - mid_x)
        ccy = cy - zoom * ((cq @ u) / czc - mid_y)
        c_pts = np.stack([ccx[s_tris], ccy[s_tris]], axis=2)
        for tri_pts in c_pts.reshape(-1, 6).tolist():
            cdraw.polygon(tri_pts, fill=255)
        contact_blur = max(3, int(min(W_px, H_px) * 0.009))
        tight_shadow = np.asarray(contact_mask.filter(ImageFilter.GaussianBlur(radius=contact_blur)), dtype=np.float32) / 255.0

        strength = BACKDROPS.get(backdrop, BACKDROPS['dark'])['shadow_strength']
        shadow_factor = np.clip(0.55 * soft_shadow + 0.55 * tight_shadow, 0.0, 1.0) * strength
        bg = bg * (1.0 - shadow_factor[:, :, None])

    out = bg.reshape(-1, 3)
    ao_flat = ao.reshape(-1)[wpix]
    out[wpix] = lit * ao_flat[:, None]
    out_2d = out.reshape(H_px, W_px, 3)
    # Gentle filmic highlight rolloff so bright highlights stay smooth
    out_2d = np.where(out_2d > 235.0, 235.0 + (out_2d - 235.0) * 0.45, out_2d)
    return Image.fromarray(out_2d.clip(0, 255).astype(np.uint8), 'RGB'), project_point


def studio_perspective(mesh_or_parts, size=1000, azimuth=35.0, elevation=24.0, focus=None, colours=None,
                       backdrop='dark', ground_shadow=True, width=None, height=None, frame_fill=0.78, x_shift=0.0, y_shift=0.0):
    """Render a mesh or list of (mesh, rgb) parts at 2x supersampling with studio lighting, SSAO, and soft shadows."""
    if isinstance(mesh_or_parts, list):
        meshes, cols = [], []
        for idx, entry in enumerate(mesh_or_parts):
            m_part, rgb = entry
            m_copy = trimesh.Trimesh(m_part.vertices, m_part.faces, process=False)
            m_copy.merge_vertices()
            meshes.append(m_copy)
            cols.append(np.tile(np.asarray(rgb, dtype=np.float32), (len(m_copy.faces), 1)))
        whole = meshes[0] if len(meshes) == 1 else trimesh.util.concatenate(meshes)
        face_rgb = np.concatenate(cols)
    else:
        whole = mesh_or_parts
        if colours is not None:
            face_rgb = np.asarray(colours, dtype=np.float32)
        else:
            face_rgb = np.tile(np.asarray(DEFAULT_SINGLE_COLOR, dtype=np.float32), (len(whole.faces), 1))

    W_out = int(width or size)
    H_out = int(height or size)
    scale = 2 if max(W_out, H_out) <= 1200 else 1
    img, proj = _rasterize_studio(
        np.asarray(whole.vertices, dtype=float),
        np.asarray(whole.faces),
        np.asarray(whole.face_normals, dtype=float),
        np.asarray(whole.vertex_normals, dtype=float),
        face_rgb,
        size=size * scale,
        azimuth=azimuth,
        elevation=elevation,
        focus=focus,
        backdrop=backdrop,
        ground_shadow=ground_shadow,
        width=W_out * scale,
        height=H_out * scale,
        frame_fill=frame_fill,
        x_shift=x_shift,
        y_shift=y_shift,
    )
    if scale > 1:
        img = img.resize((W_out, H_out), Image.LANCZOS)
        if proj is not None:
            orig_proj = proj
            proj = lambda pt: (orig_proj(pt)[0] / scale, orig_proj(pt)[1] / scale)
    return img, proj


def load_parts_for_studio(file_path, project_manifest=None):
    """Extract named colored parts from a 3MF, STEP, or project.json manifest, falling back cleanly to split bodies."""
    p = Path(file_path)
    kind = p.suffix.lower()
    parts = []

    if project_manifest and Path(project_manifest).is_file():
        try:
            data = json.loads(Path(project_manifest).read_text())
            parts_dir = Path(project_manifest).with_name(Path(project_manifest).stem.removesuffix('.project') + '.parts')
            raw_palette = data.get('palette')
            colors_raw = []
            if isinstance(raw_palette, dict):
                comps = raw_palette.get('components')
                preview = raw_palette.get('preview')
                if isinstance(comps, list):
                    colors_raw = [c for c in comps if isinstance(c, str)]
                if isinstance(preview, str):
                    colors_raw.append(preview)
            elif isinstance(raw_palette, list):
                colors_raw = [c for c in raw_palette if isinstance(c, str)]
            elif isinstance(data.get('colors'), list):
                colors_raw = [c for c in data['colors'] if isinstance(c, str)]
            materials_raw = data.get('materials') or []
            palette = [_hex_to_rgb(c, STUDIO_PALETTE[i % len(STUDIO_PALETTE)]) for i, c in enumerate(colors_raw)]
            filament_colors = {}
            for obj in data.get('objects') or []:
                for part in obj.get('parts') or []:
                    fil_val = int(part.get('filament') or 1)
                    if isinstance(part.get('color'), str) and fil_val not in filament_colors:
                        filament_colors[fil_val] = _hex_to_rgb(part['color'])
            for obj in data.get('objects') or []:
                obj_name = obj.get('name') or ''
                offset = obj.get('inspection_offset_mm')
                for part in obj.get('parts') or []:
                    stl_idx = part.get('stl')
                    stl_path = parts_dir / f'{stl_idx}.stl'
                    if not stl_path.is_file():
                        continue
                    mesh = trimesh.load(str(stl_path), force='mesh', process=False)
                    if not isinstance(mesh, trimesh.Trimesh) or not len(mesh.faces):
                        continue
                    mesh.merge_vertices()
                    if isinstance(offset, list) and len(offset) == 3 and all(isinstance(v, (int, float)) for v in offset):
                        mesh.apply_translation(offset)
                    fil = int(part.get('filament') or 1)
                    if isinstance(part.get('color'), str):
                        rgb = _hex_to_rgb(part['color'])
                    elif 0 < fil <= len(palette):
                        rgb = palette[fil - 1]
                    elif fil in filament_colors:
                        rgb = filament_colors[fil]
                    else:
                        rgb = STUDIO_PALETTE[(len(parts)) % len(STUDIO_PALETTE)]
                    mat = materials_raw[fil - 1] if 0 < fil <= len(materials_raw) else None
                    name = (part.get('name') or obj_name or f'Part {len(parts) + 1}').strip()
                    parts.append({'name': name, 'mesh': mesh, 'rgb': rgb, 'filament': fil, 'material': mat})
            if parts:
                return parts
        except Exception:
            parts = []

    if kind == '.3mf':
        from project3mf import _read
        objects, _ = _read(str(p), sliced=True)
        try:
            with zipfile.ZipFile(str(p)) as archive:
                cfg = json.loads(archive.read('Metadata/project_settings.config'))
                named_colors = cfg.get('filament_colour') or []
                named_mats = cfg.get('filament_type') or []
        except (KeyError, ValueError, AttributeError):
            named_colors, named_mats = [], []
        palette = [_hex_to_rgb(c, STUDIO_PALETTE[i % len(STUDIO_PALETTE)]) for i, c in enumerate(named_colors)]
        for item in objects:
            for place_idx, place in enumerate(item.placements):
                for part in item.parts:
                    mesh = part.mesh.copy()
                    mesh.apply_transform(place)
                    mesh.merge_vertices()
                    fil = int(part.filament or 1)
                    rgb = palette[fil - 1] if 0 < fil <= len(palette) else STUDIO_PALETTE[(fil - 1) % len(STUDIO_PALETTE)]
                    mat = named_mats[fil - 1] if 0 < fil <= len(named_mats) else None
                    base_name = (part.name or item.name or f'Part {len(parts) + 1}').strip()
                    if len(item.placements) > 1:
                        base_name = f'{base_name} #{place_idx + 1}'
                    parts.append({'name': base_name, 'mesh': mesh, 'rgb': rgb, 'filament': fil, 'material': mat})
        return parts

    if kind in ('.step', '.stp'):
        from build123d import Compound, import_step
        shape = import_step(str(p))
        size = shape.bounding_box().size
        tol = max(1e-3, 5e-4 * math.sqrt(size.X ** 2 + size.Y ** 2 + size.Z ** 2))

        def collect(node, fallback_idx):
            children = list(node.children) if isinstance(node, Compound) and node.children else []
            if children:
                for child in children:
                    collect(child, fallback_idx)
                return
            solids = node.solids() if hasattr(node, 'solids') else [node]
            label = (getattr(node, 'label', None) or '').strip()
            role = label.partition(':')[0] if ':' in label else ''
            if role in ('world', 'held', 'hardware', 'screen'):
                return
            for s_idx, solid in enumerate(solids or [node]):
                pts, tris = solid.tessellate(tol, 0.2)
                if not tris:
                    continue
                mesh = trimesh.Trimesh([(v.X, v.Y, v.Z) for v in pts], tris, process=False)
                mesh.merge_vertices()
                idx = fallback_idx[0]
                fallback_idx[0] += 1
                name = label if label and len(solids) == 1 else (f'{label} {s_idx + 1}' if label else f'Part {idx + 1}')
                parts.append({'name': name, 'mesh': mesh, 'rgb': STUDIO_PALETTE[idx % len(STUDIO_PALETTE)], 'filament': None, 'material': None})

        collect(shape, [0])
        return parts

    # STL / OBJ / PLY fallback
    mesh = trimesh.load(str(p), force='mesh', process=False)
    if not isinstance(mesh, trimesh.Trimesh) or not len(mesh.faces):
        return []
    mesh.merge_vertices()
    bodies = mesh.split(only_watertight=False)
    if len(bodies) > 1 and len(bodies) <= 32:
        for idx, body in enumerate(bodies):
            parts.append({'name': f'Part {idx + 1}', 'mesh': body, 'rgb': STUDIO_PALETTE[idx % len(STUDIO_PALETTE)], 'filament': None, 'material': None})
    else:
        parts.append({'name': p.stem, 'mesh': mesh, 'rgb': DEFAULT_SINGLE_COLOR, 'filament': None, 'material': None})
    return parts


def _explode_parts(parts):
    """Compute clean non-overlapping vertical/stacked exploded positions for an 'Inside' assembly breakdown."""
    if len(parts) <= 1:
        return [(part, np.zeros(3)) for part in parts]

    # Sort parts bottom-to-top by Z center (tie-breaking by X then Y) so layers fan out naturally.
    items = []
    for idx, part in enumerate(parts):
        b = part['mesh'].bounds
        items.append((float(b[:, 2].mean()), float(b[:, 0].mean()), float(b[:, 1].mean()), idx, part))
    items.sort(key=lambda row: (round(row[0], 2), round(row[1], 2), round(row[2], 2)))

    # Group co-planar parts that sit at nearly the same Z height and don't overlap in XY into shared tiers,
    # or gently fan them radially while stacking distinct tiers along +Z.
    max_ext = max(float(np.linalg.norm(p['mesh'].extents)) for p in parts)
    gap_z = max(12.0, max_ext * 0.24)
    tiers = []
    for _, _, _, _, part in items:
        b = part['mesh'].bounds
        zc = float(b[:, 2].mean())
        placed = False
        if tiers:
            tier_z, tier_parts = tiers[-1]
            # Same tier only if centroids are within 15% of average height AND XY boxes don't strongly overlap
            avg_h = float(np.mean([tp['mesh'].extents[2] for tp in tier_parts]))
            if abs(zc - tier_z) <= max(2.0, avg_h * 0.35) and len(tier_parts) < 4:
                tier_parts.append(part)
                placed = True
        if not placed:
            tiers.append((zc, [part]))

    exploded = []
    cursor_z = 0.0
    for tier_idx, (_, tier_parts) in enumerate(tiers):
        # Compute tier radial spread if multiple parts share a tier
        if len(tier_parts) == 1:
            part = tier_parts[0]
            b = part['mesh'].bounds
            shift_z = cursor_z - float(b[0, 2])
            exploded.append((part, np.array([0.0, 0.0, shift_z])))
            cursor_z += float(part['mesh'].extents[2]) + gap_z
        else:
            cx_mean = float(np.mean([tp['mesh'].bounds[:, 0].mean() for tp in tier_parts]))
            cy_mean = float(np.mean([tp['mesh'].bounds[:, 1].mean() for tp in tier_parts]))
            tier_h = max(float(tp['mesh'].extents[2]) for tp in tier_parts)
            radial_gap = max(5.0, max_ext * 0.10)
            for sub_idx, part in enumerate(tier_parts):
                b = part['mesh'].bounds
                vec = np.array([float(b[:, 0].mean()) - cx_mean, float(b[:, 1].mean()) - cy_mean, 0.0])
                norm = float(np.linalg.norm(vec))
                if norm < 1e-3:
                    ang = 2.0 * math.pi * sub_idx / len(tier_parts)
                    vec = np.array([math.cos(ang), math.sin(ang), 0.0])
                else:
                    vec /= norm
                shift = vec * radial_gap
                shift[2] = cursor_z - float(b[0, 2])
                exploded.append((part, shift))
            cursor_z += tier_h + gap_z
    return exploded


def exploded_view(parts, output_path, title='Inside', azimuth=32.0, elevation=22.0, backdrop='light'):
    """Render an exploded 'Inside' assembly breakdown with studio lighting, leader lines, and crisp part callouts."""
    if not parts:
        return None
    exploded = _explode_parts(parts)
    shifted_meshes = []
    part_records = []
    for part, offset in exploded:
        m = part['mesh'].copy()
        m.apply_translation(offset)
        shifted_meshes.append((m, part['rgb']))
        part_records.append({**part, 'shifted': m})

    # Portrait editorial sheet: single unified seamless studio canvas (model left 60%, callouts right 40%)
    canvas_w, canvas_h = 1200, 1440
    top_margin = 108
    sheet, project = studio_perspective(
        shifted_meshes,
        size=canvas_h,
        azimuth=azimuth,
        elevation=elevation,
        backdrop=backdrop,
        ground_shadow=True,
        width=canvas_w,
        height=canvas_h,
        frame_fill=0.76,
        x_shift=-0.18,
        y_shift=0.05,
    )

    dark_mode = backdrop == 'dark'
    ink = (242, 244, 248) if dark_mode else (28, 32, 38)
    muted = (160, 168, 180) if dark_mode else (106, 114, 124)
    rule_col = (72, 80, 92) if dark_mode else (182, 186, 192)
    accent = (232, 114, 62)

    draw = ImageDraw.Draw(sheet)
    title_font = _font(36, bold=True)
    sub_font = _font(20, bold=False)
    label_font = _font(22, bold=True)
    detail_font = _font(17, bold=False)

    # Editorial header ("Inside" + part count pill)
    draw.text((40, 30), title, fill=ink, font=title_font)
    count_text = f'{len(part_records)} part' if len(part_records) == 1 else f'{len(part_records)} parts'
    draw.text((40, 74), count_text, fill=muted, font=sub_font)
    draw.line((40, 102, canvas_w - 40, 102), fill=rule_col, width=2)

    # Project each part's anchor onto the sheet and lay out non-overlapping right-column callouts
    anchors = []
    for rec in part_records:
        m = rec['shifted']
        anchor_3d = m.bounds.mean(axis=0)
        sx, sy = project(anchor_3d)
        # Also locate rightmost projected vertex so the leader starts cleanly on the part's right edge
        verts = m.vertices[::max(1, len(m.vertices) // 600)]
        right_x, right_y = sx, sy
        for v in verts:
            vx, vy = project(v)
            if vx > right_x:
                right_x, right_y = vx, vy
        anchors.append({
            'rec': rec,
            'ax': right_x,
            'ay': right_y,
            'cy': sy,
        })

    # Sort top to bottom by anchor dot Y so leader lines never cross, and cap direct labels to 14 clearest parts
    anchors.sort(key=lambda a: a['ay'])
    shown = anchors[:14]
    y_min = top_margin + 36
    y_max = canvas_h - 68
    slot_h = max(62.0, (y_max - y_min) / max(len(shown), 1))

    # Relax vertical positions so no two callouts ever overlap
    ys = [max(y_min, min(y_max, a['ay'])) for a in shown]
    for _ in range(12):
        for i in range(1, len(ys)):
            if ys[i] - ys[i - 1] < 66.0:
                mid = (ys[i] + ys[i - 1]) / 2.0
                ys[i - 1] = mid - 33.0
                ys[i] = mid + 33.0
        if ys:
            if ys[0] < y_min:
                shift = y_min - ys[0]
                ys = [v + shift for v in ys]
            if ys[-1] > y_max:
                shift = ys[-1] - y_max
                ys = [max(y_min, v - shift) for v in ys]

    callout_x = 804
    for item, ly in zip(shown, ys):
        rec = item['rec']
        ax, ay = item['ax'], item['ay']
        elbow_x = min(callout_x - 24, max(ax + 24, 748))
        # Leader line + anchor dot
        draw.line([(ax, ay), (elbow_x, ly), (callout_x - 14, ly)], fill=rule_col, width=2)
        dot_r = 4.5
        draw.ellipse((ax - dot_r, ay - dot_r, ax + dot_r, ay + dot_r), fill=accent)

        # Color swatch dot
        sw_r = 7
        sx0, sy0 = callout_x, ly - 10
        draw.ellipse((sx0, sy0 - sw_r, sx0 + sw_r * 2, sy0 + sw_r), fill=tuple(int(c) for c in rec['rgb']), outline=rule_col, width=1)

        # Part title + dimensions/material subtitle
        name = rec['name'][:26] + ('…' if len(rec['name']) > 26 else '')
        draw.text((callout_x + 22, ly - 22), name, fill=ink, font=label_font)
        ext = rec['mesh'].extents
        dims = f'{ext[0]:.0f} × {ext[1]:.0f} × {ext[2]:.0f} mm'
        if rec.get('material'):
            dims = f'{rec["material"]} · {dims}'
        draw.text((callout_x + 22, ly + 4), dims, fill=muted, font=detail_font)

    if len(anchors) > len(shown):
        draw.text((callout_x, canvas_h - 44), f'+ {len(anchors) - len(shown)} more parts', fill=muted, font=detail_font)

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out)
    return str(out)


def read_showcase_declaration(script_path):
    """Read optional literal SHOWCASE = {...} metadata from a CAD script without executing it."""
    if not script_path or not Path(script_path).is_file():
        return None
    try:
        tree = ast.parse(Path(script_path).read_text())
    except (OSError, SyntaxError):
        return None
    nodes = [
        n for n in tree.body
        if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == 'SHOWCASE' for t in n.targets)
    ]
    if len(nodes) != 1:
        return None
    try:
        raw = ast.literal_eval(nodes[0].value)
    except (ValueError, SyntaxError):
        return None
    if not isinstance(raw, dict):
        return None
    out = {}
    if isinstance(raw.get('tagline'), str) and raw['tagline'].strip():
        out['tagline'] = raw['tagline'].strip()[:220]
    if isinstance(raw.get('how_it_works'), list):
        steps = [s.strip()[:220] for s in raw['how_it_works'] if isinstance(s, str) and s.strip()][:5]
        if steps:
            out['how_it_works'] = steps
    if isinstance(raw.get('hardware'), list):
        hw = [s.strip()[:120] for s in raw['hardware'] if isinstance(s, str) and s.strip()][:12]
        if hw:
            out['hardware'] = hw
    if isinstance(raw.get('highlight'), dict):
        val = raw['highlight'].get('value')
        lbl = raw['highlight'].get('label')
        if isinstance(val, (str, int, float)) and isinstance(lbl, str) and str(val).strip() and lbl.strip():
            out['highlight'] = {'value': str(val).strip()[:24], 'label': lbl.strip()[:120]}
    return out or None


def build_showcase(base_path, mesh, renders_dir, script_path=None, purpose=None, project_manifest=None):
    """Generate studio hero + exploded 'Inside' renders and structured assembly showcase metadata."""
    renders_dir = Path(renders_dir)
    renders_dir.mkdir(parents=True, exist_ok=True)
    source_step = Path(str(base_path) + '.step')
    use_step = Path(str(base_path) + '.use.step')
    source_stl = Path(str(base_path) + '.stl')

    # Prefer project.json multi-color parts, else assembled use.step (excluding world:/held:), else model STEP, else STL
    parts = []
    if project_manifest and Path(project_manifest).is_file():
        parts = load_parts_for_studio(source_stl, project_manifest=project_manifest)
    if not parts and use_step.is_file():
        parts = load_parts_for_studio(use_step)
    if not parts and source_step.is_file():
        parts = load_parts_for_studio(source_step)
    if not parts:
        bodies = mesh.split(only_watertight=False)
        if 1 < len(bodies) <= 32:
            parts = [{'name': f'Part {i + 1}', 'mesh': b, 'rgb': STUDIO_PALETTE[i % len(STUDIO_PALETTE)], 'filament': None, 'material': None} for i, b in enumerate(bodies)]
        else:
            parts = [{'name': Path(base_path).name, 'mesh': mesh, 'rgb': DEFAULT_SINGLE_COLOR, 'filament': None, 'material': None}]

    # 1. Studio hero render (dark charcoal studio backdrop for Counterpart's dark stage & cards)
    hero_path = renders_dir / 'studio_hero.png'
    hero_img, _ = studio_perspective(
        [(p['mesh'], p['rgb']) for p in parts],
        size=1024,
        azimuth=34.0,
        elevation=24.0,
        backdrop='dark',
        ground_shadow=True,
    )
    hero_img.save(hero_path)

    # 2. Exploded 'Inside' render for multi-part assemblies (>= 2 parts)
    exploded_path = None
    if len(parts) >= 2:
        exploded_path = exploded_view(parts, renders_dir / 'studio_exploded.png', title='Inside', backdrop='light')

    # 3. Structured assembly & BOM metadata (independently measured from real geometry + optional declared SHOWCASE)
    declared = read_showcase_declaration(script_path) or {}
    default_mat = (purpose.get('material') if isinstance(purpose, dict) else None) or 'PLA'
    mat_key = str(default_mat).strip().lower().split()[0]
    density = DENSITY_G_PER_CM3.get(mat_key, 1.24)

    total_vol_cm3 = 0.0
    part_entries = []
    for p in parts:
        vol_cm3 = abs(float(p['mesh'].volume)) / 1000.0 if p['mesh'].is_volume else 0.0
        total_vol_cm3 += vol_cm3
        ext = [round(float(v), 1) for v in p['mesh'].extents]
        part_entries.append({
            'name': p['name'],
            'color': _rgb_to_hex(p['rgb']),
            **({'filament': p['filament']} if p.get('filament') is not None else {}),
            **({'material': p['material']} if p.get('material') else {}),
            'size_mm': ext,
            'volume_cm3': round(vol_cm3, 2),
        })

    # Merge measured magnets/hardware from PURPOSE connections + declared SHOWCASE.hardware
    hardware = list(declared.get('hardware') or [])
    if isinstance(purpose, dict):
        magnets = purpose.get('declared_magnets') or []
        if magnets and not any('magnet' in h.lower() for h in hardware):
            hardware.append(f'{len(magnets)}× magnet' + ('s' if len(magnets) != 1 else ''))

    mechanisms = []
    if isinstance(purpose, dict):
        for motion in purpose.get('motions') or []:
            kind = motion.get('kind') or motion.get('type') if isinstance(motion, dict) else None
            if isinstance(kind, str) and kind and kind not in mechanisms:
                mechanisms.append(kind)
        for conn in purpose.get('connections') or []:
            kind = (conn.get('by') or conn.get('kind')) if isinstance(conn, dict) else None
            if isinstance(kind, str) and kind and kind not in mechanisms:
                mechanisms.append(kind)

    # Approximate mass with ~28% typical FDM infill/walls factor (refined by slicer once sliced)
    est_grams = round(max(1.0, total_vol_cm3 * density * 0.42), 1) if total_vol_cm3 > 0 else None

    return {
        'part_count': len(part_entries),
        'parts': part_entries,
        **({'estimated_grams': est_grams, 'grams_basis': 'geometry estimate (slicer refines on print)'} if est_grams is not None else {}),
        **({'hardware': hardware} if hardware else {}),
        **({'mechanisms': mechanisms} if mechanisms else {}),
        **({'tagline': declared['tagline']} if 'tagline' in declared else {}),
        **({'how_it_works': declared['how_it_works']} if 'how_it_works' in declared else {}),
        **({'highlight': declared['highlight']} if 'highlight' in declared else {}),
        'hero': str(hero_path),
        **({'exploded': str(exploded_path)} if exploded_path else {}),
    }
