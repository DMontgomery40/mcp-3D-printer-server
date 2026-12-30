"""Screw-on wall coat hook (single curved arm with a ball tip)
Use for: hanging a coat, bag, towel or keys on a wall or door; any screw-on hook with a curved arm
Pattern: loft elliptical sections placed along a spline (an arm that tapers), ball tip, fillet the arm into the back plate
Modelled on: classic cast single coat hook; screw is SPAX 4.0 mm flat countersunk (https://www.ahlsell.se/en/products/mounting/wood-screw/wood-screw-spax/71333788---traskruv-tft-spax-svart-4.0x25h-200fp-eta-120114)
Published sizes used: 4.0 mm = screw thread diameter, 8.0 mm = head diameter, 2.4 mm = head height (retailer listing for SPAX, URL above); plate and arm sizes are design choices (no hook maker publishes them)
Concept: A curved hook with a tapered arm and a rounded tip. The cantilever load produces bending at the root, withdrawal at the upper screw and compression at the bottom of the plate. Check the loop, root, fasteners and wall material for the actual load. The print pose puts one flank of the plate on the bed so the layers follow the arm. Plan supports under the suspended arm and check bed contact. Select the installed pose to measure its interfaces.
What makes this good: A tapered loft carries the curved arm into a filleted root. The rounded tip gives a loop a smooth surface to rest on.
"""
from build123d import *

P = {
    "pose": "plate",        # plate or installed
    "plate_w": 30.0,       # back plate width (X)
    "plate_h": 96.0,       # back plate height (Z)
    "plate_t": 6.0,        # back plate thickness (Y); leaves 3.6 mm under the screw head
    "plate_chamfer": 1.0,  # 45 degree chamfer on front plate edge (prints cleanly when flank rests on bed)
    "screw_d": 4.0,        # screw thread diameter (published)
    "screw_head_d": 8.0,   # screw head diameter (published)
    "screw_head_h": 2.4,   # screw head height (published); sets the countersink depth
    "screw_clear": 0.5,    # added to thread and head diameters so the screw drops in
    "screw_pitch": 68.0,   # distance between the two screws, one above and one below the arm
    "reach": 46.0,         # how far the tip stands off the plate face
    "dip": 9.0,            # how far the arm sags below its root before turning up (the coat sits here)
    "rise": 15.0,          # tip height above the root
    "root_w": 15.0,        # arm width (X) at the plate
    "root_h": 21.0,        # arm depth (Z) at the plate: deep where the bending is highest
    "tip_d": 10.0,         # arm diameter just under the ball
    "ball_d": 14.0,        # ball tip diameter
    "root_fillet": 4.0,    # blend of the arm into the plate
}


def build():
    t = P["plate_t"]
    # back plate: a slot outline (round ends) pulled off the wall, front edge chamfered at 45 degrees
    plate = extrude(Plane.XZ * SlotOverall(P["plate_h"], P["plate_w"], rotation=90), t)
    plate = chamfer(plate.edges().group_by(Axis.Y)[0], P["plate_chamfer"])

    # arm centreline in the YZ plane: leaves the plate square (so the root section stays
    # inside the plate), dips, then turns up to the tip
    spine = Spline(
        [(0, -1, 0), (0, -t - 0.5 * P["reach"], -P["dip"]), (0, -t - P["reach"], P["rise"])],
        tangents=[(0, -1, 0), (0, 0, 1)],
    )
    # ellipses square to the spine: deep and wide at the root, round at the tip
    sections = []
    for i in range(5):
        u = i / 4
        w = P["root_w"] + (P["tip_d"] - P["root_w"]) * u**0.6
        h = P["root_h"] + (P["tip_d"] - P["root_h"]) * u**0.6
        sections.append(Plane(spine @ u, x_dir=(1, 0, 0), z_dir=spine % u) * Ellipse(w / 2, h / 2))
    # ball tip; trimming 0.05 mm off the sphere's poles keeps the exported mesh watertight
    ball = Sphere(P["ball_d"] / 2) & Box(P["ball_d"], P["ball_d"], P["ball_d"] - 0.1)
    arm = loft(sections) + Pos(spine @ 1) * ball

    body = plate + arm
    # the seam where the arm meets the plate face is the only spline edge on that face
    seam = body.edges().filter_by_position(Axis.Y, -t - 0.01, -t + 0.01).filter_by(GeomType.BSPLINE)
    body = fillet(seam, P["root_fillet"])

    # nominal countersinks at the front face. Check the actual head angle and bearing contact.
    hole_r = (P["screw_d"] + P["screw_clear"]) / 2
    head_r = (P["screw_head_d"] + P["screw_clear"]) / 2
    screw = Cylinder(hole_r, 3 * t) + Cone(hole_r, head_r, P["screw_head_h"], align=(Align.CENTER, Align.CENTER, Align.MAX))
    for z in (P["screw_pitch"] / 2, -P["screw_pitch"] / 2):
        body -= Pos(0, -t, z) * Rot(90, 0, 0) * screw
    if P["pose"] == "installed":
        return body
    if P["pose"] != "plate":
        raise ValueError("Choose plate or installed.")
    side = Rot(0, -90, 0) * body
    return Pos(0, 0, -side.bounding_box().min.Z) * side
