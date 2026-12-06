# Two spur gears meshing at the right centre distance, two bodies. Units: mm
from build123d import *
from math import cos, sin, pi

teeth_1 = 16        # teeth on the first gear
teeth_2 = 32        # teeth on the second gear
module = 2          # tooth size, the same for both gears
thickness = 8       # gear width along Z
bore_1 = 6          # bore of the first gear
bore_2 = 8          # bore of the second gear
# Sizes that work: teeth 12-80 each, module 0.5-5, thickness 2-30, bores below (teeth - 3) * module
addendum = 1.0      # tooth height above the pitch circle, in modules
dedendum = 1.25     # tooth depth below the pitch circle, in modules
root_half = 0.32    # tooth half width at the root, as a share of one tooth step
tip_half = 0.14     # tooth half width at the tip, same unit

centre_distance = (teeth_1 + teeth_2) * module / 2

def make_gear(teeth, cx, phase, bore_d):
    pitch_r = teeth * module / 2
    tip_r = pitch_r + addendum * module
    root_r = pitch_r - dedendum * module
    step = 2 * pi / teeth
    points = []
    for i in range(teeth):
        for r, f in ((root_r, -root_half), (tip_r, -tip_half),
                     (tip_r, tip_half), (root_r, root_half)):
            a = phase + (i + f) * step
            points.append((cx + r * cos(a), r * sin(a)))
    with BuildPart() as g:
        with BuildSketch():
            with BuildLine():
                Polyline(points, close=True)
            make_face()
            with Locations((cx, 0)):
                Circle(radius=bore_d / 2, mode=Mode.SUBTRACT)
        extrude(amount=thickness)
    return g.part

# gear 1 has a tooth pointing at gear 2; gear 2 has a gap pointing back at gear 1
gear_1 = make_gear(teeth_1, 0, 0, bore_1)
gear_2 = make_gear(teeth_2, centre_distance, pi + pi / teeth_2, bore_2)

result = Compound([gear_1, gear_2])

export_step(result, "./output/gear-pair.step")
export_stl(result, "./output/gear-pair.stl")
