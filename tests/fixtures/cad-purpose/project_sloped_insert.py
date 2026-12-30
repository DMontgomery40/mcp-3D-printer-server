"""Orient the bore independently of the mounted block. A cap exercises
dependent support and an offset exercises one-sided near contacts."""
from build123d import Box, Compound, Cone, Cylinder, Pos, Rot

P = {"yaw": 301.83, "slope": 43.47, "roll": 47.01, "open": False,
     "radius": 4.1, "offset": 0, "point": False, "cap": False}
PURPOSE = {"for": "a replaceable insert", "modelled_on": "a die holder", "holds": [],
           "mounts": [{"body": "wall", "by": "tape"}]}


def members():
    holder = Pos(0, 2, 0) * Box(60, 4, 60) + Pos(0, 22, 0) * Box(56, 36, 56)
    pose = Pos(0, 22, 0) * Rot(0, 0, P["yaw"]) * Rot(0, P["slope"], 0) * Rot(0, 0, P["roll"])
    bottom = -60 if P["open"] else -7.2
    holder -= pose * Pos(0, 0, (60 + bottom) / 2) * Cylinder(P["radius"], 60 - bottom)
    foot = Cone(0, 4, 4) if P["point"] else Cylinder(4, 4)
    pin = Pos(0, 0, 1.5) * Cylinder(4, 9) + Pos(0, 0, -5) * foot
    pin = pose * Pos(P["offset"], 0, 0) * pin
    pieces = [holder, pin]
    if P["cap"]:
        pieces[0] -= Pos(0, 22, 20) * Box(24, 24, 30)
        pieces.append(Pos(0, 22, 8.05) * Box(12, 12, 4))
        pieces[-1].label = "Cap"
    pieces[0].label = "Die"
    pieces[1].label = "Pin"
    return pieces


def build():
    plan = project_3mf(materials=["PETG", "TPU"])
    for i, part in enumerate(members()):
        plan.add_part(Pos(i * 65, 0, 0) * part, name=part.label, filament=1 if i == 0 else 2)
    return plan


def use():
    wall = Pos(0, -5, 0) * Box(120, 10, 90)
    wall.label = "world:wall"
    return Compound(children=[*members(), wall])
