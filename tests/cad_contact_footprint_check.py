"""Regression check for uncapped contact footprint extraction (four pads + detailed rim).

Run with the CAD runtime Python:
  <cad-runtime>/bin/python tests/cad_contact_footprint_check.py
"""
import math
import pathlib
import sys
import numpy as np
import trimesh

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src" / "cad"))

import purpose
from connections import _frame


def make_detailed_shell(z_sign: float):
    """Build a plate with 4 corner pads and a finely tessellated curved rim (>300 facets)
    meeting the z=0 plane so that a 120-facet cap would skip pads."""
    parts = []
    # Four corner pads at (±45, ±50)
    for sx in (-45.0, 45.0):
        for sy in (-50.0, 50.0):
            box = trimesh.creation.box(extents=(10.0, 10.0, 4.0))
            box.apply_translation([sx, sy, z_sign * 2.0])
            parts.append(box)
    # Detailed curved rim around y in [-50, 50] with 240 segments (>400 facets on the rim)
    n_seg = 240
    for i in range(n_seg):
        th0 = 2.0 * math.pi * i / n_seg
        th1 = 2.0 * math.pi * (i + 1) / n_seg
        r = 36.0
        xm = r * math.cos(0.5 * (th0 + th1))
        ym = r * math.sin(0.5 * (th0 + th1))
        seg_len = max(0.5, r * (th1 - th0) * 0.85)
        b = trimesh.creation.box(extents=(seg_len, 1.5, 4.0))
        rot = trimesh.transformations.rotation_matrix(0.5 * (th0 + th1) + math.pi / 2.0, [0, 0, 1])
        b.apply_transform(rot)
        b.apply_translation([xm, ym, z_sign * 2.0])
        parts.append(b)
    return trimesh.util.concatenate(parts)


def main():
    base = make_detailed_shell(-1.0)
    lid = make_detailed_shell(+1.0)

    # Verify _lies (purpose.py) captures all four corner pads without decimation
    lies = purpose._lies({"mesh": lid}, {"mesh": base}, reach=0.03)
    assert lies is not None, "_lies returned None on 4-pad + detailed-rim contact"
    pts = lies["tri"].reshape(-1, 3)
    xmin, ymin = pts[:, 0].min(), pts[:, 1].min()
    xmax, ymax = pts[:, 0].max(), pts[:, 1].max()
    assert xmin <= -49.5 and xmax >= 49.5, f"X span truncated: {xmin:.1f}..{xmax:.1f}"
    assert ymin <= -54.5 and ymax >= 54.5, f"Y span truncated: {ymin:.1f}..{ymax:.1f}"

    # Verify connections.py full-contact support polygon covers all 4 pads (not skipped by most=120)
    from shapely.geometry import MultiPoint
    normal = np.array([0.0, 0.0, 1.0])
    origin = np.array([0.0, 0.0, 0.0])
    contact = purpose._patch([lid], base, 0.03)
    assert contact is not None, "uncapped _patch returned None"
    face = contact["normals"] @ normal < -0.98
    cpts = (contact["tri"][face].reshape(-1, 3) - origin) @ _frame(normal)
    hull = MultiPoint(cpts[:, :2]).convex_hull
    minx, miny, maxx, maxy = hull.bounds
    assert minx <= -49.5 and maxx >= 49.5, f"Support hull X truncated: {minx:.1f}..{maxx:.1f}"
    assert miny <= -54.5 and maxy >= 54.5, f"Support hull Y truncated: {miny:.1f}..{maxy:.1f}"
    assert hull.area > 9500.0, f"Support hull area too small (pads skipped?): {hull.area:.1f}"

    # Confirm the old most=120 cap WOULD have skipped pads in the support hull on this fixture
    capped = purpose._patch([lid], base, 0.03, most=120)
    assert capped is not None
    cface = capped["normals"] @ normal < -0.98
    cpts_cap = (capped["tri"][cface].reshape(-1, 3) - origin) @ _frame(normal)
    capped_hull = MultiPoint(cpts_cap[:, :2]).convex_hull
    assert capped_hull.area < hull.area * 0.9, (
        f"Fixture did not exercise >120 facets skipping pads: capped_hull={capped_hull.area:.1f}, full_hull={hull.area:.1f}"
    )
    print(
        f"OK: full_area={contact['area']:.1f} mm^2, full_hull={hull.area:.1f} mm^2, "
        f"capped_120_hull={capped_hull.area:.1f} mm^2, hull_bounds=({minx:.1f},{miny:.1f})..({maxx:.1f},{maxy:.1f})"
    )


if __name__ == "__main__":
    main()
