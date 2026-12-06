# Spur gear with straight-sided teeth and a bore. Units: mm
from build123d import *
from math import cos, sin, pi

teeth = 20          # number of teeth
module = 2          # tooth size = pitch diameter / teeth
thickness = 8       # gear width along Z
bore_d = 8          # centre hole diameter
# Sizes that work: teeth 12-80, module 0.5-5, thickness 2-30, bore_d below (teeth - 3) * module
addendum = 1.0      # tooth height above the pitch circle, in modules
dedendum = 1.25     # tooth depth below the pitch circle, in modules
root_half = 0.32    # tooth half width at the root, as a share of one tooth step
tip_half = 0.14     # tooth half width at the tip, same unit

pitch_r = teeth * module / 2
tip_r = pitch_r + addendum * module
root_r = pitch_r - dedendum * module
step = 2 * pi / teeth

points = []
for i in range(teeth):
    for r, f in ((root_r, -root_half), (tip_r, -tip_half),
                 (tip_r, tip_half), (root_r, root_half)):
        a = (i + f) * step
        points.append((r * cos(a), r * sin(a)))

with BuildPart() as part:
    with BuildSketch():
        with BuildLine():
            Polyline(points, close=True)
        make_face()
        Circle(radius=bore_d / 2, mode=Mode.SUBTRACT)
    extrude(amount=thickness)

result = part.part

export_step(result, "./output/spur-gear.step")
export_stl(result, "./output/spur-gear.stl")
