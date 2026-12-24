"""A base with a thin shim under it, two 3MF objects, and a tin near its edge. P["shim"]: "apart" (its own object),
"part" (one object with the base), "small" (its own, under the middle only), "gap" (its own, 0.03 mm below the base)."""
from build123d import Box, Compound, Pos
P = {"shim": "apart", "tin_x": 65.0}
PURPOSE = {"for": "a stand that keeps a tin at hand on a desk", "modelled_on": "a desk caddy on a rubber mat",
           "holds": [{"body": "tin", "mass_g": 300}], "mounts": [{"body": "desk", "by": "rests"}]}
THIN = 0.16
def shim():
    return Pos(0, 0, THIN / 2) * (Box(50, 40, THIN) if P["shim"] == "small" else Box(100, 80, THIN))
def base():
    return Pos(0, 0, THIN + 4) * Box(100, 80, 8)
def build():
    project = project_3mf()
    if P["shim"] == "part":
        project.add_part(base() + shim(), name="Base", filament=1)
    else:
        project.add_part(base(), name="Base", filament=1)
        project.add_part(Pos(120, 0, 0) * shim(), name="Shim", filament=1)
    return project
def use():
    up = 0.03 if P["shim"] == "gap" else 0
    tin = Pos(P["tin_x"], 0, THIN + 8 + up + 12.5) * Box(50, 50, 25); tin.label = "held:tin"
    desk = Pos(0, 0, -10) * Box(400, 400, 20); desk.label = "world:desk"
    return Compound(children=([base() + shim()] if P["shim"] == "part" else [Pos(0, 0, up) * base(), shim()]) + [tin, desk])
