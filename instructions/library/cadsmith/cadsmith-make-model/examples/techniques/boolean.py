# TECHNIQUE: join, cut and intersect solids with + - & (and Mode inside a BuildPart). Units: mm
# There is NO union(a, b), cut(a, b), difference() or intersect(a, b). Use the operators.
from build123d import *

size = 40
hole_r = 8

# Outside a BuildPart a solid is made by calling the class directly.
block = Box(size, size, size)
ball = Sphere(radius=size * 0.62)
bar = Box(10, size * 2, 10)

# a & b keeps only the space BOTH occupy (here: a block with its corners rounded off by the ball)
rounded = block & ball
# a - b removes b from a (a bar-shaped channel through the block)
channel = rounded - bar
# a + b fuses two solids into one
# Pos(x, y, z) * solid moves a solid; there is no translate()
knob = Pos(0, 0, size / 2 - 1) * Cylinder(radius=hole_r, height=12)
joined = channel + knob

# Always end with ONE solid. Take the largest if a boolean left pieces: joined.solids().sort_by(SortBy.VOLUME)[-1]
result = joined

# The same ideas inside a BuildPart use mode=: Mode.ADD (default), Mode.SUBTRACT, Mode.INTERSECT.
# with BuildPart() as p:
#     Box(size, size, size)
#     Cylinder(radius=hole_r, height=size * 2, mode=Mode.SUBTRACT)

export_step(result, "./output/boolean.step")
export_stl(result, "./output/boolean.stl")
