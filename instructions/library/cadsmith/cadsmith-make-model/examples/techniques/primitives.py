# TECHNIQUE: primitives and placing them (Box, Cylinder, Sphere, Cone, Torus, Pos, Rot, align). Units: mm
# The shape is abstract on purpose. Copy the calls, not the shape.
from build123d import *

base_w = 60      # X
base_d = 40      # Y
base_t = 10      # Z, thickness of the slab
post_r = 6       # radius, NOT diameter: Cylinder(radius=..., height=...)
post_h = 30

with BuildPart() as part:
    # align=(Align.CENTER, Align.CENTER, Align.MIN) puts the box's bottom face on z = 0
    Box(base_w, base_d, base_t, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # Locations((x, y, z)) moves everything made inside it. A primitive is centred on that point.
    # Start the post slightly inside the slab (z = base_t - 1) so the two fuse into one body.
    with Locations((-15, 0, base_t - 1)):
        Cylinder(radius=post_r, height=post_h, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # Cone(bottom_radius, top_radius, height) sits on top of the post, again overlapping 1 mm
    with Locations((-15, 0, base_t + post_h - 1)):
        Cone(bottom_radius=post_r, top_radius=2, height=10, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # Sphere(radius=...) is centred on the point. Rot(90, 0, 0) tips its poles sideways, and the
    # centre sits 1 mm under the top face, so both poles end up inside the slab (clean mesh).
    with Locations(Pos(15, 10, base_t - 1) * Rot(90, 0, 0)):
        Sphere(radius=8)

    # Torus(major_radius, minor_radius) lies flat. The ring (major 12) overlaps the slab so it fuses.
    with Locations((15, -8, base_t + 2)):
        Torus(major_radius=9, minor_radius=3)

    # Pos(x, y, z) * Rot(rx, ry, rz) is a Location: move AND turn (degrees). Rot turns first, then Pos moves.
    with Locations(Pos(0, 0, base_t) * Rot(0, 0, 30)):
        Box(20, 4, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))

result = part.part

export_step(result, "./output/primitives.step")
export_stl(result, "./output/primitives.stl")
