# TECHNIQUE: work at an angle: a plate tilted back and joined to a base. Units: mm
# Pattern: build the plate flat and straight, then turn it with Rot about the edge it should pivot on.
from math import radians, cos, sin
from build123d import *

base_l = 60
base_w = 40
base_t = 6
plate_l = 50      # length of the tilted plate
plate_t = 4
tilt = 25         # degrees back from vertical

with BuildPart() as part:
    Box(base_l, base_w, base_t, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # Build the plate standing upright, with its bottom edge on the origin line (align MIN on Z).
    plate = Box(plate_l, plate_t, base_w - 8, align=(Align.CENTER, Align.MIN, Align.MIN))
    # Turn it about the X axis (Rot's first value) by tilt degrees. The pivot is the world origin,
    # so the bottom edge stays at y = 0, z = 0.
    tilted = Rot(-tilt, 0, 0) * plate
    # Move the pivot line up to the slab (z = base_t - 1 so it sinks in and fuses) and back from the front.
    placed = Pos(0, -10, base_t - 1) * tilted
    add(placed)          # add() puts a ready-made solid into the BuildPart

result = part.part

# A foot point of the tilted plate is found with sin and cos: a point `d` up the plate sits at
# y = d * sin(tilt), z = d * cos(tilt) (from its pivot).
foot = (plate_l * sin(radians(tilt)), plate_l * cos(radians(tilt)))

export_step(result, "./output/tilted-plate.step")
export_stl(result, "./output/tilted-plate.stl")
