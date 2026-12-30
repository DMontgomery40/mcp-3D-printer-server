"""Broad but shallow underside pocket and optional retaining rim."""
from build123d import Box, Compound, Pos, Rot

P = {"angle": 20.0, "rim": False}
PURPOSE = {"for": "a replaceable index plaque", "modelled_on": "a wall-mounted label carrier",
           "mounts": [{"body": "wall", "by": "tape"}]}


def members():
    panel = Pos(0, 2, 0) * Box(40, 4, 32) + Pos(0, 16, 0) * Box(30, 24, 16)
    # The plug can leave through the underside, except when a rim holds its edge.
    opening = 18 if P["rim"] else 20.2
    panel -= Pos(0, 16, -4.9) * Box(20.2, 14.2, 4.2)
    panel -= Pos(0, 16, -7.6) * Box(opening, 14.2, 1.6)
    plaque = Pos(0, 16, -4.9) * Box(20, 14, 4)
    pose = Rot(0, P["angle"], 0)
    panel, plaque = pose * panel, pose * plaque
    panel.label = "Carrier"
    plaque.label = "Plaque"
    return panel, plaque


def build():
    plan = project_3mf(materials=["PETG", "TPU"])
    for i, part in enumerate(members()):
        plan.add_part(Pos(i * 58, 0, 0) * part, name=part.label, filament=i + 1)
    return plan


def use():
    wall = Pos(0, -5, 0) * Box(120, 10, 90)
    wall.label = "world:wall"
    return Compound(children=[*members(), wall])
