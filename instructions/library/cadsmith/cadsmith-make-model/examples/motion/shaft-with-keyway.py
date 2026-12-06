# Round shaft with chamfered ends and a keyway slot near one end. Units: mm
from build123d import *

shaft_d = 20        # shaft diameter
length = 100        # shaft length
key_w = 6           # keyway width
key_depth = 3.5     # keyway depth below the surface
key_length = 30     # keyway length along the shaft
key_from_end = 5    # gap from the top end to the keyway
chamfer_size = 1
# Sizes that work: shaft_d 5-60, length 3-15 times shaft_d, key_w about shaft_d / 4, key_depth about shaft_d / 8, key_length below length - 2 * key_from_end
shaft_r = shaft_d / 2
cut_x = shaft_r - key_depth + (key_depth + 1) / 2   # slot reaches 1 past the surface

with BuildPart() as part:
    Cylinder(radius=shaft_r, height=length)
    ends = part.edges().sort_by(Axis.Z)
    chamfer([ends[0], ends[-1]], length=chamfer_size)
    with Locations((cut_x, 0, length / 2 - key_from_end - key_length / 2)):
        Box(key_depth + 1, key_w, key_length, mode=Mode.SUBTRACT)

result = part.part

export_step(result, "./output/shaft-with-keyway.step")
export_stl(result, "./output/shaft-with-keyway.stl")
