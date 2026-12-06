"""P3-1: a 56 x 56 mm face sunk 0.4 mm into the part plus a 4 x 4 mm post 6 mm deep averages 0.418 mm, yet penetrates 6 mm."""
from build123d import Box, Compound, Pos
P = {}
PURPOSE = {"for": "a stand to hold a meter on my desk", "modelled_on": "a desktop meter stand",
           "holds": [{"body": "meter", "mass_g": 120}], "mounts": [{"body": "desk", "by": "rests"}]}
def build():
    return Pos(0, 0, 10) * Box(70, 70, 20)
def use():
    part = Pos(0, 0, 10) * Box(70, 70, 20); part.label = "stand"
    # Main body sits z=19.6..49.6 (0.4 mm into top of stand at z=20); post goes down to z=14 (6 mm into stand).
    meter = (Pos(0, 0, 34.6) * Box(56, 56, 30)) + (Pos(0, 0, 17.0) * Box(4, 4, 6.0))
    meter.label = "held:meter"
    desk = Pos(0, 0, -10) * Box(300, 300, 20); desk.label = "world:desk"
    return Compound(children=[part, meter, desk])
