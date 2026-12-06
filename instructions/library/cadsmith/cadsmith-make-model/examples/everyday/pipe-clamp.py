# Pipe clamp half: half ring with two flat ears and a screw hole in each. Units: mm
from build123d import *

pipe_d = 32         # pipe outside diameter the clamp holds
wall = 4            # ring thickness
clamp_w = 15        # clamp width along the pipe (Y)
ear_len = 12        # how far each ear sticks out past the ring
ear_t = 4           # ear thickness
hole_d = 5          # screw hole diameter
# Sizes that work: pipe_d 10-120, wall 2-8, clamp_w 8-40, ear_len above 2 * hole_d, ear_t 3-8
inner_r = pipe_d / 2
outer_r = inner_r + wall
ear_span = 2 * (outer_r + ear_len)
cut_h = outer_r + 1
hole_x = outer_r + ear_len / 2

with BuildPart() as part:
    # profile in the XZ plane: the ring sits below z = 0, the ears hang from z = 0
    with BuildSketch(Plane.XZ):
        Circle(radius=outer_r)
        with Locations((0, -ear_t / 2)):
            Rectangle(ear_span, ear_t)
        Circle(radius=inner_r, mode=Mode.SUBTRACT)
        with Locations((0, cut_h / 2)):
            Rectangle(ear_span + 2, cut_h, mode=Mode.SUBTRACT)
    extrude(amount=clamp_w / 2, both=True)
    with Locations((hole_x, 0, 0), (-hole_x, 0, 0)):
        Hole(radius=hole_d / 2)

result = part.part

export_step(result, "./output/pipe-clamp.step")
export_stl(result, "./output/pipe-clamp.stl")
