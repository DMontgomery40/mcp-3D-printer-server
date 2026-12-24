"""One thing on a tray P["deep"] mm deep on a counter: a "roll" of paper towels lying along X (its section P["oval"] times
as high as it is wide), a "cube", a "cup" of 80 mm across and 85 high, or a "phone" standing on edge between two uprights, screen toward -Y. P["spin"] turns
the roll about its own axis, the cube and the cup about the vertical. P["shift"] makes one of the phone's uprights that much
thicker. P["screen"] shows a touch area: "top" of the roll, "front" or "back" of the phone, or a "block" that is no
plate."""
from math import cos, hypot, radians, sin
from build123d import Box, Circle, Compound, Cylinder, Ellipse, Pos, Rot, extrude
P = {"thing": "roll", "oval": 1.0, "spin": 0.0, "shift": 0.0, "screen": "", "deep": 150.0}
PURPOSE = {"for": "a tray that keeps a thing on my counter", "modelled_on": "a countertop tray", "user": [0, -500, 60],
           "holds": [{"body": "thing", "mass_g": 400}], "mounts": [{"body": "counter", "by": "rests"}]}
def pieces():
    tray = Pos(0, 0, 2) * Box(300, P["deep"], 4)
    if P["thing"] != "phone":
        return {"Foot": Pos(0, 0, 1) * Box(300, P["deep"], 2), "Tray": Pos(0, 0, 3) * Box(300, P["deep"], 2)}
    more = P["shift"]
    return {"Tray": tray + Pos(0, -7.5 - max(-more, 0) / 2, 19) * Box(20, 5 + max(-more, 0), 30) + Pos(0, 7.5 + max(more, 0) / 2, 19) * Box(20, 5 + max(more, 0), 30)}
def build():
    project = project_3mf()
    for i, (name, piece) in enumerate(pieces().items()):
        project.add_part(Pos(0, 200 * i, 0) * piece, name=name, filament=1)
    return project
def use():
    kind, screen = P["thing"], None
    if kind == "roll":
        high = 72.5 * P["oval"]
        section = (Circle(72.5) if P["oval"] == 1 else Ellipse(high, 72.5)) - Circle(20)
        thing = Rot(P["spin"], 0, 0) * (Rot(0, 90, 0) * (Pos(0, 0, -140) * extrude(section, 280)))
        turn = radians(P["spin"])
        thing = Pos(0, 0, 4 + hypot(72.5 * sin(turn), high * cos(turn))) * thing      # its lowest line on the tray
        screen = Pos(0, 0, 149.5) * Box(20, 4, 1)
    elif kind == "cube":
        thing = Pos(0, 0, 44) * Rot(0, 0, P["spin"]) * Box(80, 80, 80)
    elif kind == "cup":
        thing = Pos(0, 0, 46.5) * Rot(0, 0, P["spin"]) * (Cylinder(40, 85) - Pos(0, 0, 5) * Cylinder(37, 80))
    else:
        thing = Pos(0, 0, 84) * Box(75, 10, 160)
        screen = Pos(0, -5.25 if P["screen"] == "front" else 5.25, 84) * Box(70, 0.5, 150)
    if P["screen"] == "block":
        screen = Pos(0, 0, 154) * Box(20, 20, 20)
    thing.label = "held:thing"
    shown = [*pieces().values(), thing]
    if P["screen"]:
        screen.label = "screen:thing"; shown.append(screen)
    counter = Pos(0, 0, -10) * Box(900, 700, 20); counter.label = "world:counter"
    return Compound(children=shown + [counter])
