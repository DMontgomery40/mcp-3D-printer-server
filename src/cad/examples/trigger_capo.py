"""Trigger capo for a steel-string acoustic guitar
Use for: a capo or a spring clamp squeezed with one hand; any two-lever clamp with a printed spring
Pattern: two rigid levers on one pivot with a printed hairpin spring; each profile drawn in the plane it bends in, extruded, edges chamfered; one script gives the assembled pose and the print plate
Modelled on: Kyser Quick-Change KG6 (https://kysermusical.com/products/acoustic-guitar-capo) and Dunlop Trigger 83CB (https://www.jimdunlop.com/37083002001-trigger-capo-acoustic/)
Published sizes used: 44.45 mm = Martin D-28 fingerboard width at the nut, 53.98 mm at the 12th fret (maker, https://www.martinguitar.com/guitars/standard-series/D-28.html), so 48 mm where a capo sits; 406.4 mm (16 in) = the D-28's published saddle radius, used for the bar's curve (maker, same page; the fingerboard radius itself is not on it); 29 to 74 N = clamp force measured on bought spring capos, too little buzzes and too much pulls sharp (G7th, https://www.g7th.com/force-testing-at-sheehans); 4.5 mm = M4 clearance hole (ISO 273 medium). The neck depth (23.5 mm, string tops to the back of the neck) is not published by the maker: measure the guitar.
Concept: Two levers rotate about a screw beside the guitar neck. The upper jaw follows the specified radius across the full bar and the lower jaw has a cradle. Check neck depth, pad compression and the string heights at the intended fret. The hairpin spring is modelled free for printing and, at the same length, in an assumed seated pose for assembly. Those shapes alone cannot predict force at the strings or strain through the opening stroke. Use pose "plate" for the two printable levers, and "assembled" only as a reference with pads. The levers print on their sides with a half-lap at the pivot. Inspect the gap and bearing faces. Fit the specified pivot and soft pads, and check that the spring recovers after a hold.
What makes this good: The pivot, pad thickness, crown and preload angle are independently editable.
"""
import math
from build123d import *

P = {
    "pose": "plate",            # "assembled": clamped on the neck, standing as used; "plate": both arms flat, as printed
    "neck_width": 48.0,         # fingerboard width where the capo sits (frets 1 to 7)
    "neck_depth": 23.5,         # string tops to the back of the neck there
    "board_radius": 406.4,      # fingerboard radius (16 in)
    "width": 16.0,              # capo width along the neck = print height of each arm
    "pad": 2.0,                 # soft pad on both jaws (TPU, or a bought silicone strip)
    "bar_tip": 6.0,             # string bar thickness at its free end
    "bar_root": 10.0,           # and at its root, where the bending moment is greatest
    "arm": 8.0,                 # thickness of the neck arm and the handles
    "pivot_out": 17.0,          # pivot centre: this far outside the bass edge of the fingerboard
    "pivot_down": 9.0,          # and this far below the string tops
    "pivot_d": 4.5,             # clearance hole for an M4 screw (ISO 273, medium)
    "lug_r": 8.0,               # pivot lug radius
    "handle": 54.0,             # handle length from the pivot
    "handle_deg": 30.0,         # each handle's angle from the horizontal, clamped
    "spring_t": 2.94,           # hairpin leg thickness: 7 lines of 0.42
    "spring_set": 36.0,         # degrees the free spring stands open about its bend beyond its seat: sets the nominal preload
    "edge": 1.2,                # chamfer on every long edge a hand or the guitar touches
    "gap": 0.3,                 # clearance between the arms at the pivot, and under each pad
}

def polar(c, r, deg):
    return (c[0] + r * math.cos(math.radians(deg)), c[1] + r * math.sin(math.radians(deg)))

def stroke(curve, w):           # a curve given width, with round ends
    return trace(curve, w) + Pos((curve @ 0).X, (curve @ 0).Y) * Circle(w / 2) + Pos((curve @ 1).X, (curve @ 1).Y) * Circle(w / 2)

