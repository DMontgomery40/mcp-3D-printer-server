"""Motions measured on small assemblies whose answers are known by hand (src/cad/motion.py). Each goes through a STEP file,
as use() does. Run by cad-motion.test.mjs with the CAD runtime; prints one JSON object of results by case."""
import json
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True  # no __pycache__ beside the engine's sources
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src' / 'cad'))
from build123d import Align, Box, Compound, Cone, Cylinder, Pos, Rot, Sphere, export_step, import_step  # noqa: E402
from motion import check_motions, compile_motions  # noqa: E402

CASES = {}


def case(f):
    CASES[f.__name__] = f
    return f


def check(bodies, motion, place=None, **more):
    """One motion on labelled bodies: a dict, or a list of (label, shape) where a label repeats."""
    kids = []
    for label, shape in bodies.items() if isinstance(bodies, dict) else bodies:
        shape = place * shape if place else shape
        shape.label = label
        kids.append(shape)
    motions, problems = compile_motions([{'name': 'm', **motion}])
    assert not problems, problems
    with tempfile.TemporaryDirectory() as tmp:
        export_step(Compound(children=kids), str(Path(tmp) / 'part.use.step'))
        results, records, notes = check_motions(import_step(str(Path(tmp) / 'part.use.step')), motions, **more)
    return {'rows': results, 'record': records[0], 'notes': notes}


def block(x, u, y, v, z, w):
    return Pos((x + u) / 2, (y + v) / 2, (z + w) / 2) * Box(u - x, v - y, w - z)


def rod(x, u, r, y=0, z=0):
    return Pos((x + u) / 2, y, z) * Rot(0, 90, 0) * Cylinder(r, u - x)


# A phone with a thick wallet on its back, a beam behind it and a rest under it.
def cradle():
    return {'Beam': block(-40, 40, 8, 14, 40, 60), 'Rest': block(-10, 10, -12, 14, -4, 0),
            'held:phone': block(-36, 36, -9, 0, 0, 150), 'held:wallet': block(-32, 32, 0, 6.7, 10, 100)}


@case
def insertion():
    return check(cradle(), {'movers': {'phone': ['phone', 'wallet']}, 'path': [{'phone': [0, -30, 1]}, {'phone': [0, 0, 1]}, {'phone': [0, 0, 0]}],
                            'clear_mm': 0.5, 'pairs': [{'between': ['phone', 'Rest'], 'clear_mm': 0, 'stop': 'end'}]})


@case
def insertion_blocked():
    # Brought in 3 mm too far back, the phone itself clears the beam and the wallet on it does not.
    return check(cradle(), {'movers': {'phone': ['phone', 'wallet']}, 'path': [{'phone': [0, 3, 120]}, {'phone': [0, 3, 1]}, {'phone': [0, 0, 0]}],
                            'pairs': [{'between': ['phone', 'Rest'], 'clear_mm': 0}]})


@case
def thin_vane():
    # 0.2 mm thick, between two of the poses first looked at.
    return check({'Slider': Box(1, 5, 5), 'Vane': Pos(20.9, 0, 0) * Box(0.2, 20, 20)}, {'movers': {'s': ['Slider']}, 'path': [{'s': [0, 0, 0]}, {'s': [40, 0, 0]}]})


@case
def swallowed():
    return check({'Pea': Sphere(1), 'Block': Pos(20, 0, 0) * Box(12, 12, 12)}, {'movers': {'pea': ['Pea']}, 'path': [{'pea': [20, 0, 0]}, {'pea': [21, 0, 0]}]})


@case
def coarse_sphere():
    # The kernel meshes this ball half a millimetre off its surface when asked for a hundredth. It passes 0.1 mm over the block.
    return check({'Ball': Pos(0, 0, 25.1) * Sphere(25), 'Block': block(-30, 30, -30, 30, -5, 0)}, {'movers': {'ball': ['Ball']}, 'path': [{'ball': [-9, 0, 0]}, {'ball': [9, 0, 0]}]})


