# Plate with rounded corners and four mounting holes. Units: mm
from build123d import *

length = 100
width = 60
thickness = 4
corner_radius = 6
hole_d = 4
hole_inset = 6      # hole centre distance from each edge

hx = length / 2 - hole_inset
hy = width / 2 - hole_inset

with BuildPart() as part:
    with BuildSketch():
        RectangleRounded(length, width, radius=corner_radius)
        with Locations((hx, hy), (-hx, hy), (hx, -hy), (-hx, -hy)):
            Circle(radius=hole_d / 2, mode=Mode.SUBTRACT)
    extrude(amount=thickness)

result = part.part

export_step(result, "./output/rounded-plate.step")
export_stl(result, "./output/rounded-plate.stl")
