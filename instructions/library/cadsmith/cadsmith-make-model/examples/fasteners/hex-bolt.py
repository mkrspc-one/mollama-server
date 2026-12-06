# Hex head bolt. The thread is shown as a plain cylinder at the minor diameter. Units: mm
from build123d import *
from math import cos, pi

d = 8               # nominal diameter (M8)
length = 30         # length under the head
thread_pitch = 1.25 # thread pitch
thread_length = 18  # threaded end, at most length
# Sizes that work: d 3-24, length 1.5-10 times d, thread_length 0-length, thread_pitch 0.5-3
head_ratio = 1.6    # head across flats as a multiple of d
head_h_ratio = 0.65 # head height as a multiple of d
minor_factor = 1.2269   # minor diameter = d - factor * pitch

head_af = head_ratio * d
head_h = head_h_ratio * d
head_r = head_af / (2 * cos(pi / 6))    # corner radius of the hexagon
minor_d = d - minor_factor * thread_pitch
plain = length - thread_length
inside = head_h / 2                     # shanks run into the head so they fuse

with BuildPart() as part:
    with BuildSketch():
        RegularPolygon(radius=head_r, side_count=6)
    extrude(amount=head_h)
    with Locations((0, 0, (inside - length) / 2)):
        Cylinder(radius=minor_d / 2, height=length + inside)
    with Locations((0, 0, (inside - plain) / 2)):
        Cylinder(radius=d / 2, height=plain + inside)

result = part.part

export_step(result, "./output/hex-bolt.step")
export_stl(result, "./output/hex-bolt.stl")
