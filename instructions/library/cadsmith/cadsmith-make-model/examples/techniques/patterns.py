# TECHNIQUE: repeat features in a ring (PolarLocations) or a grid (GridLocations). Units: mm
# There is NO polar_array, circular_pattern, linear_array, rectangular_array or grid_array.
from build123d import *

with BuildPart() as part:
    Cylinder(radius=40, height=8, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # PolarLocations(radius, count) puts `count` points on a circle of that radius, evenly spaced.
    # Anything made inside is repeated at every point.
    with BuildSketch(Plane.XY.offset(8)):
        with PolarLocations(radius=28, count=6):
            Circle(radius=4)
    extrude(amount=6)

    # holes in a ring, on the top face of the plate (z = 8)
    with Locations((0, 0, 8)):
        with PolarLocations(radius=15, count=5, start_angle=90):
            Hole(radius=2.5)

    # GridLocations(x_spacing, y_spacing, x_count, y_count) gives a grid of points centred on the origin
    with Locations((0, 0, 8)):
        with GridLocations(8, 8, 2, 2):
            Hole(radius=1.2, depth=4)

result = part.part

export_step(result, "./output/patterns.step")
export_stl(result, "./output/patterns.stl")
