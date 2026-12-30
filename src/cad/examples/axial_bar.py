"""Tensile test bar with a known elastic extension
Use for: checking the predicted displacement of a single solid against a hand calculation, including a rotated part
Pattern: A rectangular bar pulled uniformly along its length. Three mutually perpendicular faces slide on ideal guides.
Modelled on: The prismatic tension specimen in University of Arizona OPTI 222 (https://wp.optics.arizona.edu/optomech/wp-content/uploads/sites/53/2016/10/OPTI_222_W5.pdf).
Published sizes used: None. The cross section, force and elastic constants are illustrative, not measurements of a filament.
Concept: Print along X, then turn the bar so the pull is along Y. The nominal axial stretch is 60 × 40 / (80 × 2000) = 0.015 mm. The largest displacement also includes lateral contraction and finite restraint compliance.
What makes this good: The same body is exported as a solid or as one 3MF part. The check binds the actual mesh to the labelled bar, the load to a face and the displacement limit to the estimated range.
"""
from build123d import Box, Compound, Pos, Rot

P = {"new_project": False, "limit":0.04, "load":60.0, "heat":23.0, "turn":90.0}
PURPOSE = {"for":"A tensile displacement sample", "modelled_on":"A rectangular tensile coupon", "material":"PLA",
           "structural":{"body":"Bar", "print_to_use_deg":[0,0,{"$param":"turn"}],
             "material":{"name":"PLA", "modulus_mpa":2000, "modulus_range_mpa":[1800,2200],
                         "poisson_ratio":0.32, "poisson_range":[0.32,0.32], "modulus_basis":"dense", "source":"Analytic test case"},
             "temperature":{"service_c":{"$param":"heat"}, "modulus_valid_c":[10,40]}, "infill_percent":100,
             "supports":[{"name":"End", "normal":[0,-1,0], "constrain":"normal", "can_pull":True},
                         {"name":"Guide", "normal":[1,0,0], "constrain":"normal", "can_pull":False},
                         {"name":"Bed", "normal":[0,0,-1], "constrain":"normal", "can_pull":False}],
             "loads":[{"name":"Pull", "normal":[0,1,0], "point_mm":[-5,40,4], "force_n":[0,{"$param":"load"},0]}],
             "max_displacement_mm":{"$param":"limit"}, "budget":{"max_dof":8000}}}

def bar():
    return Pos(20, 5, 4) * Box(40, 10, 8)

def build():
    if not P["new_project"]:
        return bar()
    project = project_3mf(materials=["PLA"])
    project.add_part(bar(), name="Bar", filament=1)
    return project

def use():
    # Fixed installed pose (+90 deg about Z); changing P["turn"] verifies print_to_use_deg mismatch refusal.
    b = Rot(0, 0, 90) * bar()
    b.label = "Bar"
    return Compound(children=[b])
