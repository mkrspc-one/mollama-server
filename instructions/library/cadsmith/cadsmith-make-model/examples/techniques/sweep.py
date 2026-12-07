# TECHNIQUE: sweep a profile along a path. Use it for handles, pipes, wires, rails. Units: mm
from math import sin, cos, radians
from build123d import *

tube_r = 4

with BuildPart() as part:
    # 1. the PATH is a line made in BuildLine, with full 3D points (x, y, z).
    #    Here: straight up, a quarter arc through a middle point, straight along X.
    with BuildLine() as path:
        l1 = Line((0, 0, 0), (0, 0, 30))
        arc = ThreePointArc((0, 0, 30), (25 - 25 * cos(radians(45)), 0, 30 + 25 * sin(radians(45))), (25, 0, 55))
        l2 = Line((25, 0, 55), (60, 0, 55))
    # 2. the PROFILE is a sketch placed at the START of the path, facing along it.
    #    path.wires()[0] is the finished path as one wire; wire @ 0 is its start point and
    #    wire % 0 the direction there (@ and % do not work on the BuildLine itself).
    start_wire = path.wires()[0]
    with BuildSketch(Plane(origin=start_wire @ 0, z_dir=start_wire % 0)):
        Circle(radius=tube_r)
        Circle(radius=tube_r - 1.5, mode=Mode.SUBTRACT)     # hollow pipe; delete this line for a solid rod
    # 3. sweep() uses the profile and the path just made
    sweep()

result = part.part

# Other path pieces: Spline(p1, p2, p3), Helix(pitch, height, radius), CenterArc, ThreePointArc, Polyline.

export_step(result, "./output/sweep.step")
export_stl(result, "./output/sweep.stl")
