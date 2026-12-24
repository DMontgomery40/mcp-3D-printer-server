"""3MF designs whose bodies are hard to tell apart in use(): curved, too regular for their principal axes, built from one
shape used again, or many of them touching. P["design"] picks one, P["wrong"] what use() then gets wrong."""
from build123d import Box, Circle, Compound, Cylinder, Ellipse, Location, Plane, Pos, RectangleRounded, Sphere, loft, mirror
P = {"design": "coaster", "wrong": ""}
PURPOSE = {"for": "a set of sample tiles for a drawer", "modelled_on": "a printed colour sample set"}
POSE = Location((31.7, -12.3, 88.8), (17, 33, -61))
at = lambda pose, bodies: [pose * b for b in bodies]
def sign(y):
    """A plate with 8 bars of lettering on it: the plates of two signs touch along their long edges."""
    return [Pos(0, y, 0) * Box(170, 30, 4)] + [Pos(-70 + 20 * i, y, 2.2) * Box(6, 8 + i, 0.4) for i in range(8)]
def design():
    """The objects as they print, and the bodies use() shows."""
    wrong, kind = P["wrong"], P["design"]
    if kind == "coaster":                       # flush in a round plate: the outside is a plain disc
        dot = lambda x: Pos(x, 0, 2.9) * Cylinder(1.4, 0.2)
        tile = lambda x: [Cylinder(30, 6) - dot(x), dot(x)]
        return [("Coaster", tile(20))], at(POSE, tile(17 if wrong else 20))
    if kind == "plate":                         # flush in a plate that is its own mirror image; the dot's place is not
        dot = lambda y: Pos(20, y, 2.9) * Cylinder(1.4, 0.2)
        tile = lambda y: [Box(60, 40, 6) - dot(y), dot(y)]
        return [("Plate", tile(10))], at(POSE, tile(-10 if wrong else 10))
    if kind == "knob":                          # a loft and a ball that overlap; no two of its axes alike
        body = loft([Ellipse(30, 20), Pos(0, 0, 25) * RectangleRounded(30, 30, 8), Pos(0, 0, 50) * Circle(12)])
        ball = Pos(10, 5, 40) * Sphere(9)
        used = [mirror(b, Plane.YZ) for b in (body, ball)] if wrong == "mirror" else [body, Pos(0, 0.1 if wrong else 0, 0) * ball]
        return [("Knob", [body, ball])], at(POSE, used)
    if kind == "vase":                          # a loft in three layers that overlap, a chip let into the lowest; use() fuses two and two
        body = loft([Ellipse(30, 20), Pos(0, 0, 25) * RectangleRounded(30, 30, 8), Pos(0, 0, 50) * Circle(12)])
        low, middle, high = (body & (Pos(0, 0, z) * Box(200, 200, 20)) for z in (8, 24, 40))
        chip = Pos(3, 2, 8) * Box(4, 4, 0.4)
        return [("Vase", [low - chip, chip, middle, high])], at(POSE, [low, middle + high] + ([chip] if wrong else []))
    if kind == "key":                           # two plates, a peg of the upper let 2 mm into the lower, which has no hole for it
        low, high, peg = Pos(0, 0, 2) * Box(60, 40, 4), Pos(0, 0, 6) * Box(60, 40, 4), Pos(0, 0, 3) * Box(4, 4, 2)
        half = lambda body, side: body & (Pos(50 * side, 0, 0) * Box(100, 100, 100))
        used = {"": [low, high + peg], "cut": [low, high, peg], "half a peg": [low, half(high, 1), half(high, -1), half(peg, 1)]}
        return [("Key", [low, high + peg])], at(POSE, used[wrong])
    if kind == "signs":
        used = sign(0) + sign(30)
        if wrong:
            used[-1] = Pos(1, 0, 0) * used[-1]
        return [("First", sign(0)), ("Second", sign(60))], at(POSE, used)
    if kind == "feet":                          # a two-part plate standing on twelve separate feet
        plate, pad = Box(120, 60, 4), Pos(0, 0, 2.5) * Box(100, 30, 1)
        feet = [Pos(-50 + 20 * i, y, -3) * Box(6, 6, 2) for i in range(6) for y in (-20, 20)]
        return [("Plate", [plate, pad])] + [(f"Foot {i}", [Pos(300, 0, 0) * f]) for i, f in enumerate(feet)], at(POSE, [plate, Pos(3 if wrong else 0, 0, 0) * pad] + feet)
    if kind == "dominoes":                      # two-part tiles in a row, each half like every other
        half = Box(10, 10, 10)
        row = [Pos(10 * i, 0, 0) * half for i in (1, 4, 0, 5, 3, 2)]
        return [(f"Tile {i}", [Pos(0, 20 * i, 0) * half, Pos(10, 20 * i, 0) * half]) for i in range(3)], at(POSE, row[:5] if wrong else row)
    if kind == "bars":                          # crossed: they meet over a square with no corner of either on the other
        bars = [Pos(0, 0, 2) * Box(100, 8, 4), Pos(0, 0, 6) * Box(8, 100, 4)]
        return [("Cross", bars)], at(POSE, [bars[0], Pos(0, 0, 0.05 if wrong else 0) * bars[1]])
def build():
    project = project_3mf()
    for name, parts in design()[0]:
        for k, part in enumerate(parts):
            project.add_part(part, name=f"{name} part {k + 1}", filament=k + 1, object=name)
    return project
def use():
    return Compound(children=design()[1])