@case
def cones():
    # 12.68 mm apart where they start; the CAD kernel's own distance between them misses the nearest points and says 13.79.
    a, b = Rot(150, 50, 160) * Cone(10, 2, 9), Pos(22, 0, 0) * Rot(110, -30, 100) * Cone(9, 2, 7)
    return {'kernel': a.distance_to(b), 'swept': check({'A': a, 'B': b}, {'movers': {'b': ['B']}, 'path': [{'b': [0, 0, 0]}, {'b': [2, 0, 0]}], 'clear_mm': 13})}


@case
def lofted():
    # The kernel meshes this loft 0.07 mm off its surface however fine a mesh is asked for. The block passes 0.15 mm under it.
    design = {'__name__': 'cad_design'}
    exec((Path(__file__).resolve().parent.parent / 'src' / 'cad' / 'examples' / 'loft_handle.py').read_text(), design)
    handle = design['build']()
    low = handle.bounding_box().min.Z
    return check({'Handle': handle, 'Block': block(-9, 9, -9, 9, low - 5.15, low - 0.15)}, {'movers': {'block': ['Block']}, 'path': [{'block': [0, 0, -6]}, {'block': [0, 0, 0]}], 'clear_mm': 0.1})


# A jaw that slides on a pin, pressed shut by a spring between it and a screw's washer, a sleeve stopping it at 8 mm.
def vise():
    base = block(-30, 0, -10, 10, -10, 10) - rod(-25, 1, 1.55, z=6) - rod(-25, 1, 1.5)
    jaw = block(1, 21, -10, 10, -10, 10) - rod(0, 12, 1.5, z=6) - rod(0, 22, 2) - rod(5, 22, 3.6)
    return {'Base': base, 'Jaw': jaw, 'hardware:pin': rod(-20, 12, 1.5, z=6), 'hardware:screw': rod(-25, 27, 1.5) + rod(25, 27, 3.5),
            'hardware:sleeve': rod(13, 25, 2.5) - rod(12, 26, 1.6), 'hardware:spring': rod(5, 25, 3.3) - rod(4, 26, 2.8)}


SPRING = {'body': 'spring', 'between': ['Jaw', 'screw'], 'free_mm': 30, 'rate_n_mm': 0.5, 'solid_mm': 10}


def opening(travel=8.0, spring=None, stop=True, least=10, bodies=None, frame=None, place=None, **more):
    return check(bodies or vise(), {
        **({'frame': frame} if frame else {}),
        'movers': {'jaw': ['Jaw', 'pin']}, 'path': [{'jaw': [0, 0, 0]}, {'jaw': [travel, 0, 0]}],
        'pairs': [{'between': ['Jaw', 'sleeve'], 'clear_mm': 0, **({'stop': 'end'} if stop else {})}, {'between': ['pin', 'Base'], 'clear_mm': 0.05}, {'between': ['Jaw', 'screw'], 'clear_mm': 0}],
        'engagement': [{'pin': 'pin', 'in': 'Base', 'least_mm': least}], 'springs': [{**SPRING, **(spring or {})}]}, place, **more)


@case
def jaw_opens():
    return opening()


@case
def jaw_opens_aimed():
    return opening(frame=[['z', -28], ['x', -11]], place=Pos(5, -7, 40) * Rot(0, 0, -28) * Rot(-11, 0, 0))


@case
def jaw_stops_short():
    return opening(travel=7)


@case
def jaw_too_far():
    return opening(travel=9, stop=False)


@case
def pin_too_short():
    return opening(least=15)


@case
def spring_goes_solid():
    return opening(spring={'solid_mm': 11.9})


@case
def spring_binds():
    # A designer can waive the extra clearance, but the wire still occupies the solid height.
    return opening(stop=False, spring={'solid_mm': 12, 'margin_mm': 0})


@case
def spring_crushed():
    return opening(spring={'solid_mm': 13, 'margin_mm': 0, 'most_n': 8})


@case
def spring_loose():
    return opening(spring={'free_mm': 19})


@case
def spring_forces():
    return opening(spring={'least_n': 6, 'most_n': 8})


@case
def spring_unseated():
    bodies = vise()
    bodies['hardware:spring'] = rod(6, 25, 3.3) - rod(4, 26, 2.8)
    return opening(bodies=bodies)


@case
def spring_rubs():
    bodies = vise()         # a coil too narrow for the sleeve inside it
    bodies['hardware:spring'] = rod(5, 25, 3.3) - rod(4, 26, 2.4)
    return opening(bodies=bodies)


