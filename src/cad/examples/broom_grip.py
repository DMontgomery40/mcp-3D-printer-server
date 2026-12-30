"""Wall-mounted spring grip for a broom or mop handle (one screw, snap-in C with flared lips)
Use for: designing a wall clip for a measured round broom or mop handle with a separate check of axial grip
Pattern: sweep one rounded section round the handle's axis for the C ring; pad and lip beads as simple bodies chamfered before they are joined; one countersunk screw through the seat, reached through the mouth
Modelled on: National Hardware spring grip clips for handles (https://www.doitbest.com/product/222143/national-rust-resistant-spring-grip-clip-hook-222143/); screw is SPAX 4.0 mm flat countersunk (https://www.ahlsell.se/en/products/mounting/wood-screw/wood-screw-spax/71333788---traskruv-tft-spax-svart-4.0x25h-200fp-eta-120114)
Published sizes used: 3/4 to 1 1/8 in (19 to 28.6 mm) = handle diameters the bought steel clip takes (retailer listing, first URL); 4.0 mm = screw thread, 8.0 mm = head diameter, 2.4 mm = head height (SPAX listing, second URL); ring, wall and mouth sizes are design choices
Concept: A wall clip for a round handle. The pad touches the wall at y = 0 and the mouth faces -y after rotation. Sideways motion of the two beads opens the C. The script estimates outer-fibre strain from the curved arm’s bending compliance during symmetric insertion. The undersized seat is intended to preload the handle. A tool can still slide down if friction is low or the arms relax. Measure grip over the intended dwell or put the weight on a mechanical stop. Print the C outline on the bed with the handle axis upright. Inspect the screw recess, lip paths and effective wall thickness.
What makes this good: The flared entry and hidden screw leave the two curved arms free to bend. Insertion travel and retention under gravity need separate checks.
"""
from math import acos, asin, degrees, radians, cos, sin, pi

from build123d import *

P = {
    "handle_d": 25.0,       # the handle it grips (inside the published 19 to 28.6 mm range)
    "squeeze": 1.0,         # diametral interference intended to preload the seat
    "mouth": 20.0,          # gap between the beads, 80% of the handle
    "arm_t": 1.68,          # ring wall: nominally 4 lines of 0.42
    "bead_r": 1.6,          # round bead on the end of each arm: lead-in outside, retaining bump inside
    "pad_over": 1.0,        # the pad stands this far above the seat; lower leaves more arm free to bend
    "height": 22.0,         # along the handle = height off the bed as printed
    "pad_w": 34.0,          # wall pad width
    "pad_t": 5.0,           # wall to the seat; leaves 2.6 mm under the screw head
    "screw_d": 4.0,         # screw thread diameter (published)
    "screw_head_d": 8.0,    # head diameter (published)
    "screw_head_h": 2.4,    # head height (published)
    "screw_clear": 0.5,
    "edge": 0.35,           # 45 degree bed and top chamfer on ring, beads and pad (leaves ~1 mm flat bed width)
}


def opening_strain(r, t, start, end, travel):
    """Linear bending of one slender circular arm under a horizontal bead force.

    The moment arm at angle u from the mouth axis is r*(cos(start)-cos(u)).
    Integrate its square over arc length for unit-load compliance, then
    eliminate F/EI using the required one-sided motion. Maximum at the root.
    """
    if not 0 < start < end <= pi or min(r, t) <= 0 or travel < 0:
        raise ValueError("Check the arm radius, free arc, thickness and mouth opening.")
    c = cos(start)
    angle = end - start
    integral = angle * (c*c + .5) - 2*c*(sin(end) - sin(start)) + (sin(2*end) - sin(2*start))/4
    if integral <= 1e-10:
        raise ValueError("The exposed spring arc is too short for a bending estimate.")
    return travel * t * (c - cos(end)) / (2 * r*r * integral)


def build():
    h, e = P["height"], P["edge"]
    r_in = (P["handle_d"] - P["squeeze"]) / 2
    r_mid = r_in + P["arm_t"] / 2
    yc = P["pad_t"] + r_in                                    # ring centre: the seat is pad_t from the wall
    if not (0 < P["mouth"] < P["handle_d"] and 0 < P["squeeze"] < P["handle_d"]
            and 0 < P["bead_r"] <= r_mid - P["mouth"]/2 and 0 < P["pad_over"] < r_in):
        raise ValueError("Check the seat interference, pad overlap and mouth width against the handle and bead sizes.")
    half = degrees(asin((P["mouth"] / 2 + P["bead_r"]) / r_mid))   # half the mouth angle: the beads end up `mouth` apart
    up = (Align.CENTER, Align.CENTER, Align.MIN)

    # each piece is a simple body with its own chamfered edges, then they are joined: an outline chamfered after the
    # union fails here. The ring uses a 45 degree chamfered section so the 1.68 mm wall keeps a flat bed contact strip.
    arc = Pos(0, yc, h / 2) * CenterArc((0, 0), r_mid, 90 + half, 360 - 2 * half)
    ring_sec = chamfer(Rectangle(h, P["arm_t"]).vertices(), e)
    ring = sweep(Plane(arc @ 0, x_dir=(0, 0, 1), z_dir=arc % 0) * ring_sec, path=arc)
    bead = Cylinder(P["bead_r"], h, align=up)
    bead = chamfer(bead.edges(), e)                           # lead-in outside the arm, retaining bump inside it
    pad_y = P["pad_t"] + P["pad_over"]
    pad = Pos(0, pad_y / 2, 0) * Box(P["pad_w"], pad_y, h, align=up)
    pad = fillet(pad.edges().filter_by(Axis.Z).filter_by_position(Axis.Y, 1, 99), 3.0)   # round the two front corners in plan
    pad = chamfer(pad.edges().group_by(Axis.Z)[0] + pad.edges().group_by(Axis.Z)[-1], e)
    grip = ring + pad + [Pos(arc @ u) * Pos(0, 0, -h / 2) * bead for u in (0, 1)]
    grip -= Pos(0, yc, 0) * Cylinder(r_in, h, align=up)       # the seat, cleared through the pad

    # Approximate fixity where the outside of the curved strip meets the pad.
    root_angle = pi - acos((r_in - P["pad_over"]) / (r_in + P["arm_t"]))
    travel = (P["handle_d"] - P["mouth"]) / 2
    strain = opening_strain(r_mid, P["arm_t"], radians(half), root_angle, travel)
    print(f"Estimated arm strain while the handle passes the mouth: {100 * strain:.2f} % "
          "(linear curved strip, symmetric lateral opening). Local contact, large motion, "
          "print variation, recovery and axial holding force remain unverified.")

    hole_r, head_r = (P["screw_d"] + P["screw_clear"]) / 2, (P["screw_head_d"] + P["screw_clear"]) / 2
    screw = Cylinder(hole_r, 4 * P["pad_t"]) + Cone(hole_r, head_r, P["screw_head_h"], align=(Align.CENTER, Align.CENTER, Align.MAX)) \
        + Cylinder(head_r, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))       # head recess clear up into the seat
    return Rot(0, 0, 180) * (grip - Pos(0, P["pad_t"], h / 2) * Rot(-90, 0, 0) * screw)   # mouth towards the front view
