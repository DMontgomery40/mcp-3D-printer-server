"""A round bar held only by what is round it: blocks bored for it, each taped to a wall by a plate of its own, with
P["air"] mm all round. P["bar_x"] is its middle along its axis, P["length"] its length and P["slope"] how far the axis
dips to the right, in degrees. P["design"]: "rings" (two blocks 80 mm apart), "blind" (the right one's bore is closed and
the bar ends against it) or "sleeve" (a tube in one block's bore and over a rod on the other block, with P["inner"] mm
of air round the rod). P["strap"] ties the blocks together with a printed strap across their fronts."""
from math import cos, radians, tan
from build123d import Box, Compound, Cylinder, Pos, Rot
P = {"design": "rings", "air": 0.3, "inner": 0.4, "length": 120.0, "bar_x": 0.0, "slope": 0.0, "strap": False}
PURPOSE = {"for": "a roller kept ready on a wall", "modelled_on": "a paper roll spindle",
           "holds": [{"body": "bar", "mass_g": 60}], "mounts": [{"body": "wall", "by": "tape"}]}
R = 10.0
def along(s, r, length):
    """A cylinder on the bar's axis, its middle s from the axis's own."""
    return Pos(0, 30, 0) * Rot(0, P["slope"], 0) * Pos(s, 0, 0) * Rot(0, 90, 0) * Cylinder(r, length)
def block(x, wide=16.0):
    z = -x * tan(radians(P["slope"]))
    return Pos(x, 4, z) * Box(40, 8, 40) + Pos(x, 27, z) * Box(wide, 40, 60)
def end():
    return 40 / cos(radians(P["slope"]))
def design():
    hole = R + P["air"]
    if P["design"] == "sleeve":
        out = {"Left block": block(0, 40) - along(0, hole, 200), "Right block": block(80) + along(20, 7 - P["inner"], 110)}
    else:
        closed = P["design"] == "blind"
        out = {"Left block": block(-40) - along(0, hole, 400), "Right block": block(40) - along(end() - 200 if closed else 0, hole, 400)}
    if P["strap"]:
        out["Strap"] = Pos(20, 49, 0) * Box(180, 4, 20)
    return out
def bar():
    if P["design"] == "sleeve":
        return along(0, R, 60) - along(0, 7, 80)
    return along(end() - P["length"] / 2 if P["design"] == "blind" else P["bar_x"], R, P["length"])
def build():
    project = project_3mf()
    for i, (name, piece) in enumerate(design().items()):
        project.add_part(Pos(0, 200 * i, 0) * piece, name=name, filament=1)
    return project
def use():
    held = bar(); held.label = "held:bar"
    wall = Pos(0, -10, 0) * Box(600, 20, 400); wall.label = "world:wall"
    return Compound(children=[*design().values(), held, wall])
