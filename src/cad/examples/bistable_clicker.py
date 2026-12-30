"""Pocket clicker: a bistable double curved beam in a closed frame
Use for: a fidget or clicker; any part that must snap between two stable positions
Pattern: a computed 2D curve (cosine beam from a formula) made into a face, extruded flat with a filleted frame round it
Modelled on: Qiu, Lang and Slocum (2004), A Curved-Beam Bistable Mechanism, pp. 137–146, especially Fig. 6 and Eq. 46 (https://bdml.stanford.edu/twiki/pub/Main/PerchingPapers/bistable_beams.pdf#page=5)
Published sizes used: The ideal clamped cosine profile with its asymmetric mode suppressed needs rise/thickness above 4/√3 (about 2.31). Dimensions and stop positions are design choices.
Concept: Two initially curved beams share a central thumb pad. The second beam resists pad rotation and the rails limit spreading under thrust. The shuttle width, moving end walls, higher modes, print direction and polymer response can change the snap, strain and equilibrium positions. The stops set travel, without establishing preload or a second stable position. Print flat so bending is mostly in the layer plane. Measure force through the stroke and check both unloaded positions and return after cycling.
What makes this good: A shared shuttle couples the beams. The script checks the ideal shape ratio separately from the estimate of maximum strain.
"""
import math
from build123d import *

P = {
    "line_w": 0.42,        # one extrusion line
    "beam_lines": 3,       # nominal beam thickness in whole extrusion lines
    "rise_ratio": 3.0,     # rise / thickness in the ideal profile
    "span": 80.0,          # beam length between the end walls; longer is softer and strains the plastic less
    "beam_h": 7.0,         # beam height off the bed; taller is stiffer and resists thumb-pad tipping
    "beam_pitch": 12.0,    # distance between the two beams; separation to resist shuttle rotation
    "travel_ratio": 1.65,  # stop travel as a multiple of the initial rise
    "stop_gap": 0.4,       # print-in-place gap between the shuttle and the stop it is printed against
    "stop_len": 2.0,       # how far each travel stop stands out from its rail
    "shuttle_w": 14.0,     # shuttle and thumb pad width along the beams
    "shuttle_lip": 1.0,    # shuttle material beyond each beam so the beams are fully buried in it
    "pad_h": 10.0,         # top of the thumb pad above the bed (1.0 above the frame to limit Z-twist)
    "frame_h": 9.0,        # frame thickness
    "rail_w": 7.0,         # the two long rails that carry the beam thrust in tension
    "wall_w": 8.0,         # the two end walls the beams are clamped in
    "corner_r": 16.0,      # outside corner radius in plan, so it sits in a closed hand
    "edge_round": 3.5,     # fillet on the frame's top outside edge
    "lanyard_d": 4.0,      # keyring hole through one end wall
    "bed_chamfer": 1.0,    # chamfer on the bed side (a fillet touching the bed prints as a ragged overhang)
}


def cosine_beam(y0, span, rise, t):
    """Face of one beam: centreline y = rise/2 * (1 + cos(2 pi x / span)), thickness t measured along the normal."""
    def side(sign):
        pts = []
        for i in range(25):
            x = span * (i / 24 - 0.5)
            slope = -math.pi * rise / span * math.sin(2 * math.pi * x / span)
            n = math.hypot(1, slope)
            y = y0 + rise / 2 * (1 + math.cos(2 * math.pi * x / span))
            pts.append((x - sign * t / 2 * slope / n, y + sign * t / 2 / n))
        return Spline(*pts)
    upper, lower, bury = side(1), side(-1), Vector(1, 0)    # each end runs 1 mm into its wall so it fuses solidly
    right = Polyline(upper @ 1, (upper @ 1) + bury, (lower @ 1) + bury, lower @ 1)
    left = Polyline(lower @ 0, (lower @ 0) - bury, (upper @ 0) - bury, upper @ 0)
    return make_face([upper, right, lower, left])