@case
def sliding_fit_is_no_stop():
    return check({'Pin': rod(-10, 10, 3), 'Bush': block(-5, 5, -8, 8, -8, 8) - rod(-6, 6, 3)},
                 {'movers': {'pin': ['Pin']}, 'path': [{'pin': [-3, 0, 0]}, {'pin': [3, 0, 0]}], 'pairs': [{'between': ['Pin', 'Bush'], 'clear_mm': 0, 'stop': 'end'}]})


def channel(opening_mm):
    return check({'Pin': rod(-10, 10, 3), 'Rail': block(-20, 20, -8, 8, -8, 8) - rod(-21, 21, 3.1) - block(-21, 21, -opening_mm / 2, opening_mm / 2, 0, 9)},
                 {'movers': {'pin': ['Pin']}, 'path': [{'pin': [0, 0, 0]}, {'pin': [16, 0, 0]}], 'pairs': [{'between': ['Pin', 'Rail'], 'clear_mm': 0.05}],
                  'engagement': [{'pin': 'Pin', 'in': 'Rail', 'least_mm': 10}]})


@case
def rail_wraps():
    return channel(4)


@case
def rail_open():
    return channel(6.2)


def pressed(deep, allowed=None):
    return check({'Shoe': block(-5, 5, -5, 5, -deep, 6), 'Track': block(-30, 30, -10, 10, -5, 0)},
                 {'movers': {'shoe': ['Shoe']}, 'path': [{'shoe': [-9, 0, 0]}, {'shoe': [9, 0, 0]}], **({'pairs': [{'between': ['Shoe', 'Track'], 'clear_mm': allowed}]} if allowed is not None else {})})


@case
def bearing():
    return pressed(0, 0)


@case
def bearing_undeclared():
    return pressed(0)


@case
def press_allowed():
    return pressed(0.15, -0.2)


@case
def press_too_deep():
    return pressed(0.3, -0.2)


@case
def bar_through_bearing():
    # Every corner of what they share lies on both surfaces.
    return check({'Bar': Pos(0, 0, 15) * Box(4, 4, 60), 'Block': Pos(20, 0, 0) * Box(20, 20, 20)},
                 {'movers': {'bar': ['Bar']}, 'path': [{'bar': [0, 0, 0]}, {'bar': [20, 0, 0]}], 'pairs': [{'between': ['Bar', 'Block'], 'clear_mm': 0}]})


@case
def ball_joint():
    # A ball in a socket of its own radius, whose facets overlap all over; the neck meets the rim when tilted far enough.
    socket = Cylinder(14, 12, align=(Align.CENTER, Align.CENTER, Align.MAX)) - Sphere(8.5)
    ball = Sphere(8.5) + Pos(0, 0, 8) * Cylinder(4.7, 24, align=(Align.CENTER, Align.CENTER, Align.MIN))
    turn = lambda deg: check({'Socket': socket, 'Ball': ball}, {'movers': {'ball': {'bodies': ['Ball'], 'axes': [[0, 0, 1], [1, 0, 0]], 'about': [0, 0, 0]}},
                                                                'path': [{'ball': [0, 0, 0, 30, 0]}, {'ball': [0, 0, 0, 30, deg]}], 'pairs': [{'between': ['Ball', 'Socket'], 'clear_mm': 0}]})
    return {'free': turn(20), 'hits': turn(62)}


@case
def hinge():
    # A lid 40 mm long turns up about the y axis; a post stands 30 mm behind its hinge, 40 mm up.
    lid = {'Lid': block(0, 40, -10, 10, 0, 2), 'Post': block(-34, -30, -10, 10, 0, 40)}
    turn = lambda deg: check(lid, {'movers': {'lid': {'bodies': ['Lid'], 'axes': [[0, 1, 0]], 'about': [0, 0, 0]}}, 'path': [{'lid': [0, 0, 0, 0]}, {'lid': [0, 0, 0, -deg]}]})
    return {'open': turn(100), 'too_far': turn(150)}


