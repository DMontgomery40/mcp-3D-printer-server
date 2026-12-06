"""P3-3: a two-bracket design (left + right chiral pair) printed 40 mm apart and placed 70 mm apart in use() passes."""
from build123d import Box, Compound, Plane, Pos, mirror
P = {}
PURPOSE = {"for": "a pair of desktop stands to support a bar", "modelled_on": "pair of bookend-style stands",
           "holds": [{"body": "bar", "mass_g": 120}], "mounts": [{"body": "desk", "by": "rests"}]}
def _left():
    base = Pos(0, 0, 4) * Box(26, 44, 8)
    back = Pos(6, 16, 16) * Box(14, 12, 16)
    lug = Pos(-7, -14, 12) * Box(12, 12, 8)
    return base + back + lug
def _right():
    return mirror(_left(), Plane.YZ)
def build():
    # Printed 40 mm centre-to-centre.
    return Compound(children=[Pos(-20, 0, 0) * _left(), Pos(20, 0, 0) * _right()])
def use():
    # Placed 70 mm centre-to-centre on the desk; flat bar rests on top (z=24) so press pushes straight down.
    left = Pos(-35, 0, 0) * _left(); left.label = "left_stand"
    right = Pos(35, 0, 0) * _right(); right.label = "right_stand"
    bar = Pos(0, 16, 30) * Box(90, 30, 12); bar.label = "held:bar"
    desk = Pos(0, 0, -10) * Box(300, 300, 20); desk.label = "world:desk"
    return Compound(children=[left, right, bar, desk])
