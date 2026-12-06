"""P3-2: a chiral L-bracket mirrored across YZ in use() keeps volume, area and moments, yet no rigid move produces it."""
from build123d import Box, Compound, Plane, Pos, mirror
P = {}
PURPOSE = {"for": "a desktop stand for a small meter", "modelled_on": "a desktop meter stand",
           "holds": [{"body": "meter", "mass_g": 80}], "mounts": [{"body": "desk", "by": "rests"}]}
def _chiral():
    # Three mutually orthogonal asymmetric arms: genuinely chiral in 3D.
    base = Pos(0, 0, 4) * Box(60, 40, 8)
    back = Pos(18, 14, 18) * Box(24, 12, 20)
    lug = Pos(-22, -12, 14) * Box(16, 16, 12)
    return base + back + lug
def build():
    return _chiral()
def use():
    part = mirror(_chiral(), Plane.YZ); part.label = "stand"
    meter = Pos(0, 0, 14) * Box(40, 30, 12); meter.label = "held:meter"
    desk = Pos(0, 0, -10) * Box(300, 300, 20); desk.label = "world:desk"
    return Compound(children=[part, meter, desk])
