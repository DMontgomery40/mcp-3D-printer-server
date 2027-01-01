"""The engine's viewer: pictures of a model file, made for an agent to look at rather than a person to steer.

One call answers one question about a shape: what it looks like from any side, what a detail looks like up close, what
is inside it, or how far it is from another model. It draws with the engine's own depth-buffered renderer, so it needs
no window, no graphics card and no design application.
"""
import json
import math
import zipfile
from pathlib import Path

import numpy as np
import trimesh
from PIL import Image, ImageDraw, ImageFont

from geometry import _Proximity, closed, manifold, perspective, solid

MAX_TRIANGLES = 2_000_000
MEASURED = 40_000                   # exact distances behind one distance picture: about a second
MODEL, OTHER, CUT = (79, 166, 186), (226, 132, 62), (222, 92, 70)
NAMED = {'perspective': (35, 26), 'front': (0, 0), 'back': (180, 0), 'right': (90, 0), 'left': (-90, 0), 'top': (0, 90), 'bottom': (0, -90)}
# The half nearest the eye of the matching view comes off, so the cut faces it.
KEEP = {'x': 'below', 'y': 'above', 'z': 'below'}
FACING = {('x', 'below'): (62, 20), ('x', 'above'): (-62, 20), ('y', 'above'): (28, 20), ('y', 'below'): (152, 20),
          ('z', 'below'): (28, 58), ('z', 'above'): (28, -58)}


def load(file):
    """The file as one mesh in millimetres as stored, with a colour per triangle when it brings its own."""
    kind = Path(file).suffix.lower()
    colours = None
    if kind in ('.step', '.stp'):
        from build123d import import_step
        shape = import_step(file)
        size = shape.bounding_box().size
        solids = shape.solids()
        loose = sum(len(solid.faces()) for solid in solids) < len(shape.faces())
        parts = []
        for body in solids if solids and not loose else [shape]:
            points, triangles = body.tessellate(max(1e-3, 5e-4 * math.sqrt(size.X ** 2 + size.Y ** 2 + size.Z ** 2)), 0.2)
            parts.append(trimesh.Trimesh([(p.X, p.Y, p.Z) for p in points], triangles, process=False))
        m = _together(parts)
    elif kind == '.3mf':
        m, colours = _project(file)
    else:
        m = trimesh.load(file, force='mesh', process=False)
        if not isinstance(m, trimesh.Trimesh):
            raise ValueError('The file holds no triangle mesh.')
        if m.visual.kind in ('vertex', 'face'):
            colours = np.asarray(m.visual.face_colors)[:, :3]
    if not len(m.faces) or len(m.faces) > MAX_TRIANGLES or not np.isfinite(m.vertices).all():
        raise ValueError(f'The model must have finite vertices and 1 to {MAX_TRIANGLES} triangles.')
    return (m if kind in ('.step', '.stp', '.3mf') else _together([m])), colours


def _together(parts):
    """One mesh of closed parts. Each part's own corners are joined, never those of two parts that touch: joined, the
    pair would no longer be closed, and a cut through it would look hollow."""
    joined = []
    for part in parts:
        part = trimesh.Trimesh(part.vertices, part.faces, process=False)
        part.merge_vertices()
        joined.append(part)
    return joined[0] if len(joined) == 1 else trimesh.util.concatenate(joined)


def _project(file):
    """Every printable part of a 3MF where its plate puts it, in its filament's colour when the project names one."""
    from project3mf import _read
    objects, _ = _read(file, sliced=True)
    try:
        with zipfile.ZipFile(file) as archive:
            named = json.loads(archive.read('Metadata/project_settings.config')).get('filament_colour') or []
    except (KeyError, ValueError, AttributeError):
        named = []
    palette = []
    for text in named:
        try: palette.append(tuple(int(str(text).lstrip('#')[i:i + 2], 16) for i in (0, 2, 4)))
        except ValueError: palette.append(MODEL)
    meshes, colours = [], []
    for item in objects:
        for place in item.placements:
            for part in item.parts:
                mesh = part.mesh.copy()
                mesh.apply_transform(place)
                meshes.append(mesh)
                colour = palette[part.filament - 1] if 0 < part.filament <= len(palette) else MODEL
                colours.append(np.tile(np.array(colour, dtype=np.uint8), (len(mesh.faces), 1)))
    if not meshes: raise ValueError('The 3MF has no printable part to show.')
    return _together(meshes), np.concatenate(colours) if palette else None


