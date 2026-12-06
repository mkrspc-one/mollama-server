# L-shaped bracket with a triangular gusset in the middle and four holes. Units: mm
from build123d import *

thickness = 4
width = 50          # along Y
base_length = 60    # flat arm along X
wall_height = 60    # upright arm along Z
gusset_length = 35  # gusset reach along the base
gusset_height = 35  # gusset reach up the wall
gusset_t = 5        # gusset thickness
hole_d = 5
# Sizes that work: thickness 2-8, width 25-100, arms 30-150, gusset up to arm length - thickness, gusset_t below width / 2 - hole_d
hole_y = width / 4              # two columns of holes, either side of the gusset
base_hole_x = (thickness + gusset_length + base_length) / 2
wall_hole_z = (thickness + gusset_height + wall_height) / 2

with BuildPart() as part:
    with Locations((base_length / 2, 0, thickness / 2)):
        Box(base_length, width, thickness)
    with Locations((thickness / 2, 0, wall_height / 2)):
        Box(thickness, width, wall_height)
    # gusset: triangle in the XZ plane, centred on y = 0, starting inside both arms
    with BuildSketch(Plane.XZ):
        with BuildLine():
            Polyline([(thickness / 2, thickness / 2),
                      (thickness + gusset_length, thickness / 2),
                      (thickness / 2, thickness + gusset_height)], close=True)
        make_face()
    extrude(amount=gusset_t / 2, both=True)
    with Locations((base_hole_x, hole_y, thickness), (base_hole_x, -hole_y, thickness)):
        Hole(radius=hole_d / 2)
    with Locations(Plane.YZ.offset(thickness)):
        with Locations((hole_y, wall_hole_z), (-hole_y, wall_hole_z)):
            Hole(radius=hole_d / 2)

result = part.part

export_step(result, "./output/angle-bracket-gusset.step")
export_stl(result, "./output/angle-bracket-gusset.stl")
