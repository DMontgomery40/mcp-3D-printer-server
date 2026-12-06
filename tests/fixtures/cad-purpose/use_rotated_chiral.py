"""P3-2 control: the exact same chiral part properly rotated and moved in use() passes the shape check."""
from build123d import Box, Compound, Pos, Rot
P = {}
PURPOSE = {"for": "a desktop stand for a small meter", "modelled_on": "a desktop meter stand",
           "holds": [{"body": "meter", "mass_g": 80}], "mounts": [{"body": "desk", "by": "rests"}]}
def _chiral():
    base = Pos(0, 0, 4) * Box(60, 40, 8)
    back = Pos(18, 14, 18) * Box(24, 12, 20)
    lug = Pos(-22, -12, 14) * Box(16, 16, 12)
    return base + back + lug
def build():
    return _chiral()
def use():
    part = Pos(10, 5, 0) * Rot(0, 0, 125) * _chiral(); part.label = "stand"
    # Sit squarely on top of the highest feature (z=28) so no overlap and press pushes straight down into the desk.
    meter = Pos(10, 5, 34) * Box(40, 30, 12); meter.label = "held:meter"
    desk = Pos(0, 0, -10) * Box(300, 300, 20); desk.label = "world:desk"
    return Compound(children=[part, meter, desk])
