# TECHNIQUE: maths in a script: place a shape at an angle with sin and cos. Units: mm
# import only what you use. Angles for sin and cos are in RADIANS: radians(deg) converts.
from math import sin, cos, pi, radians
from build123d import *

ring_r = 25       # distance of each peg from the centre
pegs = 7
peg_r = 4
disc_t = 6

with BuildPart() as part:
    Cylinder(radius=34, height=disc_t, align=(Align.CENTER, Align.CENTER, Align.MIN))

    for i in range(pegs):
        angle = 2 * pi * i / pegs               # evenly spaced, in radians
        x = ring_r * cos(angle)
        y = ring_r * sin(angle)
        height = 10 + 2 * i                     # each peg a little taller
        with Locations((x, y, disc_t - 1)):
            Cylinder(radius=peg_r, height=height, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # one more peg 30 degrees from the X axis, written in degrees
    a = radians(30)
    with Locations((10 * cos(a), 10 * sin(a), disc_t - 1)):
        Box(5, 5, 12, align=(Align.CENTER, Align.CENTER, Align.MIN))

result = part.part

# Name the sizes at the top; compute the rest. For a ring of equal parts PolarLocations is shorter
# (patterns.py); use sin and cos when each part differs (height, size) or the path is not a circle.

export_step(result, "./output/maths-angle.step")
export_stl(result, "./output/maths-angle.stl")
