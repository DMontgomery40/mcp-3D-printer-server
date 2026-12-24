"""A block taped along a broad curved dash, 500 mm in radius: its back follows the dash, so all 80 x 60 mm of it is on."""
import math
from build123d import Box, Compound, Cylinder, Pos, Rot
P = {}
PURPOSE = {"for": "a block that holds a 300 g speaker on my dash", "modelled_on": "a taped speaker mount",
           "holds": [{"body": "speaker", "mass_g": 300}], "mounts": [{"body": "dash", "by": "tape"}]}
R, W, L = 500.0, 80.0, 60.0
def dash():
    return Pos(0, 0, -R) * (Rot(90, 0, 0) * Cylinder(R, 300)) & Pos(0, 0, -20) * Box(260, 300, 60)
def build():
    return Pos(0, 0, 5) * Box(W, L, 20) - Pos(0, 0, -R) * (Rot(90, 0, 0) * Cylinder(R, 300))
def use():
    turn = Pos(0, 0, -R) * Rot(0, 1.3, 0) * Pos(0, 0, R)        # a little round the curve, off the dash's own seams
    block = turn * build(); block.label = "block"
    speaker = turn * (Pos(0, 0, 45) * Box(60, 50, 60)); speaker.label = "held:speaker"
    d = dash(); d.label = "world:dash"
    return Compound(children=[block, speaker, d])
