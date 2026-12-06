# Square housing with a seat for a ball bearing and a mounting flange. Units: mm
from build123d import *

bearing_od = 22     # bearing outer diameter (608 bearing)
bearing_width = 7   # bearing width
clearance = 0.1     # seat is this much wider than the bearing
wall = 8            # wall around the seat
shoulder = 3        # floor under the bearing
through_d = 16      # shaft hole through the floor, between shaft and bearing_od - 2
flange_len = 70     # mounting flange length along X
flange_t = 4        # flange thickness
hole_d = 5          # mounting hole diameter
# Sizes that work: bearing_od 10-80, bearing_width 4-25, wall 4-15, flange_len at least housing width + 4 * hole_d
housing_w = bearing_od + 2 * wall
housing_h = bearing_width + shoulder
seat_d = bearing_od + clearance
ear = (flange_len - housing_w) / 2      # flange part beside the housing
hole_x = housing_w / 2 + ear / 2

with BuildPart() as part:
    with Locations((0, 0, housing_h / 2)):
        Box(housing_w, housing_w, housing_h)
    with Locations((0, 0, flange_t / 2)):
        Box(flange_len, housing_w, flange_t)
    with Locations((0, 0, housing_h - bearing_width / 2 + 0.5)):
        Cylinder(radius=seat_d / 2, height=bearing_width + 1, mode=Mode.SUBTRACT)
    with Locations((0, 0, housing_h / 2)):
        Cylinder(radius=through_d / 2, height=housing_h + 2, mode=Mode.SUBTRACT)
    with Locations((hole_x, 0, flange_t), (-hole_x, 0, flange_t)):
        Hole(radius=hole_d / 2)

result = part.part

export_step(result, "./output/ball-bearing-housing.step")
export_stl(result, "./output/ball-bearing-housing.stl")
