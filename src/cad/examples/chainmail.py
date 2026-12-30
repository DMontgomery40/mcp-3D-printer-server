"""Chainmail patch: rigid square links that pass through each other, printed in place
Use for: flexible printed fabric, a strap or a mat made of linked rigid pieces
Pattern: one link made from a rounded ring with two box cuts (two bars stay on the bed, two become bridges), then copied on a grid as a Compound of separate solids
Modelled on: NASA/JPL "space fabric" (https://www.jpl.nasa.gov/news/space-fabric-links-fashion-and-engineering) and Ed Nisley's printable chain mail (https://softsolder.com/2014/12/04/3d-printed-chain-mail-armor-cosplay-edition/)
Published sizes used: 2.4 mm = bar width, 6 threads of 0.40 mm (maker, https://softsolder.com/2014/12/04/3d-printed-chain-mail-armor-cosplay-edition/); JPL publishes no sizes; the other sizes are design choices
Concept: Interlinked rings printed as one layout. Each low bar passes below a neighbouring bridge. The vertical and lateral gaps must survive slicing, first-layer spread and bridge sag. The default clear bridge span is 7.2 mm. Print a short patch on the flat feet, then check that the links move and the gaps survive before repeating across a plate. Interlocking geometry does not establish strength or heat resistance.
What makes this good: The link pitch is derived from explicit clearances. Check the number of solids in CAD, then inspect the toolpaths at every crossing.
"""
from build123d import *
from math import sqrt

P = {
    "rows": 4,            # links along Y
    "cols": 4,            # links along X
    "link": 12.0,         # outside of one square link (must be at least 4 * bar + 3 * gap)
    "bar": 2.4,           # bar width, and the outside corner radius: 6 lines of 0.4
    "bar_t": 1.2,         # bar thickness: 6 layers
    "lift": 0.8,          # vertical clearance between a low bar and the bridge over it: 4 layers
    "gap": 0.7,           # horizontal clearance between a neighbour's post and this link's bars
    "top_r": 0.8,         # rounding of the raised bars, the side the hand feels
    "foot_chamfer": 0.3,  # chamfer on the bed edges
}

# Why the links cannot come apart. Take a link at the origin, unrotated, and its neighbour one pitch away on the diagonal
# (pitch = link - 2 * bar - gap = 6.5). This link's corner post spans 3.6 to 6.0 in X and Y; the neighbour's near bars and
# post span 0.5 to 2.9, so the neighbour's post stands INSIDE this ring's opening (-3.6 to 3.6) and this post stands inside
# the neighbour's. Each ring is closed, so the two are threaded like chain links: this link's low bar (z 0 to 1.2) runs
# under the neighbour's bridge (z from 2.0) and its own bridge runs over the neighbour's low bar. To separate, a bar would
# have to pass through a bar. Gaps, from those coordinates: post to bar 3.6 - 2.9 = 0.7; post to the next neighbour's post
# 0.5 - (-0.5) = 1.0; link to the link two pitches away 13.0 - 12.0 = 1.0; low bar to bridge 2.0 - 1.2 = 0.8. All above 0.4.

def link():
    s, b, t = P["link"], P["bar"], P["bar_t"]
    high = t + P["lift"]                                # underside of the bridges
    ring = extrude(RectangleRounded(s, s, b) - Rectangle(s - 2 * b, s - 2 * b), high + t)
    low_align = (Align.CENTER, Align.CENTER, Align.MIN)
    ring -= Pos(0, 0, t) * Box(s - 2 * b, 2 * s, high, align=low_align)    # bars along X keep only their bottom: feet on the bed
    ring -= Box(2 * s, s - 2 * b, high, align=low_align)                   # bars along Y keep only their top: bridges between the posts
    ring = fillet(ring.edges().group_by(Axis.Z)[-1], P["top_r"])           # soft raised bars
    return chamfer(ring.edges().group_by(Axis.Z)[0], P["foot_chamfer"])    # room for first-layer squash

def build():
    if any(type(P[k]) is not int or P[k] < 1 for k in ("rows", "cols")):
        raise ValueError("Use positive whole ring counts.")
    if min(P["lift"], P["gap"], P["bar"], P["bar_t"]) <= 0 or P["link"] < 4 * P["bar"] + 3 * P["gap"]:
        raise ValueError("Leave vertical clearance and room for the posts and all three gaps.")
    pitch = P["link"] - 2 * P["bar"] - P["gap"]         # diagonal neighbour spacing that leaves `gap` beside each post
    step = pitch * sqrt(2)                              # the same lattice turned 45 degrees is a plain square grid
    one = Rot(0, 0, 45) * link()
    return Compound([Pos(c * step, r * step, 0) * one for r in range(P["rows"]) for c in range(P["cols"])])
