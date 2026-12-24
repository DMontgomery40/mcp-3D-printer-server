"""3MF objects joined by nothing printed in one piece, taped to a desk, with a bought body, held:core, between them or on
them. P["design"]: "slide" (a steel rod through two blocks 2 mm apart), "mast" (a collar clamped round an upright rod),
"lid" (on a jar), "ball" (a ball stud in a socket split in two, clamped by screws that use() does not show).
P["wrong"]: "short" (the rod ends before the slide), "loose" (0.4 mm of air round the rod), "beside" (the lid only
leans on the jar), "dropped" (the lower half of the socket hangs 6 mm under the ball). P["as"]: what use() calls the
core, "held" or "hardware"."""
from build123d import Box, Compound, Cylinder, Pos, Rot, Sphere
P = {"design": "slide", "wrong": "", "as": "held"}
PURPOSE = {"for": "a desk stand with a moving piece", "modelled_on": "a small vice on a guide rod",
           "holds": [{"body": "core", "mass_g": 17}], "mounts": [{"body": "desk", "by": "tape"}]}
def design():
    """The printed pieces and the core, in use."""
    kind, wrong = P["design"], P["wrong"]
    rod = lambda r, length: Cylinder(r, length)
    if kind == "slide":
        along = lambda x, body: Pos(x, 0, 12) * Rot(0, 90, 0) * body
        blocks = [Pos(x, 0, z) * Box(38, 40, h) - along(0, rod(3.1, 200)) for x, z, h in ((-20, 10, 20), (20, 12, 16))]
        return blocks, along(-19 if wrong else 0, rod(3, 38 if wrong else 78))
    base = Pos(0, 0, 5) * Box(60, 60, 10)
    if kind == "mast":
        return [base - Pos(0, 0, 45) * rod(3, 80), Pos(0, 0, 60) * (Box(20, 20, 10) - rod(3.4 if wrong else 3, 20))], Pos(0, 0, 45) * rod(3, 80)
    if kind == "ball":
        stud = base + Pos(0, 0, 20) * rod(4.7, 20) + Pos(0, 0, 35) * Sphere(8.5)
        half = lambda z: Pos(0, 0, 35 + z) * Box(36, 30, 10) - Pos(0, 0, 35) * Sphere(8.5) - Pos(0, 0, 20) * rod(6, 30)
        return [stud, half(6), Pos(0, 0, -6 if wrong else 0) * half(-6)], Pos(0, 0, 61) * rod(12, 30)
    return [base, (Pos(23.9, 0, 20) if wrong else Pos(0, 0, 41.5)) * Cylinder(12, 3)], Pos(0, 0, 25) * rod(12, 30)
def build():
    project = project_3mf()
    for i, piece in enumerate(design()[0]):
        project.add_part(Pos(150 * i, 0, 0) * piece, name=("Base", "Carried piece", "Lower half")[i], filament=1)
    return project
def use():
    pieces, core = design(); core.label = P["as"] + ":core"
    desk = Pos(0, 0, -10) * Box(300, 300, 20); desk.label = "world:desk"
    return Compound(children=[*pieces, core, desk])