def cut(m, axis, at, keep):
    """The kept side of an axis plane, which of its triangles are cut faces, and the triangle of `m` each of the
    others is part of. A closed solid gets its cut faces; an open scan is left open there."""
    normal = np.zeros(3)
    normal[axis] = 1.0 if keep == 'above' else -1.0
    offset = float(at) * normal[axis]
    each = np.arange(len(m.faces))
    body = manifold(m, each.astype(np.uint32)) if solid(m) else None
    if body is not None and body.status().name == 'NoError':
        kept = body.trim_by_plane(normal.tolist(), offset).to_mesh()
        out = trimesh.Trimesh(np.asarray(kept.vert_properties)[:, :3], np.asarray(kept.tri_verts), process=False)
        source = np.asarray(kept.face_id)
    else:
        # The slicer carries two numbers per corner along: here, the triangle the corner belongs to.
        corners = np.repeat(each, 3)
        points, faces, carried = trimesh.intersections.slice_faces_plane(
            m.triangles.reshape(-1, 3), np.arange(len(corners)).reshape(-1, 3), normal, normal * offset, uv=np.stack([corners, corners], axis=1).astype(float))
        source = np.asarray(carried)[np.asarray(faces)[:, 0], 0].round().astype(int) if len(faces) else each[:0]
        out = trimesh.Trimesh(points, faces, process=False)
        out.merge_vertices()
    if not len(out.faces):
        return None, None, None
    on_plane = np.abs(out.triangles[:, :, axis] - at).max(axis=1) < max(1e-4 * float(max(m.extents)), 1e-4)
    return out, on_plane & (np.abs(out.face_normals[:, axis]) > .999), source


def heat(values, top):
    """Blue where the surfaces meet, through green and yellow, to red at `top` and beyond."""
    stops = np.array([(52, 96, 190), (60, 170, 150), (236, 208, 70), (208, 52, 44)], dtype=float)
    at = np.clip(values / top, 0, 1) * (len(stops) - 1)
    low = np.minimum(at.astype(int), len(stops) - 2)
    return stops[low] + (stops[low + 1] - stops[low]) * (at - low)[:, None]


def distances(a, b):
    """How far A's surface lies from B's, exactly, at points spread over A."""
    return _Proximity(b).distances(trimesh.sample.sample_surface(a, 4000, seed=1)[0])


def pieces(m, longest, extra):
    """The same surface with long edges halved, so that one colour per triangle shows where on a large face a
    difference is. Both triangles on an edge halve it at the same point, so a closed surface stays closed. Pieces
    twice as long are used when these would add more than `extra` triangles."""
    tri = np.asarray(m.triangles)
    while True:
        length = np.linalg.norm(np.roll(tri, -1, axis=1) - tri, axis=2)
        long = length.max(axis=1) > longest
        if not long.any(): break
        if len(tri) + long.sum() > len(m.faces) + extra: return pieces(m, 2 * longest, extra)
        at, first = np.arange(long.sum()), length[long].argmax(axis=1)
        a, b, c = (tri[long][at, (first + i) % 3] for i in range(3))
        middle = (a + b) / 2
        tri = np.concatenate([tri[~long], np.stack([a, middle, c], axis=1), np.stack([middle, b, c], axis=1)])
    if len(tri) == len(m.faces): return m
    out = trimesh.Trimesh(tri.reshape(-1, 3), np.arange(3 * len(tri)).reshape(-1, 3), process=False)
    out.merge_vertices()
    return out


