"""Two held tins made from one shape object: STEP gives every copy of a shape one name, and each has to keep its own."""
from build123d import Box, Compound, Pos
P = {}
PURPOSE = {"for": "a tray that holds two tins", "modelled_on": "a desk tray",
           "holds": [{"body": "left", "mass_g": 100}, {"body": "right", "mass_g": 100}], "mounts": [{"body": "desk", "by": "rests"}]}
def build():
    return Pos(0, 0, 4) * Box(100, 60, 8)
def use():
    tin = Box(30, 30, 20)
    left, right = Pos(-25, 0, 18) * tin, Pos(25, 0, 18) * tin; left.label, right.label = "held:left", "held:right"
    desk = Pos(0, 0, -10) * Box(300, 300, 20); desk.label = "world:desk"
    return Compound(children=[build(), left, right, desk])