@case
def roles():
    body = {'Slider': Box(4, 4, 4), 'hardware:rod': Pos(0, 10, 0) * Box(40, 4, 4), 'screen:phone': Pos(10, 0, 0) * Box(4, 4, 4)}
    move = lambda bodies, *names: check(bodies, {'movers': {'s': list(names)}, 'path': [{'s': [0, 0, 0]}, {'s': [20, 0, 0]}]})
    return {'zone': move(body, 'Slider'), 'by_role': move(body, 'rod'), 'zone_moved': move(body, 'screen:phone'), 'unknown': move(body, 'Slidr'),
            'twins': move([('Slider', Box(4, 4, 4)), ('Slider', Pos(0, 9, 0) * Box(4, 4, 4))], 'Slider'),
            'twin_obstacles': move([('Slider', Box(4, 4, 4)), ('held:pin', Pos(0, 9, 0) * Box(4, 4, 4)), ('held:pin', Pos(12, 0, 0) * Box(4, 4, 4))], 'Slider')}


@case
def bounded():
    far = {'Shoe': block(-5, 5, -5, 5, 0, 6), 'Track': block(-1500, 1500, -10, 10, -5, 0)}
    return {'long': check(far, {'movers': {'shoe': ['Shoe']}, 'path': [{'shoe': [-1000, 0, 0]}, {'shoe': [1000, 0, 0]}], 'pairs': [{'between': ['Shoe', 'Track'], 'clear_mm': 0}]}),
            'out_of_time': opening(seconds=0)}


@case
def declarations():
    good = {'name': 'm', 'movers': {'a': ['A']}, 'path': [{'a': [0, 0, 0]}, {'a': [1, 0, 0]}]}
    wrong = {'misspelt': {'clear': 0.3}, 'left_out': {'movers': {'a': ['A'], 'b': ['B']}}, 'still': {'path': [{'a': [1, 0, 0]}, {'a': [1, 0, 0]}]}, 'one_point': {'path': [{'a': [0, 0, 0]}]},
             'not_number': {'path': [{'a': [0, 0, 0]}, {'a': [True, 0, 0]}]}, 'infinite': {'path': [{'a': [0, 0, 0]}, {'a': [float('nan'), 0, 0]}]}, 'turn_without_axis': {'path': [{'a': [0, 0, 0, 0]}, {'a': [0, 0, 0, 90]}]},
             'bad_frame': {'frame': [[0, 0, -28]]}, 'bad_stop': {'pairs': [{'between': ['A', 'B'], 'stop': 'middle'}]}, 'solid_spring': {'springs': [{**SPRING, 'solid_mm': 40}]}, 'no_dict': None}
    wrong['inverted_forces'] = {'springs': [{**SPRING, 'least_n': 8, 'most_n': 7}]}
    out = {k: compile_motions([{**good, **v} if v is not None else 'open the jaw']) for k, v in wrong.items()}
    return {'none': compile_motions(None), 'good': len(compile_motions(good)[0]), 'twice': compile_motions([good, good])[1], 'many': compile_motions([{**good, 'name': str(k)} for k in range(12)])[1],
            'wrong': {k: {'motions': len(m), 'problems': p} for k, (m, p) in out.items()}}


@case
def spring_hits_spring():
    # Two perpendicular compression springs: spring_a lies along X (x=0..20, y=0, z=0), spring_b lies along Y
    # (x=10, y=10..30, z=0). Moving SeatB -20 along Y pulls spring_b straight through spring_a at y=0!
    tube_x = Pos(10, 0, 0) * Rot(0, 90, 0) * (Cylinder(3.0, 20) - Cylinder(2.2, 20))
    tube_y = Pos(10, 20, 0) * Rot(90, 0, 0) * (Cylinder(3.0, 20) - Cylinder(2.2, 20))
    bodies = {
        'SeatA1': block(-4, 0, -6, 6, -6, 6),
        'SeatA2': block(20, 24, -6, 6, -6, 6),
        'SeatB1': block(4, 16, 6, 10, -6, 6),
        'SeatB2': block(4, 16, 30, 34, -6, 6),
        'hardware:spring_a': tube_x,
        'hardware:spring_b': tube_y,
    }
    return check(bodies, {
        'movers': {'a': ['SeatA2'], 'b': ['SeatB1']},
        'path': [{'a': [0, 0, 0], 'b': [0, 0, 0]}, {'a': [-4, 0, 0], 'b': [0, -14, 0]}],
        'springs': [
            {'body': 'spring_a', 'between': ['SeatA1', 'SeatA2'], 'free_mm': 24, 'rate_n_mm': 0.5, 'solid_mm': 8},
            {'body': 'spring_b', 'between': ['SeatB1', 'SeatB2'], 'free_mm': 40, 'rate_n_mm': 0.5, 'solid_mm': 8},
        ],
    })


