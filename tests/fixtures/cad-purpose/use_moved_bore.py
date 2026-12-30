"""A mounting hole shifted relative to the plate edges in the installed view."""
from build123d import Box, Compound, Cylinder, Pos, Rot
P = {"offset": 2.0}
PURPOSE = {"for": "a portable work surface", "modelled_on": "a flat machinist's plate",
           "mounts": [{"body": "desk", "by": "rests"}]}

def plate(offset):
    return Pos(0, 0, 4) * (Box(100, 70, 8) - Pos(16 + offset, 0, 0) * Cylinder(3, 12))

def build():
    return plate(0)

def use():
    work = Rot(0, 0, 37) * plate(P["offset"])
    work.label = "work"
    desk = Pos(0, 0, -10) * Box(400, 400, 20)
    desk.label = "world:desk"
    return Compound(children=[work, desk])
