"""P3-3 + P3-2: build() exports [left, right] chiral brackets, but use() puts two left brackets — caught as mirrored."""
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
    return Compound(children=[Pos(-20, 0, 0) * _left(), Pos(20, 0, 0) * _right()])
def use():
    left1 = Pos(-35, 0, 0) * _left(); left1.label = "left_stand_1"
    left2 = Pos(35, 0, 0) * _left(); left2.label = "left_stand_2"
    bar = Pos(0, 16, 30) * Box(90, 30, 12); bar.label = "held:bar"
    desk = Pos(0, 0, -10) * Box(300, 300, 20); desk.label = "world:desk"
    return Compound(children=[left1, left2, bar, desk])