@case
def pin_disengaged():
    # Pin sits 50 mm away from its bore along Y: zero real engagement must never pass least_mm: 0.1.
    bodies = {
        'Pin': Pos(0, 50, 0) * rod(-10, 10, 2.0),
        'Bush': block(-5, 5, -8, 8, -8, 8) - rod(-6, 6, 2.1),
    }
    return check(bodies, {
        'movers': {'pin': ['Pin']},
        'path': [{'pin': [0, 0, 0]}, {'pin': [2, 0, 0]}],
        'engagement': [{'pin': 'Pin', 'in': 'Bush', 'least_mm': 0.1}],
    })


@case
def pin_stepped():
    # Two 2.0 mm radius collars at x=[-2, 0] and x=[10, 12] joined by a thin 0.5 mm radius shaft at x=[0, 10],
    # passing through a 2.3 mm radius bore spanning x=[1, 9]. Neither collar is inside the bore!
    pin = rod(-2, 0, 2.0) + rod(0, 10, 0.5) + rod(10, 12, 2.0)
    bore = block(1, 9, -8, 8, -8, 8) - rod(0, 10, 2.3)
    return check({'Pin': pin, 'Bore': bore}, {
        'movers': {'pin': ['Pin']},
        'path': [{'pin': [0, 0, 0]}, {'pin': [0.5, 0, 0]}],
        'engagement': [{'pin': 'Pin', 'in': 'Bore', 'least_mm': 4.0}],
    })


@case
def thin_stop():
    # A slider ends flush against a thin 0.5 mm thick stop wall (x=[10, 10.5]) with within_mm: 1.0.
    bodies = {
        'Slider': block(0, 10, -4, 4, -4, 4),
        'Stop': block(10, 10.5, -8, 8, -8, 8),
    }
    return check(bodies, {
        'movers': {'s': ['Slider']},
        'path': [{'s': [-5, 0, 0]}, {'s': [0, 0, 0]}],
        'pairs': [{'between': ['Slider', 'Stop'], 'clear_mm': 0, 'stop': 'end', 'within_mm': 1.0}],
    })


@case
def pin_narrow_overreport():
    # 20 mm long pin (coarse step = 0.25 mm) with only 0.14 mm actual bore engagement against least_mm: 0.24.
    # Coarse sampling alone hits 1 slice (0.25 mm >= 0.24 mm); exact boundary refinement must measure ~0.14 mm and fail.
    pin = rod(0.0, 20.0, 2.0)
    bore = block(-10.0, 0.14, -8, 8, -8, 8) - rod(-11.0, 1.0, 2.1)
    return check({'Pin': pin, 'Bore': bore}, {
        'movers': {'pin': ['Pin']},
        'path': [{'pin': [0, 0, 0]}, {'pin': [0, 0, 0.0]} if False else {'pin': [-1.0, 0, 0]}, {'pin': [0.0, 0, 0]}],
        'engagement': [{'pin': 'Pin', 'in': 'Bore', 'least_mm': 0.24}],
    })


@case
def ultra_thin_stop():
    # Two 0.08 mm thick tabs (8x8 mm = 64 mm^2 face) separated by 0.02 mm with within_mm: 5.0.
    # Overlap occurs strictly inside [0.02, 0.18], which falls completely between coarse samples of width 0.20 mm.
    bodies = {
        'TabA': block(-0.08, 0.0, -4, 4, -4, 4),
        'TabB': block(0.02, 0.10, -4, 4, -4, 4),
    }
    return check(bodies, {
        'movers': {'a': ['TabA']},
        'path': [{'a': [-2.0, 0, 0]}, {'a': [0.0, 0, 0]}],
        'pairs': [{'between': ['TabA', 'TabB'], 'clear_mm': 0, 'stop': 'end', 'within_mm': 5.0}],
    })


