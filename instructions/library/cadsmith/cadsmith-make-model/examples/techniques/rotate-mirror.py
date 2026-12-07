# TECHNIQUE: turn and mirror a part. Rot(x, y, z) turns by degrees, Pos moves, mirror() copies across a plane. Units: mm
# There is NO bare rotate(part, 90) or translate(part, ...). Multiply: Pos(...) * Rot(...) * part.
from build123d import *

# build one arm lying along X
arm = Box(40, 8, 8, align=(Align.MIN, Align.CENTER, Align.CENTER))
hub = Cylinder(radius=10, height=14)

# Rot(0, 0, 40) turns about Z by 40 degrees. Rot(90, 0, 0) would tip it about X.
arm_turned = Rot(0, 0, 40) * arm

# .rotate(Axis.Z, 40) is the method form (axis first, angle second) and does the same:
# arm_turned = arm.rotate(Axis.Z, 40)

# mirror(about=Plane.XZ) copies the arm to the other side of the XZ plane (y becomes -y)
arm_mirror = mirror(arm_turned, about=Plane.XZ)

# lift the second arm: Pos(x, y, z) * solid
arm_up = Pos(0, 0, 4) * arm_mirror

# everything overlaps the hub, so + gives ONE solid
result = hub + arm_turned + arm_up

export_step(result, "./output/rotate-mirror.step")
export_stl(result, "./output/rotate-mirror.stl")
