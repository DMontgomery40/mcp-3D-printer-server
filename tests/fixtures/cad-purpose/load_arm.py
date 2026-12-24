"""A phone on an arm taped to a wall, or on a stand on a desk, as 3MF objects. The wall is the plane y = 0 and the desk
z = 0; the screen faces -Y. P["design"]: "arm" (a pad with a ball stud, a socket split in two round it, two clamp
screws), "hinge" (the arm turns on a lug of the pad, on one bolt along X) or "stand" (a base P["base"] mm deep).
P["pad"]: the pad's side. P["off"]: how far the pad stands off the wall, on its tape.
P["screen"]: "front", "" (none), "small", "back", "inside", "off", "face" (no solid) or "named" (screen:tablet).
P["extra"] on the stand: "feet" (four rubber feet under it) or "weight" (a steel block behind its base, off the desk).
On the hinge: "sleeve" (a stop sleeve on the bolt, clear of every printed piece), "loose" (that sleeve past the bolt's
end), "strut" (a printed strut from the arm back to the pad) or "pair" (one hardware name for a bolt on the pad and
another on a block that floats)."""
from build123d import Axis, Box, Compound, Cylinder, Pos, Rot, Sphere
P = {"design": "arm", "pad": 60.0, "off": 0.0, "screen": "front", "extra": "", "base": 160.0}
PURPOSE = {"for": "a mount that keeps my phone in view", "modelled_on": "a small ball-joint mount",
           "holds": [{"body": "phone", "mass_g": 230}], "hardware": [{"body": "clamp screws", "mass_g": 8}],
           "mounts": [{"body": "wall", "by": "tape"}], "user": [0, -600, 0], "press_n": 5,
           "joints": [{"name": "swivel", "between": ["Pad", "Upper socket", "Lower socket"]}]}
BALL, PIN = Pos(0, -30, 0), Rot(90, 0, 0)
def pieces():
    extra = P["extra"]
    if P["design"] == "stand":
        lift = 3 if extra == "feet" else 0
        return {"Stand": Pos(0, 0, lift + 3) * Box(90, P["base"], 6) + Pos(0, 4, lift + 46) * Box(60, 8, 80)}
    pad = Pos(0, -2.5, 0) * Box(P["pad"], 5, P["pad"])
    if P["design"] == "hinge":
        bore = Pos(0, -25, 0) * Rot(0, 90, 0) * Cylinder(3.1, 60)
        arm = Pos(9, -29, 0) * Box(8, 34, 24) + Pos(0, -44, 0) * Box(70, 4, 30)
        out = {"Pad": pad + Pos(0, -20, 0) * Box(10, 32, 24) - bore, "Arm": arm - bore}
        if extra == "strut":
            out["Strut"] = Pos(-20, -23.5, 0) * Box(8, 37, 8)
        if extra == "pair":
            out["Block"] = Pos(0, -10, -60) * Box(20, 10, 10)
        return out
    pad += Pos(0, -15, 0) * PIN * Cylinder(5, 22) + BALL * Sphere(9)
    socket = Pos(0, -32, 0) * Box(40, 20, 40) - BALL * Sphere(9) - Pos(0, -20, 0) * PIN * Cylinder(6.5, 20)
    for x in (-14, 14):
        socket -= Pos(x, -32, 0) * Cylinder(1.7, 60)
    half = lambda z: socket & (Pos(0, -32, z) * Box(60, 40, 39))
    return {"Pad": pad, "Upper socket": half(20) + Pos(0, -44, 14) * Box(70, 4, 27), "Lower socket": half(-20)}
def fittings():
    extra = P["extra"]
    if P["design"] == "stand":
        feet = [Pos(x, y, 1.5) * Cylinder(5, 3) for x in (-35, 35) for y in (-1, 1) for y in (y * (P["base"] / 2 - 8),)]
        behind = Pos(0, P["base"] / 2 + 5, 4) * Box(60, 10, 5)
        return {"feet": Compound(children=feet)} if extra == "feet" else {"weight": behind} if extra == "weight" else {}
    if P["design"] == "hinge":
        along = lambda x, r, long: Pos(x, -25, 0) * Rot(0, 90, 0) * Cylinder(r, long)
        out = {"bolt": along(6, 3, 34) + along(15, 5, 4) + along(-7, 5, 4)}
        if extra in ("sleeve", "loose"):
            out["stop sleeve"] = (Pos() if extra == "sleeve" else Pos(9, 0, 0)) * (along(20, 5, 4) - along(20, 3.1, 4))
        if extra == "pair":
            out["bolts"] = Compound(children=[Pos(20, -8, 20) * PIN * Cylinder(3, 6), Pos(0, -18, -60) * PIN * Cylinder(3, 6)])
        return out
    screw = lambda x: Pos(x, -32, 0) * Cylinder(1.5, 46) + Pos(x, -32, 21.5) * Cylinder(3, 3) + Pos(x, -32, -21.5) * Cylinder(3, 3)
    return {"clamp screws": Compound(children=[screw(-14), screw(14)])}
def build():
    project = project_3mf()
    for i, (name, piece) in enumerate(pieces().items()):
        project.add_part(Pos(150 * i, 0, 0) * piece, name=name, filament=1)
    return project
def use():
    stand, shown = P["design"] == "stand", {}
    lift = (3 if P["extra"] == "feet" else 0) + 86 if stand else 0
    at = Pos(0, -5 if stand else -51, lift)
    shown.update(pieces())
    shown.update({"hardware:" + name: body for name, body in fittings().items()})
    shown["held:phone"] = at * Box(78, 10, 160)
    kind = P["screen"]
    if kind:
        plate = Box(20, 0.4, 20) if kind == "small" else Box(70, 0.4, 150)
        plate = plate.faces().sort_by(Axis.Y)[0] if kind == "face" else plate
        y = {"back": 5.2, "inside": -4, "off": -9}.get(kind, -5.2)
        shown["screen:tablet" if kind == "named" else "screen:phone"] = at * Pos(0, y, 0) * plate
    if stand:
        shown["world:desk"] = Pos(0, 0, -10) * Box(500, 500, 20)
    else:
        shown["world:wall"] = Pos(0, 10 + P["off"], 0) * Box(400, 20, 400)
    for name, body in shown.items():
        body.label = name
    return Compound(children=list(shown.values()))
