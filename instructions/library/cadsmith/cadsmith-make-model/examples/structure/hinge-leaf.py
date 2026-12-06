# One hinge leaf: flat plate, barrel with a pin hole, notches for the other leaf's knuckles, screw holes. Units: mm
from build123d import *

leaf_len = 60       # along the barrel (Y)
leaf_w = 28         # plate width from the barrel axis (X)
thickness = 2       # plate thickness
knuckle_d = 8       # barrel diameter
pin_d = 3           # pin hole diameter
knuckles = 5        # knuckles in the whole hinge, this leaf keeps the 1st, 3rd, 5th
gap = 0.4           # clearance at each notch
screws = 3          # screw holes in a row
screw_d = 3.5       # screw hole diameter
head_d = 7          # countersink diameter
# Sizes that work: leaf_len 30-150, leaf_w 15-60, thickness 1-4, knuckle_d 5-14 (above thickness and pin_d + 3), knuckles 3-9 odd, screws 2-5
k_len = leaf_len / knuckles
hole_x = (knuckle_d / 2 + leaf_w) / 2
hole_ys = [-leaf_len / 2 + (i + 0.5) * leaf_len / screws for i in range(screws)]
notch_ys = [-leaf_len / 2 + (i + 0.5) * k_len for i in range(1, knuckles, 2)]
notch_x0 = -knuckle_d / 2 - 1               # notch spans the barrel and the plate next to it
notch_x1 = knuckle_d / 2

with BuildPart() as part:
    with BuildSketch(Plane.XZ):
        with Locations((leaf_w / 2, thickness / 2)):
            Rectangle(leaf_w, thickness)
        with Locations((0, knuckle_d / 2)):
            Circle(radius=knuckle_d / 2)
            Circle(radius=pin_d / 2, mode=Mode.SUBTRACT)
    extrude(amount=leaf_len / 2, both=True)
    with Locations(*[((notch_x0 + notch_x1) / 2, y, knuckle_d / 2) for y in notch_ys]):
        Box(notch_x1 - notch_x0, k_len + 2 * gap, knuckle_d + 2, mode=Mode.SUBTRACT)
    with Locations(*[(hole_x, y, thickness) for y in hole_ys]):
        CounterSinkHole(radius=screw_d / 2, counter_sink_radius=head_d / 2)

result = part.part

export_step(result, "./output/hinge-leaf.step")
export_stl(result, "./output/hinge-leaf.stl")
