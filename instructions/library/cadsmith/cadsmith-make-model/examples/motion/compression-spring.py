# Compression spring: a circle swept along a helix. Units: mm
from build123d import *

wire_d = 2          # wire diameter
coil_d = 16         # coil diameter, centre of wire to centre of wire
free_length = 40    # overall length
pitch = 6           # distance between turns along Z
# Sizes that work: wire_d 0.5-5, coil_d 4-20 times wire_d, pitch 1.5-5 times wire_d, free_length at least 2 * pitch
helix_height = free_length - wire_d     # wire adds half its width at each end

with BuildPart() as part:
    with BuildLine() as path:
        Helix(pitch=pitch, height=helix_height, radius=coil_d / 2)
    with BuildSketch(Plane(origin=path.line @ 0, z_dir=path.line % 0)):
        Circle(radius=wire_d / 2)
    sweep(is_frenet=True)

result = part.part

export_step(result, "./output/compression-spring.step")
export_stl(result, "./output/compression-spring.stl")
