# Spacer (standoff), hex or round, with a through hole. Units: mm
from build123d import *
from math import cos, pi

hex_shape = True    # True for a hex spacer, False for a round one
across = 6          # across flats (hex) or diameter (round)
height = 10         # spacer length
hole_d = 3.2        # through hole diameter
# Sizes that work: across 4-20, height 3-60, hole_d below across - 1.5
corner_r = across / (2 * cos(pi / 6))   # hexagon corner radius

with BuildPart() as part:
    with BuildSketch():
        if hex_shape:
            RegularPolygon(radius=corner_r, side_count=6)
        else:
            Circle(radius=across / 2)
    extrude(amount=height)
    with Locations((0, 0, height / 2)):
        Cylinder(radius=hole_d / 2, height=height + 2, mode=Mode.SUBTRACT)

result = part.part

export_step(result, "./output/standoff.step")
export_stl(result, "./output/standoff.stl")
