"""Adhesive desk cable clip (single cable, snap-in C channel on a taped pad)
Use for: holding one cable, cord or charger lead on a desk, wall or bedside; any small stick-on snap-in clip
Pattern: sweep a rounded (slot) section along an arc for the C ring + loft the pad up into it, fillet the lip tips
Modelled on: 3M Command Clear Round Cord Clips 17017CLR (https://argo.webstaurantstore.com/3m-command-8482-7100027385-clear-round-cord-clips-pack/39917017CLRES.html)
Published sizes used: 13/16 in (20.6 mm) = clip width, 1/2 in (12.7 mm) = clip depth (retailer, URL above); cable diameter, mouth and wall are design choices
Concept: A C-shaped cable guide on a flat pad for adhesive. The finished mouth, after rounding both tips, is squeeze narrower than the cable. A rigid 5 mm lead passing through the default 4.7 mm opening needs at least 0.15 mm outward travel per lip under symmetric insertion. Clearance in the channel does not establish sliding resistance, retention, reversible strain or tape capacity. Printing pad-down puts opening stress across Z-layer lines near the lip root; inspect the lip toolpaths and test the opening on a short gauge (or orient flat on a flush side if repeated flex life matters).
What makes this good: The lip radius is included in the opening calculation. The rounded section follows the bend and the neck joins it to a broad pad.
"""
from math import asin, cos, degrees, pi, radians, sin

from build123d import *

P = {
    "cable_d": 5.0,      # cable it holds (design choice: a thick USB-C or power lead)
    "channel_clear": 0.6,  # diametral allowance in the channel
    "squeeze": 0.3,      # how much narrower than the cable the finished mouth is, so it follows cable_d
    "lip_t": 1.26,       # nominally three 0.42 mm lines
    "ring_w": 8.0,       # ring length along the cable
    "tip_r": 0.54,        # rounding of the lip tips (finger and cable lead-in)
    "pad_l": 20.6,       # pad length across the cable (published clip width)
    "pad_w": 12.7,       # pad width along the cable (published clip depth)
    "pad_t": 1.2,        # pad edge thickness
    "pad_corner_r": 4.0,  # plan corner radius of the pad
    "seat_h": 3.4,       # underside of the cable above the taped face
    "cradle": 0.5,       # neck rises to this fraction of the channel radius below its centre
}


def opening_strain(r, t, start, end, travel):
    """Peak linear bending strain of a thin round arm, free from the mouth to its root, pushed out at the tip."""
    c, angle = cos(start), end - start
    integral = angle * (c*c + .5) - 2*c*(sin(end) - sin(start)) + (sin(2*end) - sin(2*start))/4
    return travel * t * (c - cos(end)) / (2 * r*r * integral)


def build():
    r_in = (P["cable_d"] + P["channel_clear"]) / 2
    r_mid, r_out = r_in + P["lip_t"] / 2, r_in + P["lip_t"]
    zc = P["seat_h"] + r_in  # channel centre height

    # C ring: one sweep round the cable axis (Y), open at the top by the mouth angle
    mouth, fillet_r = P["cable_d"] - P["squeeze"], P["tip_r"]
    if not 0 < mouth < P["cable_d"] or P["channel_clear"] <= 0:
        raise ValueError("Leave a narrower mouth than the cable and positive clearance in the channel.")
    if not 0 < 2 * fillet_r < P["lip_t"] < P["ring_w"]:
        raise ValueError("The two tip fillets must fit inside the lip section.")
    # Each inner fillet centre is at radius r_in + fillet_r, offset by
    # fillet_r from the radial end face. Its nearest point sits at mouth/2.
    centre_r = r_in + fillet_r
    half_mouth = degrees(asin((mouth / 2 + fillet_r) / centre_r) - asin(fillet_r / centre_r))
    travel = (P["cable_d"] - mouth) / 2
    strain = opening_strain(r_mid, P["lip_t"], radians(half_mouth), pi / 2 + asin(P["cradle"] * r_in / r_mid), travel)
    print(f"Minimum lip travel for centred rigid insertion: {travel:.3g} mm per side, about {100 * strain:.1f} % peak strain across the layers "
          "(linear thin arm, rigid cable). Printed PLA can crack across its layers near 2.5 %. Recovery and grip unverified.")
    arc = Plane.XZ * CenterArc((0, zc), r_mid, 90 + half_mouth, 360 - 2 * half_mouth)
    section = Plane(arc @ 0, x_dir=(0, 1, 0), z_dir=arc % 0) * SlotOverall(P["ring_w"], P["lip_t"])
    ring = sweep(section, path=arc)
    # round the two lip tips: the only flat faces on the ring are its ends
    tips = ring.faces().filter_by(GeomType.PLANE).edges()
    ring = fillet(tips, P["tip_r"])

    # The upper lips are free above the loft. The real bond stress will depend on the tape and desk.
    neck_top = zc - r_in * P["cradle"]
    if not 0 < P["cradle"] < 1 or not 0 < P["pad_t"] < neck_top - 0.8:
        raise ValueError("End the neck below the channel centre and above the pad transition.")
    neck_l = 2 * (r_out**2 - (zc - neck_top) ** 2) ** 0.5  # chord of the ring at that height
    base = loft([
        Plane.XY * RectangleRounded(P["pad_l"], P["pad_w"], P["pad_corner_r"]),
        Plane.XY.offset(P["pad_t"]) * RectangleRounded(P["pad_l"] - 1, P["pad_w"] - 1, P["pad_corner_r"] - 0.5),
        Plane.XY.offset(P["pad_t"] + 0.8) * RectangleRounded(neck_l + 3, P["ring_w"], 2.5),
        Plane.XY.offset(neck_top) * RectangleRounded(neck_l, P["ring_w"] - 1.5, 2.0),
    ])
    # Cut into the ring wall to clear the channel through the full neck.
    base -= Pos(0, 0, zc) * Rot(90, 0, 0) * Cylinder(r_mid, 2 * max(P["pad_w"], P["ring_w"]))
    return base + ring