def build():
    if P["pose"] not in ("plate", "assembled"):
        raise ValueError("Choose plate for printing or assembled for a pose check.")
    W, pad, half, arm, H, g = P["neck_width"], P["pad"], P["neck_width"] / 2, P["arm"], P["width"], P["gap"]
    piv = (W + P["pivot_out"], -P["pivot_down"])
    lug = Pos(*piv) * Circle(P["lug_r"])

    # upper arm: string bar (thickest at its root), shoulder down to the pivot, handle up and out
    x0, x1 = -3.0, W + 3.0
    # Use the full chord, including the overhang on both sides of the board.
    radius, chord_half = P["board_radius"], (x1 - x0)/2
    if radius <= chord_half:
        raise ValueError("The fingerboard radius must exceed half the curved bar width.")
    def crown(half_width):
        return half_width**2 / (radius + math.sqrt(radius**2 - half_width**2))
    sag = crown(chord_half)
    under = ThreePointArc((x0, pad - sag), (half, pad), (x1, pad - sag))        # follows the fingerboard radius
    over = Spline((x1, pad + P["bar_root"]), (half, pad + (P["bar_tip"] + P["bar_root"]) / 2 + 0.8), (x0, pad + P["bar_tip"]))
    bar = make_face([under, Line(under @ 1, over @ 0), over, Line(over @ 1, under @ 0)])
    bar = fillet(bar.vertices().sort_by(Axis.X)[:2], 2.5)                        # round the free tip
    shoulder = stroke(Spline((x1 - 5, pad + P["bar_root"] / 2), (x1 + 5, pad + 2), piv), P["bar_root"])
    up_tip = polar(piv, P["handle"], P["handle_deg"])
    upper = [bar, shoulder, lug, stroke(Spline(piv, polar(piv, P["handle"] * 0.5, P["handle_deg"] + 6), up_tip), arm) + Pos(*up_tip) * Circle(arm * 0.8)]

    # lower arm: an elliptical C round the back of the neck to a cradle under its centre, handle down and out
    cx, cy = half, -2.5
    a, b = half + 3.0 + arm / 2, P["neck_depth"] + cy + pad + arm / 2            # the C's centre line
    ell = lambda t, da=0.0: (cx + (a + da) * math.cos(math.radians(t)), cy + (b + da) * math.sin(math.radians(t)))
    lo_tip = polar(piv, P["handle"], -P["handle_deg"])
    cradle = stroke(Spline(piv, *[ell(t) for t in range(-30, -119, -11)]), arm)
    lower = [cradle, lug, stroke(Spline(piv, polar(piv, P["handle"] * 0.5, -P["handle_deg"] - 6), lo_tip), arm) + Pos(*lo_tip) * Circle(arm * 0.8)]

    # hairpin spring, part of the lower arm, in the wedge between the handles: from the lower handle's tip in
    # towards the pivot, round a bend, and out to bear under the upper handle. Both legs bend in the print plane.
    t, rb = P["spring_t"], 6.0
    bend = polar(piv, 28.0, 0)
    seat_deg = P["handle_deg"] - math.degrees(math.asin((arm / 2 + t / 2 + g) / (P["handle"] - 8)))
    root = polar(piv, P["handle"] - 2, -P["handle_deg"] + 4)
    nose = polar(piv, P["handle"] - 8, seat_deg)                                 # seated, under the upper handle
    def tangent(pt, sign):
        dx, dy = pt[0] - bend[0], pt[1] - bend[1]
        d = math.hypot(dx, dy)
        if d <= rb:
            raise ValueError("Spring leg anchor sits inside the bend radius.")
        return (math.degrees(math.atan2(dy, dx)) + sign * math.degrees(math.acos(rb / d))) % 360
    ang_lo, ang_up = tangent(root, -1), tangent(nose, 1)
    span = (ang_lo - ang_up) % 360
    if P["pose"] == "plate":                                                      # free: opened about its bend, its centreline as long as when seated
        opened, seated = math.radians(P["spring_set"]), polar(bend, rb, ang_up)
        reach = math.dist(seated, nose) + rb * opened
        way = math.degrees(math.atan2(nose[1] - seated[1], nose[0] - seated[0])) + P["spring_set"]
        ang_up, span = ang_up + P["spring_set"], span - P["spring_set"]
        if span <= 0:
            raise ValueError("Reduce spring_set: the free spring would open past straight.")
        nose = polar(polar(bend, rb, ang_up), reach, way)
    lo_b, up_b = polar(bend, rb, ang_lo), polar(bend, rb, ang_up)
    mid_b = polar(bend, rb, ang_up + span / 2)
    hairpin = stroke(Line(root, lo_b), t) + stroke(ThreePointArc(lo_b, mid_b, up_b), t) + stroke(Line(up_b, nose), t)

    # solids: extrude, round the long edges, then halve each arm at the pivot (a half-lap) so both print flat
    hole = Pos(*piv) * Circle(P["pivot_d"] / 2)
    lap = Pos(*piv) * Circle(P["lug_r"] + 5.0)
    def solid(outlines, keep_low, spring=None):
        # Bevel the simple outlines before combining them. The intersections
        # can leave sub-millimetre edges which cannot take the specified bevel.
        def beveled(part):
            blank = extrude(part, H)
            ends = blank.edges().group_by(Axis.Z)
            return chamfer(ends[0] + ends[-1], P["edge"])
        body = beveled(outlines[0])
        for section in outlines[1:]:
            body += beveled(section)
        body -= extrude(hole, H)
        if spring:              # the spring keeps square edges: it is thinner than two chamfers
            body += extrude(spring, H)
        cut = extrude(lap, H / 2 + g / 2 + 1)
        return body - (Pos(0, 0, H / 2 - g / 2) * cut if keep_low else Pos(0, 0, -1) * cut)
    upper3, lower3 = solid(upper, False), solid(lower, True, hairpin)

    if P["pose"] == "plate":    # as printed: each arm on its side, the upper one turned over so its half-lap is on the bed
        flipped = Pos(0, 0, H) * Rot(180, 0, 0) * upper3
        dy = lower3.bounding_box().max.Y - flipped.bounding_box().min.Y + 10.0
        on_plate = Pos(0, dy, 0) * flipped
        lower3.label, on_plate.label = "spring lever", "string lever"
        return Compound(children=[lower3, on_plate])
    # soft pads, shown in place: under the bar on the strings, and in the cradle on the back of the neck
    sag = crown(chord_half - 1)
    string_pad = make_face([ThreePointArc((x0 + 1, -sag), (half, 0), (x1 - 1, -sag)), Line((x1 - 1, -sag), (x1 - 1, pad - sag - g)),
                            ThreePointArc((x1 - 1, pad - sag - g), (half, pad - g), (x0 + 1, pad - sag - g)), Line((x0 + 1, pad - sag - g), (x0 + 1, -sag))])
    neck_pad = trace(Spline(*[ell(t, -arm / 2 - pad / 2 - g) for t in range(-112, -67, 11)]), pad)
    pads = [Pos(0, 0, 1) * extrude(s, H - 2) for s in (string_pad, neck_pad)]
    return Pos(0, 0, 40) * Rot(90, 0, 0) * Compound([upper3, lower3, *pads])   # stand it up: the neck runs along Y
