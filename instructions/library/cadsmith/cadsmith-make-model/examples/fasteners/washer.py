# Flat round washer. Units: mm
from build123d import *

inner_d = 8.4       # hole diameter, a little over the bolt
outer_d = 1.9 * inner_d  # outside diameter, 1.8-3 times inner_d
thickness = 1.6
# Sizes that work: inner_d 2-30, thickness 0.3-6

with BuildPart() as part:
    Cylinder(radius=outer_d / 2, height=thickness)
    Cylinder(radius=inner_d / 2, height=thickness + 1, mode=Mode.SUBTRACT)

result = part.part

export_step(result, "./output/washer.step")
export_stl(result, "./output/washer.stl")
