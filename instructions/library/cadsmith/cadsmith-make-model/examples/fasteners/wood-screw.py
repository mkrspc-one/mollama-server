# Countersunk wood screw with a slot, tapered tip, no thread. Units: mm
from build123d import *

d = 4               # shank diameter
length = 40         # overall, from head top to tip
head_d = 2 * d      # head diameter, 1.8-2.2 times d
tip_length = 2 * d  # tapered part at the end, 1-3 times d
slot_w = 0.3 * d    # slot width in the head
slot_share = 0.6    # slot depth as a share of the head height, below 1 so the head stays in one piece
# Sizes that work: d 2-8, length 30-80 (8-12 times d)
head_h = (head_d - d) / 2   # 90 degree countersink
slot_depth = slot_share * head_h

shank_len = length - head_h - tip_length

with BuildPart() as part:
    # head, shank and tip stacked down from z = 0, each a round primitive
    with Locations((0, 0, -head_h / 2)):
        Cone(bottom_radius=d / 2, top_radius=head_d / 2, height=head_h)
    with Locations((0, 0, -head_h - shank_len / 2)):
        Cylinder(radius=d / 2, height=shank_len)
    with Locations((0, 0, -length + tip_length / 2)):
        Cone(bottom_radius=0.05 * d, top_radius=d / 2, height=tip_length)  # a sharp apex meshes with a hole
    Box(head_d + 1, slot_w, 2 * slot_depth, mode=Mode.SUBTRACT)

result = part.part

export_step(result, "./output/wood-screw.step")
export_stl(result, "./output/wood-screw.stl")
