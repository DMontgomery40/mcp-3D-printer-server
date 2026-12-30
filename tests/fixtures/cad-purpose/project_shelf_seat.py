"""Compare a loose guide, a corner ledge and a broad level seat."""
from build123d import Box, Compound, Pos, Rot

P = {"seat": "chute", "angle": 0.0}
PURPOSE = {"for": "a loose slider", "modelled_on": "a positioning jig",
           "mounts": [{"body": "wall", "by": "tape"}]}


def members():
    base = Pos(0, 2, 0) * Box(60, 4, 60) + Pos(0, 16, 0) * Box(50, 24, 24)
    if P["seat"] == "sleeve":
        base -= Pos(0, 16, 0) * Box(60, 14.2, 14.2)
        slide = Pos(0, 16, 0) * Box(50, 14, 14)
        pose = Rot(0, P["angle"], 0)
        base, slide = pose * base, pose * slide
    elif P["seat"] == "chute":
        base -= Pos(-5, 16, -9) * Box(40, 12.2, 6)
        slide = Pos(-0.1, 16, -9.05) * Box(30, 12, 5.9)
        base, slide = Rot(0, 45, 0) * base, Rot(0, 45, 0) * slide
    else:
        corner = P["seat"] == "corner"
        base += Pos(9.45 if corner else 0, 28.55 if corner else 38, -1) * (
            Box(1.1, 1.1, 2) if corner else Box(24, 20, 2))
        slide = Pos(0, 38.1, 5) * Box(20, 20, 10)
    base.label, slide.label = "Bed", "Slide"
    return base, slide


def build():
    project = project_3mf(materials=["PETG", "PLA"])
    for i, part in enumerate(members()):
        project.add_part(Pos(i * 82, 0, 0) * part, name=part.label, filament=i + 1)
    return project


def use():
    wall = Pos(0, -5, 0) * Box(140, 10, 140)
    wall.label = "world:wall"
    return Compound(children=[*members(), wall])
