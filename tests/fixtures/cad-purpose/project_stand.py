"""A two-material 3MF stand: a rigid base with a thin grip pad flush in its underside (one object, printed as one
piece) and a stop printed on its own beside it. use() turns the base on the desk and sets the stop and a tin on it.
P picks how the stand is built and shown: dot (a 1.4 mm round pad for the wide one), big (a 140 x 240 mm base with a
0.2 mm dot, less than the slack in that base's volume), layers (build() adds the base as layers, or use() shows it so),
levels (the middle height of each layer), cut (how thick they are: two over 4 mm overlap), fused (use() fuses the stand's
parts first) and case (what is wrong with use())."""
from build123d import Box, Compound, Cylinder, Location, Pos
P = {"case": "parts", "dot": False, "layers": "", "levels": "2 6", "cut": 4.0, "fused": False, "big": False}
PURPOSE = {
    "for": "a two-material stand that keeps a tin of screws at hand on a desk",
    "modelled_on": "a weighted desk caddy with a rubber foot",
    "holds": [{"body": "tin", "mass_g": 300}],
    "mounts": [{"body": "desk", "by": "rests"}],
    "material": "PETG",
}
WIDE = Box(60, 40, 0.2) + Pos(35, 0, 0) * Cylinder(8, 0.2)      # 0.7% of the base
DOT = Pos(35, 0, 0) * Cylinder(0.2 if P["big"] else 1.4, 0.2)    # 0.002% of it; 0.00001% of the big one
SHIFT = [0, 0]
def pad():
    return Pos(*SHIFT, 0.1) * (DOT if P["dot"] else WIDE)
def base():
    return Pos(0, 0, 4) * (Box(140, 240, 8) if P["big"] else Box(100, 80, 8)) - pad()
def slab(low, high):
    return base() & (Pos(0, 0, (low + high) / 2) * Box(300, 300, high - low))
def layers():
    if P["levels"] == "flush":
        return [slab(0, 0.2), slab(0.2, 8)]
    return [slab(float(z) - P["cut"] / 2, float(z) + P["cut"] / 2) for z in P["levels"].split()]
def stop():
    return Pos(0, 0, 6) * Box(10, 60, 12)
def build():
    project = project_3mf()
    for name, part in [(f"Layer {k}", s) for k, s in enumerate(layers(), 1)] if P["layers"] == "build" else [("Base", base())]:
        project.add_part(part, name=name, filament=1, object="Stand")
    project.add_part(pad(), name="Grip pad", filament=2, object="Stand")
    project.add_part(Pos(80, 0, 0) * stop(), name="Stop", filament=1, plate=2 if P["levels"] == "flush" else 1)
    return project
def use():
    case = P["case"]
    if case == "raises":
        raise RuntimeError("no pose")
    if case == "project":
        return build()
    turn = Location((200, 50, 0), (0, 0, 30))
    if case.startswith("relocated"):                            # the recess and the pad in it, both elsewhere
        SHIFT[:] = [-2.8, 0] if P["levels"] == "flush" else [2, 6]
    elif case == "rotated shift":
        SHIFT[:] = [-1.4, 1.4]
    elif case == "crossing":
        SHIFT[:] = [-1.6, 0]
    bases = layers() if P["layers"] == "use" else [base()]
    moved = {"slipped": Pos(0, 6, 0), "nudged": Pos(0, 0.1, 0), "apart": Pos(0, 0, -20)}.get(case, Pos(0, 0, 0))
    parts = bases + ([] if case == "no_pad" else [moved * pad()])
    if case == "pad_twice":
        parts.append(pad())
    if case == "fused_and_pad":
        parts = [base() + pad(), pad()]
    if case in ("split", "split_twice"):                        # of three layers, the pad fused into the lowest, the others into one
        low, *rest = layers()
        parts = [low + pad(), rest[0] + rest[1]] + ([pad()] if case == "split_twice" else [])
    if case in ("recut", "recut_and_bar"):                      # cut in two elsewhere than build() does, and a bar where its layers overlap
        parts = [slab(0, 4), slab(4, 8), pad()] + ([slab(3.5, 4.5) & Box(1, 200, 200)] if case == "recut_and_bar" else [])
    side = lambda body, sign, x=3: body & (Pos(x + 100 * sign, 0, 0) * Box(200, 300, 99))
    if case in ("cut", "cut_and_pad", "cut_and_bar", "quarters"):       # cut in two, the pad fused into the lower half, or each half in two again
        parts = [slab(0, 4) + pad(), slab(4, 8)]
        parts = [side(s, sign) for s in parts for sign in (-1, 1)] if case == "quarters" else parts
        parts += {"cut_and_pad": [pad()], "cut_and_bar": [slab(3.5, 4.5) & Box(1, 200, 200)]}.get(case, [])
    if case == "halves":                                        # cut through both materials
        parts = [side(base() + pad(), sign, 35) for sign in (-1, 1)]
    if case == "relocated_halves":                              # the moved pad in two, or fused into the layer over it
        parts = [base()] + [side(pad(), sign, 35 + SHIFT[0]) for sign in (-1, 1)]
    if case == "relocated_fused":
        parts = [slab(0, 0.2), slab(0.2, 8) + pad()]
    if case == "pad_on_top":
        parts.append(Pos(0, 0, 8) * pad())
    if case == "pad_buried":                                    # inside the base, where build()'s layers overlap
        parts.append(Pos(-10, 0, 3.9) * pad())
    if P["fused"]:
        parts = [parts[0].fuse(*parts[1:])]
    if case != "no_stop":
        # Another object, touching the base only in use; or under the tin, on the base or in the air; or against the tin.
        parts.append({"tower": Pos(5, 0, 8), "in_the_air": Pos(5, 0, 30), "leaning": Pos(-25, 0, 15)}.get(case, Pos(-40, 0, 8)) * stop())
    if case == "two_stops":
        parts.append(Pos(80, 0, 0) * stop())
    tin = Pos(5, 0, {"floating_tin": 40, "tower": 20, "in_the_air": 42}.get(case, 8) + 12.5) * Box(50, 50, 25)
    desk = Pos(0, 0, -10) * Box(400, 400, 20)
    children = [turn * s for s in parts + [tin] + ([] if case == "no_desk" else [desk])]
    for child, label in zip(children[len(parts):], ("held:tin", "world:desk")):
        child.label = label
    return Compound(children=children)
