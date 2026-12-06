# V-groove pulley with a bore, revolved from one profile. Units: mm
from build123d import *

outer_d = 50        # rim diameter
width = 16          # pulley width along Z
bore_d = 10         # centre hole diameter
groove_depth = 0.12 * outer_d    # how deep the V goes
groove_top_w = 0.6 * width       # groove width at the rim, below width - 4
groove_bottom_w = 0.2 * width    # groove width at the bottom
# Sizes that work: outer_d 20-200, width 8-40, bore_d below outer_d - 2 * groove_depth - 6
outer_r = outer_d / 2
bore_r = bore_d / 2
bottom_r = outer_r - groove_depth
mid = width / 2
flange = (width - groove_top_w) / 2

with BuildPart() as part:
    with BuildSketch(Plane.XZ):
        with BuildLine():
            Polyline([(bore_r, 0), (outer_r, 0), (outer_r, flange),
                      (bottom_r, mid - groove_bottom_w / 2),
                      (bottom_r, mid + groove_bottom_w / 2),
                      (outer_r, width - flange), (outer_r, width),
                      (bore_r, width)], close=True)
        make_face()
    revolve(axis=Axis.Z, revolution_arc=360)

result = part.part

export_step(result, "./output/pulley.step")
export_stl(result, "./output/pulley.stl")
