"""Stick-on desk-edge cable holder (five sprung slots in one small rail)
Use for: keeping several charging cables (USB-C, Lightning, earphone leads) side by side at a desk edge, bedside or shelf so the plugs do not fall behind; any multi-slot stick-on cable organiser
Pattern: a comb drawn in the plane its arms bend in: per slot, two tapered spring arms with round beads over a cradled seat, patterned along a base with rounded end blocks; extruded to the rail's depth and its outline chamfered
Modelled on: Orico CBS5 5-slot self-adhesive silicone desk cable holder (https://www.scom.hu/ORICO-CBS5-GY-Cable-Organizer-Grey)
Published sizes used: 96 x 20 x 12 mm = the bought holder's length, depth and height, for cables under 5 mm (retailer listing, URL above); this rigid one is shorter because its slots sit closer, and the slot sizes are design choices
Concept: A compact rail taped to a desktop. Each cable spreads two tapered arms as it passes the rounded beads. The seat has a nominal sliding allowance. Check that the actual plug is wider than the seat and that a cable cannot pull out under service loads. Print the comb outline on the bed to put bending in the layer plane. Check the line widths near the beads and leave space beside each arm for opening. The example estimates insertion strain for the largest cable and evaluates the taped base with the installed reference cables.
What makes this good: The same dimensions drive the taper, mouth and insertion calculation. Insert one cable at a time. Adjacent beads need twice the travel for simultaneous insertion. The tape load is a separate check.
"""
from build123d import *

P = {
    "slots": 5,
    "cable_d": 4.0,       # installed reference cable, separate from insertion at cable_max
    "cable_max": 5.0,     # thickest cable it takes
    "seat_clear": 0.4,    # seat is this much bigger than cable_max as a nominal sliding allowance
    "mouth": 3.2,         # gap between the beads; measure the minimum retained diameter
    "arm_tip_t": 1.26,    # arm thickness under the bead: 3 lines of 0.42
    "arm_root_t": 1.7,    # arm thickness at the base: the taper spreads the bending along the arm
    "pitch": 10.6,        # slot to slot
    "base_t": 3.0,        # base under the seats (the taped strip)
    "cradle": 1.0,        # the seat is sunk this far into the base
    "height": 16.0,       # underside to the top of the beads; taller means longer, easier arms
    "depth": 16.0,        # along the cable = height off the bed as printed; room for 12.7 mm tape
    "end_w": 7.0,         # solid block at each end
    "relief": 1.4,        # gap between the outer arms and the end blocks
    "edge": 0.3,          # 45 degree chamfer round both faces: leaves ~0.66 mm flat bed contact under the 1.26 mm tips
}

# What it is for, as data: cad_run compiles it into requirements and evaluates them on use() below.
PURPOSE = {
    "for": "an organizer that parks charging cables at the edge of my desk so the plugs don't fall behind it",
    "modelled_on": "Orico CBS5 5-slot self-adhesive desk cable holder",
    "holds": [{"body": "cables", "mass_g": {"$param":"slots", "scale":8}}],  # assume 8 g per modelled 200 mm end
    "mounts": [{"body": "desk", "by": "tape"}],
    "material": "PETG",
}


def opening_strain(length, base, tip, travel):
    """Linear tapered beam, horizontal force at bead centre, straight neutral line.

    u is distance from the bead divided by free length. For t(u) linear,
    deflection is proportional to the integral of u²/t³. Peak surface
    strain occurs at the maximum of u/t², possibly away from the root.
    """
    if min(length, base, tip) <= 0 or travel < 0:
        raise ValueError("Check free length, taper and insertion travel.")
    slope = base - tip
    u_peak = min(1., tip / slope) if slope > 0 else 1.
    peak = u_peak / (tip + slope*u_peak)**2
    # Composite Simpson integration also covers the untapered limit.
    def term(i):
        u = i / 128
        return u*u / (tip + slope*u)**3
    integral = (term(0) + term(128) + sum((4 if i % 2 else 2)*term(i) for i in range(1,128))) / (3*128)
    return travel * peak / (2 * length**2 * integral)


