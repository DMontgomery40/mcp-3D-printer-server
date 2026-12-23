"""A left and a right two-colour stand, mirror images with the same round badge let into each: two 3MF objects of two
parts, printed 40 mm apart. use() places them with a bar across both, their centres at -/+ P["centre"]: 35 apart, or 13,
where they touch. P["fused"] names the stands use() shows as one body each, P["no_badge"] those it shows without one."""
from build123d import Box, Compound, Cylinder, Plane, Pos, mirror
P = {"case": "", "centre": 35.0, "fused": "", "no_badge": ""}
PURPOSE = {"for": "a pair of desktop stands to support a bar", "modelled_on": "pair of bookend-style stands",
           "holds": [{"body": "bar", "mass_g": 120}], "mounts": [{"body": "desk", "by": "rests"}]}
BADGE = Pos(6, 16, 23.8) * Cylinder(4, 0.4)
def _left():
    base = Pos(0, 0, 4) * Box(26, 44, 8)
    back = Pos(6, 16, 16) * Box(14, 12, 16)
    lug = Pos(-7, -14, 12) * Box(12, 12, 8)
    return [base + back + lug - BADGE, BADGE]
def _right():
    return [mirror(s, Plane.YZ) for s in _left()]
def build():
    project = project_3mf()
    for x, name, parts in ((-20, "Left", _left()), (20, "Right", _right())):
        for part, what, filament in zip(parts, ("stand", "badge"), (1, 2)):
            project.add_part(Pos(x, 0, 0) * part, name=f"{name} {what}", filament=filament, object=name)
    return project
def use():
    shown = []
    for x, name, parts in ((-P["centre"], "left", _left()), (P["centre"], "right", _left() if P["case"] == "two_lefts" else _right())):
        if name in P["no_badge"]:
            parts = parts[:1]
        if name in P["fused"] and len(parts) > 1:
            parts = [parts[0].fuse(parts[1])]
        shown += [Pos(x, 0, 0) * s for s in parts]
    bar = Pos(0, 16, 30) * Box(90, 30, 12); bar.label = "held:bar"
    desk = Pos(0, 0, -10) * Box(300, 300, 20); desk.label = "world:desk"
    return Compound(children=shown + [bar, desk])
