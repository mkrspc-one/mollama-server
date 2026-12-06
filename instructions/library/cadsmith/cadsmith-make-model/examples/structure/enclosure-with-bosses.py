# Open box with four screw bosses inside the corners. Units: mm
from build123d import *

length = 80
width = 50
height = 30
wall = 2
boss_d = 7          # boss outer diameter
boss_h = 8          # boss height above the floor
pilot_d = 2.5       # screw hole in each boss
pilot_depth = 6     # depth of that hole
boss_gap = 1        # space between a boss and the side walls
# Sizes that work: length 30-200, width 20-150, height 15-80, wall 1.5-4, boss_d 5-10, pilot_depth below boss_h, boss_h below height - wall
bx = length / 2 - wall - boss_gap - boss_d / 2
by = width / 2 - wall - boss_gap - boss_d / 2
spots = ((bx, by), (-bx, by), (bx, -by), (-bx, -by))
cavity_h = height - wall + 1

with BuildPart() as part:
    with Locations((0, 0, height / 2)):
        Box(length, width, height)
    with Locations((0, 0, wall + cavity_h / 2)):
        Box(length - 2 * wall, width - 2 * wall, cavity_h, mode=Mode.SUBTRACT)
    for x, y in spots:
        with Locations((x, y, wall + boss_h / 2)):
            Cylinder(radius=boss_d / 2, height=boss_h + 0.5)
    for x, y in spots:
        with Locations((x, y, wall + boss_h - pilot_depth / 2 + 0.5)):
            Cylinder(radius=pilot_d / 2, height=pilot_depth + 1, mode=Mode.SUBTRACT)

result = part.part

export_step(result, "./output/enclosure-with-bosses.step")
export_stl(result, "./output/enclosure-with-bosses.stl")
