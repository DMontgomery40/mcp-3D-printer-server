"""Two wall brackets, each a 3MF object of its own with a 40 x 40 mm taped plate, under an 800 g drill 60 mm out.
P["apart"] is the distance between their centres in use(): 44 side by side, 2 in one another, 39.7 pressed together,
200 for one that holds nothing. P["drill_x"] moves the drill, so that at 40 one bracket holds it and the other only lies
beside it, P["side"] puts the right one where its arm only touches the drill's side, and P["sheet"] makes them 0.15 mm thin against the wall."""
from build123d import Box, Compound, Pos
P = {"apart": 44.0, "drill_x": 0.0, "side": False, "sheet": False, "above": 0.0}
PURPOSE = {"for": "wall brackets that hold a drill", "modelled_on": "a pair of taped tool hooks",
           "holds": [{"body": "drill", "mass_g": 800}], "mounts": [{"body": "wall", "by": "tape"}]}
def bracket():
    return Pos(0, 0.075, 0) * Box(40, 0.15, 40) + Pos(0, 45, 0) * Box(8, 90, 8) if P["sheet"] else Pos(0, 4, 0) * Box(40, 8, 40) + Pos(0, 45, 0) * Box(8, 90, 8)
def build():
    project = project_3mf()
    for x, name in ((-40, "Left bracket"), (40, "Right bracket")):
        project.add_part(Pos(x, 0, 0) * bracket(), name=name, filament=1)
    return project
def use():
    far = P["apart"] > 100
    x = P["apart"] / 2
    left, right = Pos(0 if far else -x, 0, 0) * bracket(), Pos(2 * x if far else x, 0, 0) * bracket()
    if P["side"]:
        left, right = bracket(), Pos(34, 0, 44) * bracket()
    if P["above"]:
        left, right = bracket(), Pos(0, 0, 88 + P["above"]) * bracket()
    drill = Pos(P["drill_x"], 60, 44) * Box(60, 50, 80); drill.label = "held:drill"
    wall = Pos(0, -10, 0) * Box(600, 20, 400); wall.label = "world:wall"
    return Compound(children=[left, right, drill, wall])