def ideal_beam(t, rise, span):
    """Qiu et al. Eq. 46 with the axial contribution retained.
    Assumes rigid walls, constrained rotation and a shallow, slender beam.
    """
    if min(t, rise, span) <= 0 or rise / t <= 4 / math.sqrt(3):
        raise ValueError("The clamped cosine model needs positive dimensions and rise/thickness above 4/√3.")
    return math.pi**2 * (2 * t * rise + 4 * t**2 / 3) / span**2


def build():
    if type(P["beam_lines"]) is not int or P["beam_lines"] < 1:
        raise ValueError("Use a positive whole number of beam lines.")
    t = P["beam_lines"] * P["line_w"]
    rise = P["rise_ratio"] * t
    strain = ideal_beam(t, rise, P["span"])
    free_span = P["span"] - P["shuttle_w"]
    print(f"Ideal cosine beam strain estimate: {100 * strain:.2f} %. Snap, stop preload and recovery unverified.")
    if free_span > 0:
        print(f"Rigid-shuttle free-span bound ({free_span:g} mm): {100 * ideal_beam(t, rise, free_span):.2f} %.")
    travel = P["travel_ratio"] * rise
    span, pitch, lip = P["span"], P["beam_pitch"], P["shuttle_lip"]

    if P["stop_gap"] <= 0 or travel <= 0 or pitch <= t or P["shuttle_w"] >= span:
        raise ValueError("Separate the beams and stops and leave a flexible span beside the shuttle.")

    # Two beams (ends at y = 0 and y = pitch, bowed towards +Y as printed) and the shuttle that ties their centres.
    beams = cosine_beam(0, span, rise, t) + cosine_beam(pitch, span, rise, t)
    sh_lo, sh_hi = rise - t / 2 - lip, pitch + rise + t / 2 + lip
    shuttle = Pos(0, (sh_lo + sh_hi) / 2) * RectangleRounded(P["shuttle_w"], sh_hi - sh_lo, 5)

    # Window: room for the printed position, the stop gap, and the travel to the other stop.
    win_lo, win_hi = sh_lo - travel - P["stop_len"], sh_hi + P["stop_gap"] + P["stop_len"]
    win_mid, win_h = (win_lo + win_hi) / 2, win_hi - win_lo
    window = Pos(0, win_mid) * RectangleRounded(span, win_h, 4)
    stop = Rectangle(P["shuttle_w"], P["stop_len"] + 1)        # 1 mm buried in the rail
    stops = Pos(0, win_hi - P["stop_len"] / 2 + 0.5) * stop + Pos(0, win_lo + P["stop_len"] / 2 - 0.5) * stop

    # Closed frame: round the outside like a pebble BEFORE cutting the window, so only outside edges are touched.
    outline = RectangleRounded(span + 2 * P["wall_w"], win_h + 2 * P["rail_w"], P["corner_r"])
    slab = extrude(Pos(0, win_mid) * outline, P["frame_h"])
    slab = fillet(slab.edges().group_by(Axis.Z)[-1], P["edge_round"])
    slab = chamfer(slab.edges().group_by(Axis.Z)[0], P["bed_chamfer"])
    lanyard = Pos(-(span + P["wall_w"]) / 2, win_mid) * Circle(P["lanyard_d"] / 2)
    frame = slab - extrude(window + lanyard, P["frame_h"]) + extrude(stops, P["beam_h"])

    # Thumb pad: the shuttle carried up above the frame, with a domed top edge for the thumb.
    pad = extrude(shuttle, P["pad_h"])
    pad = fillet(pad.edges().group_by(Axis.Z)[-1], 3.0)
    ribs = [Pos(0, (sh_lo + sh_hi) / 2 + dy, P["pad_h"]) * Box(P["shuttle_w"], 1.2, 1.2) for dy in (-4, 0, 4)]
    return frame + extrude(beams, P["beam_h"]) + (pad - ribs)     # ribs across the push direction for thumb grip