def distance_map(a, b):
    """A in small enough triangles, and how far the middle of each lies from B's surface. Exact up to MEASURED
    triangles. A denser scan has the likeliest differences and an even spread measured; the rest take the value of the
    nearest measured triangle, so where the surfaces meet it never shows a gap that is not there."""
    fine = pieces(a, float(np.linalg.norm(a.extents)) / 100, MEASURED)
    index, middles = _Proximity(b), fine.triangles.mean(axis=1)
    if len(middles) <= MEASURED:
        return fine, index.distances(middles)
    from scipy.spatial import cKDTree
    most = np.concatenate([index._bounds(middles[i:i + 65536]) for i in range(0, len(middles), 65536)])
    chosen = np.union1d(np.argpartition(-most, MEASURED // 2)[:MEASURED // 2],
                        np.random.default_rng(1).choice(len(middles), MEASURED // 2, replace=False))
    exact = index.distances(middles[chosen])
    each = np.minimum(most, exact[cKDTree(middles[chosen]).query(middles)[1]])
    each[chosen] = exact
    return fine, each


def triad(draw, size, azimuth, elevation, font):
    """Which way X, Y and Z point in this picture."""
    az, el = math.radians(azimuth), math.radians(elevation)
    right = np.array([math.cos(az), math.sin(az), 0])
    up = np.array([-math.sin(az) * math.sin(el), math.cos(az) * math.sin(el), math.cos(el)])
    arm, x0, y0 = size * .055, size * .085, size * .915
    for name, axis, colour in (('X', 0, (196, 48, 48)), ('Y', 1, (40, 132, 60)), ('Z', 2, (44, 84, 190))):
        x, y = x0 + arm * right[axis], y0 - arm * up[axis]
        if abs(x - x0) + abs(y - y0) < arm * .12: continue       # it points at the eye
        draw.line((x0, y0, x, y), fill=colour, width=max(2, size // 300))
        draw.text((x + (x - x0) * .28, y + (y - y0) * .28), name, fill=colour, font=font, anchor='mm')


def describe(m):
    return {'size_mm': [round(float(v), 3) for v in m.extents], 'bounds_mm': [[round(float(v), 3) for v in row] for row in m.bounds],
            'triangles': int(len(m.faces)), 'watertight': closed(m)[0]}


def view(request):
    # Existing designs can recover a display without rerunning a script.
    # A STEP is a working assembly, its comparison is the saved print.
    pose = None
    if 'component_poses' in request:
        from assembly import place_components
        dest = Path(request['output']) / 'use.stl'
        pose = place_components(request['model'], request['component_poses'], dest)
        if request['component_poses']:
            request['model'] = str(dest)
    if request.get('assembly_preview'):
        from assembly import installed
        dest = Path(request['output']) / 'use.stl'
        pose = installed(request['model'], request['compare'], dest)
        request = {k:v for k,v in request.items() if k not in ('compare','compare_name')}
        request['model'] = str(dest)
    m, own = load(request['model'])
    name = request['model_name']
    result = {'model': describe(m), **(pose or {})}
    if request.get('capture_frame'):
        from scan_measure import preview_support
        result['capture_support'] = preview_support(m, request['capture_frame'])
    style = request.get('style') or 'technical'
    backdrop = request.get('backdrop') or ('light' if request.get('exploded') else 'dark')
    if request.get('exploded'):
        from studio import exploded_view, load_parts_for_studio
        parts = load_parts_for_studio(request['model'])
        out = Path(request['output'])
        png_path = exploded_view(parts, out / 'view.png', title=f'Inside · {Path(name).stem}', backdrop=backdrop)
        Image.open(png_path).save(out / 'view.jpg', quality=90)
        return {'units': 'mm', **result, 'part_count': len(parts), 'pictures': [f'exploded: {name} ({len(parts)} parts)']}
    colour = request.get('color')
    wanted = tuple(int(colour[i:i + 2], 16) for i in (1, 3, 5)) if colour and colour != 'own' else None
    if colour == 'own' and own is None:
        raise ValueError('This file has no colours of its own (textures are not read).')
    if style == 'studio' and 'compare' not in request and 'section' not in request:
        from studio import load_parts_for_studio, studio_perspective
        default_views = ['perspective']
        angles = []
        for item in request.get('views') or default_views:
            angles.append((item, *NAMED[item]) if isinstance(item, str) else (f'azimuth {item["azimuth"]:g}, elevation {item["elevation"]:g}', item['azimuth'], item['elevation']))
        focus = (np.asarray(request['focus']['center_mm'], dtype=float), float(request['focus']['radius_mm'])) if 'focus' in request else None
        parts = load_parts_for_studio(request['model'])
        if wanted:
            mesh_arg = [(p['mesh'], wanted) for p in parts] if parts else m
        elif own is not None:
            mesh_arg = m
        elif parts:
            mesh_arg = [(p['mesh'], p['rgb']) for p in parts]
        else:
            mesh_arg = m
        tiles = len(angles)
        columns = 1 if tiles == 1 else 2 if tiles <= 4 else 3
        size = {1: 1024, 2: 800, 3: 600}[columns]
        sheet = Image.new('RGB', (columns * size, -(-tiles // columns) * size), '#14171c' if backdrop == 'dark' else '#f5f5f2')
        pictured = []
        for idx, (angle, azimuth, elevation) in enumerate(angles):
            tile, _ = studio_perspective(
                mesh_arg,
                size=size,
                azimuth=azimuth,
                elevation=elevation,
                focus=focus,
                colours=own if (own is not None and not wanted) else None,
                backdrop=backdrop,
                ground_shadow=focus is None,
            )
            sheet.paste(tile, (idx % columns * size, idx // columns * size))
            pictured.append(f'{angle}: {name} (studio)')
        out = Path(request['output'])
        sheet.save(out / 'view.png')
        sheet.save(out / 'view.jpg', quality=90)
        return {'units': 'mm', **result, 'pictures': pictured}
    # A layer is one mesh with a colour per triangle; a scene is what one picture shows.
    paint = lambda mesh, rgb: np.tile(np.array(rgb, dtype=np.float32), (len(mesh.faces), 1))
    base = paint(m, wanted) if wanted else own if own is not None else paint(m, MODEL)
    scenes = [(name, [(m, base)])]
    if 'compare' in request:
        other, _ = load(request['compare'])
        exact, back = distances(m, other), distances(other, m)
        result['compare'] = {**describe(other), 'distance_mm': {
            'model_to_compare': {'mean': round(float(exact.mean()), 4), 'p95': round(float(np.percentile(exact, 95)), 4), 'max': round(float(exact.max()), 4)},
            'compare_to_model': {'mean': round(float(back.mean()), 4), 'p95': round(float(np.percentile(back, 95)), 4), 'max': round(float(back.max()), 4)},
            'method': 'exact distance to the other surface at 4000 points spread over each model; neither model was moved or scaled'}}
        scenes = [(f'{name} (teal) with {request["compare_name"]} (orange)', [(m, paint(m, MODEL)), (other, paint(other, OTHER))])]
        if 'section' not in request:                           # a cut shows the insides: no distance picture
            fine, each = distance_map(m, other)
            top = max(float(np.percentile(each, 98)), 0.05)
            scenes.append((f'{name} by distance to {request["compare_name"]}: blue 0, red {top:.2f} mm or more', [(fine, heat(each, top))]))
    if 'section' in request:
        axis = 'xyz'.index(request['section']['axis'])
        keep = request['section'].get('keep') or KEEP[request['section']['axis']]
        at = request['section'].get('at_mm')
        at = float(m.bounds[:, axis].mean()) if at is None else float(at)
        parts, open_cut = [], False
        for title, layers in scenes:
            kept = []
            for index, (mesh, rgb) in enumerate(layers):
                half, faces, source = cut(mesh, axis, at, keep)
                if half is None: continue
                open_cut |= not solid(mesh)
                shades = np.array(rgb[np.minimum(source, len(rgb) - 1)], dtype=np.float32)
                shades[faces] = CUT if index == 0 else (150, 84, 36)
                kept.append((half, shades))
            if not kept:
                raise ValueError(f'Nothing is left {keep} {"xyz"[axis]} = {at:g} mm.')
            parts.append((f'{title}, cut at {"xyz"[axis]} = {at:g} mm', kept))
        scenes = parts
        result['section'] = {'axis': 'xyz'[axis], 'at_mm': round(at, 4), 'keep': keep, 'capped': not open_cut}
    default = [dict(zip(('azimuth', 'elevation'), FACING[('xyz'[axis], keep)]))] if 'section' in request else ['perspective']
    angles = []
    for item in request.get('views') or default:
        angles.append((item, *NAMED[item]) if isinstance(item, str) else (f'azimuth {item["azimuth"]:g}, elevation {item["elevation"]:g}', item['azimuth'], item['elevation']))
    focus = (np.asarray(request['focus']['center_mm'], dtype=float), float(request['focus']['radius_mm'])) if 'focus' in request else None

    tiles = len(scenes) * len(angles)
    columns = 1 if tiles == 1 else 2 if tiles <= 4 else 3
    size = {1: 1100, 2: 800, 3: 600}[columns]
    font, small = ImageFont.load_default(size=size // 42), ImageFont.load_default(size=size // 34)
    sheet = Image.new('RGB', (columns * size, -(-tiles // columns) * size), '#f5f5f2')
    pictured = []
    for angle, azimuth, elevation in angles:
        for title, layers in scenes:
            whole = layers[0][0] if len(layers) == 1 else trimesh.util.concatenate([mesh for mesh, _ in layers])
            shades = np.concatenate([rgb for _, rgb in layers])
            # Drawn at twice the size and reduced: smooth edges without a graphics card.
            tile = perspective(whole, size * 2, azimuth, elevation, focus, shades, creases=len(whole.faces) <= 250_000).resize((size, size), Image.LANCZOS)
            if focus:                                 # up close, the model fills the picture: keep the words readable
                light = Image.new('RGB', tile.size, '#f5f5f2')
                plate = Image.new('L', tile.size, 0)
                ImageDraw.Draw(plate).rectangle((0, 0, size, size * .085), fill=215)
                ImageDraw.Draw(plate).rectangle((0, size * .83, size * .18, size), fill=215)
                tile = Image.composite(light, tile, plate)
            draw = ImageDraw.Draw(tile)
            draw.text((size * .02, size * .016), f'{angle} | {title}', fill='black', font=font)
            draw.text((size * .02, size * .05), ' x '.join(f'{v:.1f}' for v in m.extents) + ' mm' + (f', within {focus[1]:g} mm of {tuple(focus[0].tolist())}' if focus else ''), fill=(70, 70, 70), font=font)
            triad(draw, size, azimuth, elevation, small)
            place = len(pictured)
            sheet.paste(tile, (place % columns * size, place // columns * size))
            pictured.append(f'{angle}: {title}')
    out = Path(request['output'])
    sheet.save(out / 'view.png')
    sheet.save(out / 'view.jpg', quality=88)
    return {'units': 'mm', **result, 'pictures': pictured}
