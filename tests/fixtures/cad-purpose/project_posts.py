"""Two posts on a desk with a weight between them that nothing bears: it has 0.3 mm of air to a side of each. P["arm"] is
how far the left post reaches away from the weight and P["foot"] how long its foot is: at 160 on a foot of 40 only the
weight would keep it from tipping, and at 20 the weight tips it. P["lid"] lays a printed lid on the weight."""
from build123d import Box, Compound, Pos
P = {"arm": 160.0, "foot": 40.0, "lid": False}
PURPOSE = {"for": "a pair of posts that steady a weight on a desk", "modelled_on": "a pair of bookends",
           "holds": [{"body": "weight", "mass_g": 200}], "mounts": [{"body": "desk", "by": "rests"}]}
def left():
    """Its foot, its column and its arm, all ending at x = 20."""
    return Pos(20 - P["foot"] / 2, 0, 3) * Box(P["foot"], 60, 6) + Pos(15, 0, 36) * Box(10, 60, 60) + Pos(20 - P["arm"] / 2, 0, 71) * Box(P["arm"], 60, 10)
def design():
    lid = [("Lid", Pos(40, 0, 78) * Box(30, 50, 4))] if P["lid"] else []
    return [("Left post", left()), ("Right post", Pos(110, 0, 38) * Box(100, 60, 76))] + lid
def build():
    project = project_3mf()
    for name, piece in design():
        project.add_part(piece, name=name, filament=1)
    return project
def use():
    weight = Pos(40, 0, 66) * Box(39.4, 60, 20); weight.label = "held:weight"
    desk = Pos(0, 0, -10) * Box(800, 400, 20); desk.label = "world:desk"
    return Compound(children=[piece for _, piece in design()] + [weight, desk])
