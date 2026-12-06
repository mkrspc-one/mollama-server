# Open box and a separate lid that fits it. Units: mm
from build123d import *

length = 60
width = 40
height = 25
wall = 2
clearance = 0.2     # gap so the lid lip slides in
lip_height = 3

with BuildPart() as box:
    with Locations((0, 0, height / 2)):
        Box(length, width, height)
    # cavity, taller than needed so it opens the top
    cavity_h = height - wall + 1
    with Locations((0, 0, wall + cavity_h / 2)):
        Box(length - 2 * wall, width - 2 * wall, cavity_h, mode=Mode.SUBTRACT)

with BuildPart() as lid:
    # lid is placed beside the box, not on it
    with Locations((0, width + 10, wall / 2)):
        Box(length, width, wall)
    with Locations((0, width + 10, wall + lip_height / 2)):
        Box(length - 2 * wall - 2 * clearance,
            width - 2 * wall - 2 * clearance, lip_height)

result = Compound([box.part, lid.part])

export_step(result, "./output/box-with-lid.step")
export_stl(result, "./output/box-with-lid.stl")
