"""A soft nib in a rigid, wall-mounted socket. Closing the bore under
the tapered point adds a genuine stop without adding a flat bearing."""
from build123d import Box, Compound, Cone, Cylinder, Pos, Rot

P = {"open_bore": False, "play": 0.2, "angle": 0.0}
PURPOSE = {"for": "a push-in rubber bumper", "modelled_on": "a captive tipped plunger",
           "mounts": [{"body": "wall", "by": "tape"}]}


def members():
    shell = Pos(0, 2, 0) * Box(30, 4, 32) + Pos(0, 11, 0) * Box(18, 16, 20)
    depth = 12 if P["open_bore"] else 7 + P["play"]
    shell -= Pos(0, 11, (6.2 - depth) / 2) * Cylinder(4.10, 6.2 + depth)
    shell -= Pos(0, 11, 9) * Cylinder(3.2, 6)
    nib = Pos(0, 11, 1.5) * Cylinder(4, 9) + Pos(0, 11, -5) * Cone(0, 4, 4)
    pose = Rot(0, P["angle"], 0)
    shell, nib = pose * shell, pose * nib
    shell.label = "Cup"
    nib.label = "Buffer"
    return shell, nib


def build():
    p = project_3mf(materials=["ASA", "TPU"])
    for i, part in enumerate(members()):
        p.add_part(Pos(i * 42, 0, 0) * part, name=part.label, filament=i + 1)
    return p


def use():
    wall = Pos(0, -5, 0) * Box(120, 10, 90)
    wall.label = "world:wall"
    return Compound(children=[*members(), wall])
