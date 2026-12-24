"""Two wall brackets, each a 3MF object of its own with a 40 x 40 mm taped plate, under an 800 g drill 60 mm out.
P["apart"] is the distance between their centres in use(): 44 side by side, 2 in one another, 39.7 pressed together,
200 for one that holds nothing. P["drill_x"] moves the drill, so that at 40 one bracket holds it and the other only lies
beside it, P["side"] puts the right one where its arm only touches the drill's side, P["sheet"] makes them 0.15 mm thin
against the wall, and P["above"] puts the right one that far over the drill. P["collar"] makes the left bracket ("one"),
or both, one over the other ("two"), a collar round the drill's sides with P["air"] mm of air, or hangs the drill under
the left one, a loose ring round it ("hung"). P["lip"] gives the bracket above a lip down the drill's side. P["jaws"]
puts a bracket against each side of the drill, or both against one ("one side"), and P["plate"] a bare taped plate that
far above the left bracket's own. P["low"] sets the right one that much lower, and P["wide"] is the drill's width. P["third"] adds a
bracket: one at the middle, and one 44 mm to each side of it that much lower. P["foot"] stands the drill on a foot that
thick and P["foot_wide"] wide at the middle, and P["lift"] raises it. P["edge"] rounds the long edges of the three arms by
that much, at 4 into round bars."""
from build123d import Axis, Box, Compound, Cylinder, Pos, Rot, fillet
P = {"apart": 44.0, "drill_x": 0.0, "side": False, "sheet": False, "above": 0.0, "collar": "", "air": 0.1, "lip": False,
     "jaws": "", "plate": -1.0, "low": 0.0, "wide": 60.0, "third": False, "foot": 0.0, "foot_wide": 16.0, "lift": 0.0, "edge": 0.0}
PURPOSE = {"for": "wall brackets that hold a drill", "modelled_on": "a pair of taped tool hooks",
           "holds": [{"body": "drill", "mass_g": 800}], "mounts": [{"body": "wall", "by": "tape"}]}
def bracket():
    return Pos(0, 0.075, 0) * Box(40, 0.15, 40) + Pos(0, 45, 0) * Box(8, 90, 8) if P["sheet"] else Pos(0, 4, 0) * Box(40, 8, 40) + Pos(0, 45, 0) * Box(8, 90, 8)
def rounded():
    arm = Pos(0, 45, 0) * Box(8, 90, 8)
    arm = fillet(arm.edges().filter_by(Axis.Y), P["edge"]) if P["edge"] < 4 else Pos(0, 45, 0) * Rot(90, 0, 0) * Cylinder(4, 90)
    return Pos(0, 4, 0) * Box(40, 8, 40) + arm
def ring():
    return Pos(0, 60, 0) * (Box(68, 58, 8) - Box(60 + 2 * P["air"], 50 + 2 * P["air"], 8))
def collar():
    return Pos(0, 4, 0) * Box(40, 8, 40) + Pos(0, 20, 0) * Box(20, 24, 8) + ring()
def shelf():
    return rounded() if P["edge"] else bracket()
def pair():
    if P["plate"] >= 0:
        return bracket(), Pos(0, 4, 0) * Box(40, 8, 40)
    if P["collar"] == "hung":
        return bracket(), ring()
    right = collar() if P["collar"] == "two" else bracket()
    if P["lip"]:
        right += Pos(17, 60, 0) * Box(34, 20, 8) + Pos(32.1, 60, -5) * Box(4, 20, 12)
    return collar() if P["collar"] else shelf(), shelf() if P["third"] else right
def build():
    project = project_3mf()
    apart = 50 if P["third"] else 40            # three plates 40 mm wide, clear of each other: touching, they print as one
    for x, name, piece in zip((-apart, apart), ("Left bracket", "Right bracket"), pair()):
        project.add_part(Pos(x, 0, 0) * piece, name=name, filament=1)
    if P["third"]:
        project.add_part(shelf(), name="Third bracket", filament=1)
    return project
def use():
    far = P["apart"] > 100
    x = P["apart"] / 2
    left, right = Pos(0 if far else -x, 0, 0) * bracket(), Pos(2 * x if far else x, 0, -P["low"]) * bracket()
    if P["side"]:
        left, right = bracket(), Pos(34, 0, 44) * bracket()
    if P["above"]:
        left, right = bracket(), Pos(0, 0, 88 + P["above"]) * bracket()
    if P["collar"] == "hung":
        left, right = Pos(0, 0, 88 + P["above"]) * bracket(), Pos(0, 0, 44) * ring()
    elif P["collar"]:
        low, beside = (24 if P["collar"] == "two" else 44), 34 if P["side"] else 0
        high = 64 if P["collar"] == "two" else 85 if P["side"] else 88 + P["above"]
        left, right = Pos(0, 0, low) * pair()[0], Pos(beside, 0, high) * pair()[1]
    if P["jaws"]:
        left, right = [Pos(x, 0, z) * bracket() for x, z in (((34, 24), (34, 65)) if P["jaws"] == "one side" else ((-34, 44), (34, 44)))]
    if P["plate"] >= 0:
        left, right = [Pos(0, 0, z) * piece for z, piece in zip((0, 40 + P["plate"]), pair())]
    drill = Pos(P["drill_x"], 60, 44 + P["foot"] + P["lift"]) * Box(P["wide"], 50, 80)
    if P["foot"]:
        drill += Pos(0, 60, 4 + P["foot"] / 2 + P["lift"]) * Box(P["foot_wide"], 50, P["foot"])
    drill.label = "held:drill"
    wall = Pos(0, -10, 0) * Box(600, 20, 400); wall.label = "world:wall"
    if P["third"]:
        three = Compound(children=[shelf(), Pos(44, 0, -P["low"]) * shelf(), Pos(-44, 0, -P["low"]) * shelf(), drill, wall])
        return three
    return Compound(children=[left, right, drill, wall])
