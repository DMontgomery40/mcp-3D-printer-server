"""Drawer organiser tray (tapered bin with rounded corners, scooped floor and one divider)
Use for: a tray, bin, tub or caddy for small things in a drawer, on a desk or a shelf (pens, cutlery, make-up, screws, chargers); any open box sized to a measured space
Pattern: loft a rounded rectangle up to a larger one for the tapered outside, cut a second loft for the inside, fillet the inside floor edge before the cut; a divider trimmed to the inside by intersecting it with the outside
Modelled on: madesmart Classic 9.75 x 3.75 in drawer organiser tray (https://www.canadiantire.ca/en/pdp/p-1423398p.html)
Published sizes used: 9.75 x 3.75 x 2.13 in (248 x 95 x 54 mm) = the bought tray's outside length, width and height (retailer listing, URL above); the taper, corner radius, wall and divider are design choices
Concept: The tapered walls give fingers room. Rounded corners and a scooped floor help a coin slide up the side. A full-height divider creates a short compartment. It also blocks a second tray from nesting. Set divider_at to 0 for an open tray and check the stack clearance before printing a set. The default walls lean out about 3 degrees. Start upright with the floor on the bed. Check the sliced wall paths, floor adhesion, stiffness under load and clearance inside the actual drawer.
What makes this good: the taper, the round plan corners and the scooped floor are the whole difference between a tray and a box, and each is one operation here.
"""
from build123d import *

P = {
    "length": 248.0,        # outside, at the rim (published)
    "width": 95.0,          # outside, at the rim (published)
    "height": 54.0,         # outside (published)
    "taper": 3.0,           # each side is this much smaller at the floor (about 3 degrees)
    "corner_r": 14.0,       # plan corner radius at the rim
    "wall": 1.6,            # nominal thickness in plan
    "floor": 1.2,
    "scoop_r": 8.0,         # radius where the floor curves up into the walls
    "divider_at": 0.3,      # divider position along the length (0 to 1); 0 for none
}


def shell_loft(inset, z0):
    """The tray's tapered shape, `inset` smaller all round, from height z0 to the rim."""
    l, w, r, h = P["length"] - 2 * inset, P["width"] - 2 * inset, P["corner_r"] - inset, P["height"]
    shrink = 2 * P["taper"] * (1 - z0 / h)                      # the taper at height z0
    return loft([Plane.XY.offset(z0) * RectangleRounded(l - shrink, w - shrink, r - shrink / 4),
                 Plane.XY.offset(h) * RectangleRounded(l, w, r)])


def build():
    length, width, height = P["length"], P["width"], P["height"]
    wall, floor, taper = P["wall"], P["floor"], P["taper"]
    radius, scoop, divider = P["corner_r"], P["scoop_r"], P["divider_at"]
    if not (0 < floor < height and wall > 0 and taper >= 0):
        raise ValueError("Use a positive wall, a floor below the rim and a nonnegative taper.")
    # Match the outside corner at the same height before offsetting the
    # inner loft. Its lower profile sits above the outside's lower profile.
    if not wall + taper / 2 < radius < (min(length, width) - taper) / 2:
        raise ValueError("Leave rounded inner corners and straight sides at the bottom of the tray.")
    if not 0 <= scoop < min(height - floor, min(length, width) / 2 - taper - wall):
        raise ValueError("Leave space above the scoop and flat floor between the walls.")
    if divider != 0 and abs(divider - .5) * length + wall / 2 >= length / 2 - wall:
        raise ValueError("Leave an open compartment on both sides of the divider, or use 0 to omit it.")
    outside = shell_loft(0, 0)
    inside = shell_loft(P["wall"], P["floor"])
    if scoop:
        inside = fillet(inside.edges().group_by(Axis.Z)[0], scoop)
    tray = outside - inside
    if divider:
        x = (divider - 0.5) * length
        partition = Pos(x, 0, height / 2) * Box(wall, width, height)
        tray += partition & outside                                             # trimmed to the tapered outside, so it meets both walls
    return tray
