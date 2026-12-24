"""A rest for a tin, one 3MF object of two materials with nothing let into it: its insert is a strip along one end or a layer
under all of it. A boss tells every side of it from the others, so that no turn makes one end of the other. use() shows it cut
straight across at P["cuts"], along x for the strip and up z for the layer; split cuts the first slice in two as well, and plug
shows a round plug let into it, as an insert would be. one prints all of it in one filament."""
from build123d import Box, Compound, Cylinder, Location, Pos
P = {"insert": "strip", "cuts": "20", "split": False, "plug": False, "one": False}
PURPOSE = {"for": "a two-material rest for a tin on a desk", "modelled_on": "a weighted desk caddy", "holds": [{"body": "tin", "mass_g": 300}],
           "mounts": [{"body": "desk", "by": "rests"}], "material": "PETG"}
REST = Pos(0, 0, 4) * Box(100, 80, 8) + Pos(-20, 25, 10) * Box(12, 9, 4)
def slices(*cuts):
    ends = [-99, *cuts, 99]
    along = (lambda lo, hi: Pos((lo + hi) / 2, 0, 0) * Box(hi - lo, 200, 200)) if P["insert"] == "strip" else (lambda lo, hi: Pos(0, 0, (lo + hi) / 2) * Box(200, 200, hi - lo))
    return [REST & along(lo, hi) for lo, hi in zip(ends, ends[1:])]
def build():
    project = project_3mf()
    for k, part in enumerate(slices(40) if P["insert"] == "strip" else slices(2)[::-1], 1):
        project.add_part(part, name=f"Part {k}", filament=1 if P["one"] else k, object="Rest")
    return project
def use():
    shown = slices(*map(float, P["cuts"].split()))
    if P["split"]:
        shown[:1] = [shown[0] & (Pos(0, y, 0) * Box(200, 100, 200)) for y in (-47, 53)]
    if P["plug"]:
        hole = Pos(-30, -20, 0) * Cylinder(5, 99)
        shown[:1] = [shown[0] - hole, shown[0] & hole]
    tin, desk = Pos(10, -5, 20.5) * Box(40, 40, 25), Pos(0, 0, -10) * Box(400, 400, 20)
    children = [Location((20, 5, 0), (0, 0, 30)) * s for s in shown + [tin, desk]]
    children[-2].label, children[-1].label = "held:tin", "world:desk"
    return Compound(children=children)
