# TECHNIQUE: a dome (top half of a sphere) added to a plate, and a dish (a sphere cap) cut into it. Units: mm
from build123d import *

plate_r = 30
plate_t = 8
dome_r = 22      # radius of the sphere the dome is cut from
dish_r = 12      # radius of the sphere that makes the dish

# DOME: a sphere & a box that covers only z >= 0 keeps the upper half.
# Outside a BuildPart a primitive is a plain solid, so + - & work on it.
upper_half = Box(100, 100, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
dome = Sphere(radius=dome_r) & upper_half

plate = Cylinder(radius=plate_r, height=plate_t, align=(Align.CENTER, Align.CENTER, Align.MIN))

# the dome's flat face sits on the plate's top face (z = plate_t), sunk 1 mm so it fuses
body = plate + Pos(0, 0, plate_t - 1) * dome

# DISH: subtract a sphere whose centre is a little above the dome's top, so only its
# lower cap bites into the surface. Cap depth = dish_r - (centre_height - top_height).
top_z = plate_t - 1 + dome_r
# Rot(90, 0, 0) turns the sphere's poles sideways, clear of the cut
dish = Pos(0, 0, top_z + dish_r - 5) * Rot(90, 0, 0) * Sphere(radius=dish_r)    # bites 5 mm deep
result = body - dish

export_step(result, "./output/dome-dish.step")
export_stl(result, "./output/dome-dish.stl")
