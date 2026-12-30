"""Two-part magnetic catch with captive discs
Use for: checking the entire seat, gap, polarity and pause workflow before making a removable assembly
Pattern: Four enclosed discs across a flat split face. One panel turns over about X after printing.
Modelled on: The insert-at-layer process described by Prusa Research at https://help.prusa3d.com/article/insert-pause-or-custom-g-code-at-layer_120490
Published sizes used: Example 8 × 3 mm axial discs. Each mass is estimated at 1.13 g. Verify stock size, magnetisation, actual pull and grade before use.
Concept: Print two test panels on their backs. Close the cavities over the magnets at the same layer; secure each disc (e.g. a drop of CA glue or tight press fit) before resuming so a ferromagnetic hardened-steel nozzle cannot lift it out. Reverse one panel to mate the printed roofs. Check hand release, unwanted orientations and axial play. For a loaded mount add registration and a positive shear path appropriate to its load.
What makes this good: The assembly uses the printed solids. The CAD check maps each hardware body into the build and the slicer determines the stop from the final paths. No magnet enters the printable mesh. This coupon screens a seam, without certifying handling strength or containment around children.
"""
from build123d import Box, Cylinder, Pos, Rot, Compound
P = {"diameter":8,"thickness":3,"radial":0.18,"floor":0.8,"headroom":0.4,"skin":0.8,"spacing":32,"setback":2}
PURPOSE = {
    "for":"Compare face seating and manual release of two printed coupons using a magnetic catch",
    "modelled_on":"hand-removable interchangeable modules",
    "material":"PLA",
    "hardware":[{"body":"a0","mass_g":1.13},{"body":"a1","mass_g":1.13},
                {"body":"b0","mass_g":1.13},{"body":"b1","mass_g":1.13}],
    "mounts":[{"body":"desk","by":"rests"}],
    "connections":[{"name":"catch","between":["carrier","pod"],"by":"magnet",
       "pairs":[["a0","b0"],["a1","b1"]],"poles":"NS","retention":"enclose","release_mm":8}]
}

def h():
    return P["floor"]+P["headroom"]+P["thickness"]+P["skin"]

def centres():
    return [(-P["spacing"]/2,P["setback"]),(P["spacing"]/2,-P["setback"]/2)]

def panel(top):
    block=Pos(0,0,h()/2)*Box(56,24,h())
    for x,y in centres():
        height=P["thickness"]+P["headroom"]
        block-=Pos(x,-y if top else y,P["floor"]+height/2)*Cylinder(P["diameter"]/2+P["radial"],height)
    return block

def build():
    p=project_3mf(materials=["PLA"])
    p.add_part(panel(False),object="carrier",name="base",filament=1)
    p.add_part(Pos(0,32,0)*panel(True),object="pod",name="accessory",filament=1)
    return p

def use():
    a=panel(False)
    a.label="carrier"
    b=Pos(0,0,2*h())*Rot(180,0,0)*panel(True)
    b.label="pod"
    desk=Pos(0,0,-5)*Box(150,150,10)
    desk.label="world:desk"
    bodies=[a,b,desk]
    # When mated, opposing poles pull each disc against its thin roof (skin away from the split face).
    z=P["floor"]+P["headroom"]+P["thickness"]/2
    for i,(x,y) in enumerate(centres()):
        for name,level in [("a",z),("b",2*h()-z)]:
            magnet=Pos(x,y,level)*Cylinder(P["diameter"]/2,P["thickness"])
            magnet.label="hardware:"+name+str(i)
            bodies.append(magnet)
    return Compound(children=bodies)