def build():
    if type(P["slots"]) is not int or P["slots"] < 1 or not 0 < P["mouth"] < P["cable_d"] <= P["cable_max"]:
        raise ValueError("Give a positive slot count and a cable diameter above the mouth and at most cable_max.")
    seat_r = (P["cable_max"] + P["seat_clear"]) / 2
    h, tip, root_t = P["height"], P["arm_tip_t"], P["arm_root_t"]
    bead_r = (seat_r + tip - P["mouth"] / 2) / 2            # the bead spans from the mouth to the arm's outer face
    seat_y = P["base_t"] + seat_r - P["cradle"]             # seat centre
    half = (P["slots"] - 1) * P["pitch"] / 2 + seat_r + root_t + P["relief"] + P["end_w"]

    # One-sided bead travel is a necessary geometric check, even before bending.
    travel = (P["cable_max"] - P["mouth"]) / 2
    if seat_r <= 0 or bead_r <= 0 or P["cradle"] >= P["base_t"] or P["seat_clear"] < 0:
        raise ValueError("The cable seat, bead and remaining base must have positive dimensions.")
    if P["relief"] + root_t - tip <= travel:
        raise ValueError("The outer bead would hit its end block. Increase relief or reduce travel.")
    if P["slots"] > 1 and P["pitch"] - 2 * (seat_r + tip) <= travel:
        raise ValueError("The opening bead would hit its neighbour. Increase the slot pitch.")

    comb = Pos(0, P["base_t"] / 2) * Rectangle(2 * half, P["base_t"])
    for side in (-1, 1):                                    # end blocks, outer corners rounded
        block = Pos(side * (half - P["end_w"] / 2), h / 2) * Rectangle(P["end_w"], h)
        comb += fillet(block.vertices().sort_by(Axis.X)[2 if side > 0 else 0:][:2], P["end_w"] * 0.45)
    for i in range(P["slots"]):
        x = (i - (P["slots"] - 1) / 2) * P["pitch"]
        for side in (-1, 1):                                # one tapered arm and its bead; the inner face is straight
            pts = [(side * seat_r, 0), (side * (seat_r + root_t), 0), (side * (seat_r + tip), h - bead_r), (side * seat_r, h - bead_r)]
            arm = Polygon(*pts[::side], align=None)         # anticlockwise on both sides, so every face extrudes up
            comb += Pos(x, 0) * (arm + Pos(side * (P["mouth"] / 2 + bead_r), h - bead_r) * Circle(bead_r))
        comb -= Pos(x, seat_y) * Circle(seat_r)             # the cradle in the base

    # the spring, worked out: each arm is a cantilever from the base to its bead, pushed out by half of (cable - mouth)
    arm_len = h - bead_r - P["base_t"]
    t_base = root_t - (root_t - tip) * P["base_t"] / (h - bead_r)
    strain = opening_strain(arm_len, t_base, tip, travel)
    print(f"Estimated peak arm strain for the thickest cable: {100 * strain:.2f} % "
          "(linear tapered strip). This omits bead, chamfer and root effects. "
          "Check free travel, plug size, recovery and retention separately.")

    rail = extrude(comb, P["depth"])
    return chamfer(rail.edges().group_by(Axis.Z)[0] + rail.edges().group_by(Axis.Z)[-1], P["edge"])


def use():
    """As used: the taped base on the desk top (Z = 0), the last 200 mm of a reference cable lying in each seat. cad_run computes the tape's
    load from this, so the rail's size is checked against what it carries, not asserted."""
    radius = P["cable_d"] / 2
    rail = Rot(90, 0, 0) * build()                           # the comb's up (Y) becomes Z; its depth runs along -Y
    rail.label = "rail"
    z = P["base_t"] - P["cradle"] + radius
    cables = Compound([Pos((i - (P["slots"] - 1) / 2) * P["pitch"], -P["depth"] / 2, z) * (Rot(90, 0, 0) * Cylinder(radius, 200))
                       for i in range(P["slots"])])
    cables.label = "held:cables"
    desk = Pos(0, -P["depth"] / 2, -10) * Box(300, 200, 20)
    desk.label = "world:desk"
    return Compound(children=[rail, cables, desk])
