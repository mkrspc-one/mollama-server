# Hex nut with a plain round hole (no thread). Units: mm
from build123d import *
from math import cos, pi

d = 8               # bolt diameter it fits (M8)
# Sizes that work: d 3-24
across_ratio = 1.6  # across flats as a multiple of d
height_ratio = 0.8  # nut height as a multiple of d
hole_clearance = 0.2    # hole is this much wider than d

across_flats = across_ratio * d
height = height_ratio * d
corner_r = across_flats / (2 * cos(pi / 6))
hole_d = d + hole_clearance

with BuildPart() as part:
    with BuildSketch():
        RegularPolygon(radius=corner_r, side_count=6)
    extrude(amount=height)
    with Locations((0, 0, height / 2)):
        Cylinder(radius=hole_d / 2, height=height + 2, mode=Mode.SUBTRACT)

result = part.part

export_step(result, "./output/hex-nut.step")
export_stl(result, "./output/hex-nut.stl")
