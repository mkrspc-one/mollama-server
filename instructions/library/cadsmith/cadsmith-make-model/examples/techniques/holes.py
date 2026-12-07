# TECHNIQUE: holes. Through, counterbored, countersunk, and a row of them. Units: mm
from build123d import *

t = 10   # plate thickness

with BuildPart() as part:
    Box(100, 40, t, align=(Align.CENTER, Align.CENTER, Align.MIN))
    top = t   # the holes below start from the top face, z = t

    # Hole(radius=...) drills down from wherever it is placed. Place it ON the top face.
    with Locations((-40, 0, top)):
        Hole(radius=3)                                       # through hole

    with Locations((-20, 0, top)):
        CounterBoreHole(radius=3, counter_bore_radius=6, counter_bore_depth=4)

    with Locations((0, 0, top)):
        CounterSinkHole(radius=3, counter_sink_radius=6)     # cone head, 90 degrees

    # A row of holes: give Locations several points, or use a loop of points
    row = [(x, 0, top) for x in (20, 30, 40)]
    with Locations(*row):                                    # * unpacks the list
        Hole(radius=2, depth=6)                              # blind: depth stops it short

result = part.part

# Without a depth a Hole goes all the way through. The keyword is radius, not diameter or d.
# For a hole in a side face use Plane: with Locations(Plane.YZ.offset(x)): Hole(radius=...) (see bracket.py).

export_step(result, "./output/holes.step")
export_stl(result, "./output/holes.stl")
