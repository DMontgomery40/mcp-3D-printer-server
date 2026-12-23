"""A two-material 3MF stand: a rigid base with a thin grip pad flush in its underside (one object, printed as one
piece) and a stop printed on its own beside it. use() turns the base on the desk and sets the stop and a tin on it."""
from build123d import Box, Compound, Cylinder, Location, Pos
P = {"case": "parts"}
PURPOSE = {
    "for": "a two-material stand that keeps a tin of screws at hand on a desk",
    "modelled_on": "a weighted desk caddy with a rubber foot",
    "holds": [{"body": "tin", "mass_g": 300}],
    "mounts": [{"body": "desk", "by": "rests"}],
    "material": "PETG",
}
PAD = Box(60, 40, 0.2) + Pos(35, 0, 0) * Cylinder(8, 0.2)       # 0.7% of the base: less than any shape tolerance
def pad():
    return Pos(0, 0, 0.1) * PAD
def base():
    return Pos(0, 0, 4) * Box(100, 80, 8) - pad()
def stop():
    return Pos(0, 0, 6) * Box(10, 60, 12)
def build():
    project = project_3mf()
    project.add_part(base(), name="Base", filament=1, object="Stand")
    project.add_part(pad(), name="Grip pad", filament=2, object="Stand")
    project.add_part(Pos(80, 0, 0) * stop(), name="Stop", filament=1)
    return project
def use():
    case = P["case"]
    if case == "raises":
        raise RuntimeError("no pose")
    if case == "project":
        return build()
    turn = Location((200, 50, 0), (0, 0, 30))
    slip = Pos(0, 6, 0) if case == "slipped" else Pos(0, 0, -20) if case == "apart" else Pos(0, 0, 0)
    parts = [base(), slip * pad()]
    if case == "fused":
        parts = [parts[0].fuse(parts[1])]
    if case == "no_pad":
        parts = parts[:1]
    if case != "no_stop":
        parts.append(Pos(-40, 0, 8) * stop())                   # another object, touching the base only in use
    tin = Pos(5, 0, (40 if case == "floating_tin" else 8) + 12.5) * Box(50, 50, 25)
    tin.label = "held:tin"
    desk = Pos(0, 0, -10) * Box(400, 400, 20)
    desk.label = "world:desk"
    children = [turn * s for s in parts + [tin] + ([] if case == "no_desk" else [desk])]
    for child, label in zip(children[len(parts):], ("held:tin", "world:desk")):
        child.label = label
    return Compound(children=children)
