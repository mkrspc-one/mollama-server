# L-shaped wall bracket. Units: mm
from build123d import *

thickness = 3
width = 40          # along Y
base_length = 60    # lies flat on X
wall_height = 45    # stands up on Z
hole_d = 5

with BuildPart() as part:
    # flat arm and upright arm, fused at the corner
    with Locations((base_length / 2, 0, thickness / 2)):
        Box(base_length, width, thickness)
    with Locations((thickness / 2, 0, wall_height / 2)):
        Box(thickness, width, wall_height)
    # two holes down through the flat arm, from its top face
    with Locations((25, 0, thickness), (50, 0, thickness)):
        Hole(radius=hole_d / 2)
    # two holes through the upright arm, from its outer face (x = thickness)
    with Locations(Plane.YZ.offset(thickness)):
        with Locations((0, 20), (0, 36)):
            Hole(radius=hole_d / 2)

result = part.part

export_step(result, "./output/bracket.step")
export_stl(result, "./output/bracket.stl")
