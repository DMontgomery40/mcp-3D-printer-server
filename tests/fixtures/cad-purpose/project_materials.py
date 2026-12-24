"""A balance on a desk, printed as 3MF objects in the materials P["materials"] names, filament 1 first ("" names none;
"a string" passes one that is no list). The foot is off centre both ways, so each way to share the materials out has
its own tip margin. design "blocks": a beam with two blocks of one shape on its ends, Left (filament 2) and Right (filament 3);
split prints Right as two halves. design "beam": the beam alone, one object of a light end (filament 2) and a heavy end
(filament 3): even, uneven (the light end is longer), lug (a block on the heavy end) overlap (5 mm of both ends) puck (two round
plates, the light one on the heavy one) or lobes (a smooth plate of three lobes, one of them heavy).
labels: what use() calls the blocks or the ends, "-" for none; turned swaps where they stand, yaw turns the beam by degrees; seam shows the beam cut
as another one is; fused shows it as one body."""
import copy
from math import cos, pi, sin
from build123d import Box, Compound, Cylinder, Pos, Rot, Spline, extrude, make_face
P = {"design": "blocks", "materials": "PLA,PP,PPS", "labels": "Left,Right", "turned": False, "yaw": 0.0, "seam": "", "split": False, "beam": "even", "fused": False}
PURPOSE = {"for": "a balance to look at on a desk", "modelled_on": "a kinetic desk ornament", "mounts": [{"body": "desk", "by": "rests"}]}
def foot():
    return Pos(6, 18, 2.5) * Box(20, 60, 5)
def beam():
    return Pos(0, 0, 7.5) * Box(120, 20, 5)
def block():
    return Pos(0, 0, 20) * Box(20, 20, 40)
def halves():
    return [block() & (Pos(0, 0, z) * Box(50, 50, 20)) for z in (10, 30)]
def ends(how=None):
    how = how or P["beam"]
    if how == "puck":
        return [Pos(0, 0, 12) * Cylinder(8, 4), Pos(0, 0, 7.5) * Cylinder(10, 5)]
    if how == "lobes":
        rim = [((14 + 4 * cos(3 * t)) * cos(t), (14 + 4 * cos(3 * t)) * sin(t)) for t in (2 * pi * k / 18 for k in range(18))]
        plate, lobe = Pos(0, 0, 5) * extrude(make_face(Spline(*rim, periodic=True)), 5), Pos(26, 0, 7.5) * Box(36, 60, 5)
        return [plate - lobe, plate & lobe]
    cut, shared = {"uneven": 20}.get(how, 0), 5 if how == "overlap" else 0
    light = beam() & (Pos(cut - 100 + shared / 2, 0, 0) * Box(200 + shared, 50, 50))
    heavy = beam() & (Pos(cut + 100, 0, 0) * Box(200, 50, 50))
    return [light, heavy + Pos(50, 0, 15) * Box(20, 20, 10) if how == "lug" else heavy]
def build():
    said = P["materials"]
    project = project_3mf(materials=None if not said else said if said == "a string" else said.split(","))
    project.add_part(foot(), name="Foot", filament=1)
    if P["design"] == "beam":
        for part, name, filament in zip(ends(), ("Light end", "Heavy end"), (2, 3)):
            project.add_part(part, name=name, filament=filament, object="Beam")
        return project
    project.add_part(Pos(0, 100, 0) * beam(), name="Beam", filament=1)
    project.add_part(Pos(-50, 200, 0) * block(), name="Left", filament=2)
    for k, part in enumerate(halves() if P["split"] else [block()]):
        project.add_part(Pos(50, 200, 0) * part, name=f"Half {k}" if P["split"] else "Right", filament=3, object="Right")
    return project
def use():
    if P["design"] == "beam":
        shown = ends(P["seam"])
        if P["turned"]:
            shown = [Rot(0, 0, 180) * s for s in shown]
        shown = [Rot(0, 0, P["yaw"]) * s for s in shown]
        shown = [shown[0].fuse(shown[1])] if P["fused"] else shown
    else:
        shown = [Pos(-50, 0, 10) * block(), Pos(50, 0, 10) * block()]
        shown = shown[::-1] if P["turned"] else shown
    shown = [copy.deepcopy(s) for s in shown]
    for body, label in zip(shown, P["labels"].split(",")):
        body.label = "" if label == "-" else label
    desk = Pos(0, 0, -10) * Box(400, 400, 20); desk.label = "world:desk"
    return Compound(children=[foot()] + ([] if P["design"] == "beam" else [beam()]) + shown + [desk])
