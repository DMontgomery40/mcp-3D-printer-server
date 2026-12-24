"""A 40 mm bar, pulled along the +Y direction after being printed along X.
Analytic reference. The elastic constants exercise the solver and describe no commercial product.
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
    b = Rot(0, 0, 90) * bar()
    b.label = "Bar"
    return Compound(children=[b])