@case
def pin_multi_land_overreport():
    # Eight 0.4 mm bearing lands (3.2 mm total actual engagement) separated by 0.6 mm grooves against least_mm: 3.4.
    # Coarse 0.25 mm stepping would over-count +0.1 mm per land -> 4.0 mm and falsely pass; exact breakpoints measure 3.2 mm.
    pin = rod(0.0, 20.0, 2.0)
    lands = None
    for k in range(8):
        x0 = 1.0 + k * 1.0
        ring = block(x0, x0 + 0.4, -8, 8, -8, 8) - rod(x0 - 0.5, x0 + 0.9, 2.1)
        lands = ring if lands is None else lands + ring
    # Join the 8 bearing collars via an outer backing rail outside the bore so Bore is one solid body.
    bore = lands + block(0.5, 9.0, 4.0, 8.0, -8, 8)
    return check({'Pin': pin, 'Bore': bore}, {
        'movers': {'pin': ['Pin']},
        'path': [{'pin': [0, 0, 0]}, {'pin': [0.5, 0, 0]}],
        'engagement': [{'pin': 'Pin', 'in': 'Bore', 'least_mm': 3.4}],
    })


@case
def ultra_thin_stop_rotated_45():
    # Same two 0.08 mm tabs (8x8 mm = 64 mm^2) separated by 0.02 mm with within_mm: 5.0, rotated 45 degrees around Z
    # together with the travel vector so world-aligned AABB projection would inflate thin_extent by sqrt(2) * width.
    import math
    from build123d import Rot
    rot = Rot(0, 0, 45)
    c = math.cos(math.radians(45))
    bodies = {
        'TabA': rot * block(-0.08, 0.0, -4, 4, -4, 4),
        'TabB': rot * block(0.02, 0.10, -4, 4, -4, 4),
    }
    return check(bodies, {
        'movers': {'a': ['TabA']},
        'path': [{'a': [-2.0 * c, -2.0 * c, 0]}, {'a': [0.0, 0.0, 0]}],
        'pairs': [{'between': ['TabA', 'TabB'], 'clear_mm': 0, 'stop': 'end', 'within_mm': 5.0}],
    })


@case
def pin_square_guide():
    # A 4 mm diameter round pin (r=2.0) inside a 4.6 mm square guide of length 10 mm: corners sit at 2.3*sqrt(2)=3.25 mm
    # while flat walls sit at 2.3 mm (<= r + WALL_MM). Must still measure full 10 mm engagement.
    pin = rod(0.0, 20.0, 2.0)
    guide = block(0.0, 10.0, -8.0, 8.0, -8.0, 8.0) - block(-1.0, 11.0, -2.3, 2.3, -2.3, 2.3)
    return check({'Pin': pin, 'Guide': guide}, {
        'movers': {'pin': ['Pin']},
        'path': [{'pin': [0, 0, 0]}, {'pin': [-5.0, 0, 0]}],
        'engagement': [{'pin': 'Pin', 'in': 'Guide', 'least_mm': 9.5}],
    })


@case
def sweep_limits():
    def run(a, b, together=False):
        return check({'Slider': a, 'Stop': b}, {
            'movers': {'s': ['Slider', 'Stop'] if together else ['Slider']},
            'path': [{'s': [0, 0, 0]}, {'s': [1.6, 0, 0]}],
            'pairs': [] if together else [{'between': ['Slider', 'Stop'], 'clear_mm': 0}],
        })
    # No overlap at 0 or 0.2 mm. At 0.1 mm these 30 micron shims coincide.
    one = Box(0.03, 6, 4)
    other = Pos(0.10, 0, 0) * Box(0.03, 6, 4)
    # Both endpoint gaps exceed 1.60 mm but in the middle only 1.50 mm remains.
    return {'shims': run(one, other), 'together': run(one, other, True),
            'passing': run(Box(.1, .1, 5), Pos(.8, 1.6, 0) * Box(.1, .1, 5))}


if __name__ == '__main__':
    print(json.dumps({name: CASES[name]() for name in sys.argv[1:] or CASES}, allow_nan=False))
