"""Plain designs of two solids, no 3MF project, that keep a tin on a desk. P["case"]: "sunk" (a post let 4 mm into its
base in build() too: one print), "halves" (two halves that touch in build() too, the tin on one), "loose_halves" (the
same, but built apart), "riser" (the second solid floats under the tin), "monitor" (it hangs on a surface PURPOSE does
not list), "sheet" (one solid, 0.15 mm thin)."""
from build123d import Box, Compound, Pos
P = {"case": "sunk"}
PURPOSE = {"for": "a stand that keeps a tin at hand on a desk", "modelled_on": "a desk caddy",
           "holds": [{"body": "small tin", "mass_g": 300}], "mounts": [{"body": "desk top", "by": "rests"}]}
BASE, HALF = Pos(0, 0, 4) * Box(100, 80, 8), Box(40, 80, 8)
SOLIDS = {"sunk": [BASE, Pos(0, 0, 10) * Box(40, 40, 12)], "halves": [Pos(-20, 0, 4) * HALF, Pos(20, 0, 4) * HALF],
          "loose_halves": [Pos(-20, 0, 4) * HALF, Pos(20, 0, 4) * HALF], "riser": [BASE, Pos(0, 0, 34) * Box(20, 60, 8)],
          "monitor": [BASE, Pos(120, 0, 104) * Box(20, 60, 8)], "sheet": [Pos(0, 0, 0.075) * Box(100, 80, 0.15)]}
def build():
    apart = 0 if P["case"] in ("sunk", "halves") else 200
    return Compound(children=[Pos(apart * i, 0, 0) * s for i, s in enumerate(SOLIDS[P["case"]])])
def use():
    case = P["case"]
    top = {"sunk": 16, "riser": 38, "sheet": 0.15}.get(case, 8)
    tin = Pos(20 if "halves" in case else 0, 0, top + 12.5) * Box(38 if "halves" in case else 50, 50, 25); tin.label = "held:small tin"
    desk = Pos(0, 0, -10) * Box(400, 400, 20); desk.label = "world:desk top"
    monitor = Pos(120, 0, 90) * Box(80, 80, 20); monitor.label = "world:monitor"
    return Compound(children=[*SOLIDS[case], tin, desk] + ([monitor] if case == "monitor" else []))
