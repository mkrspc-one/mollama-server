# TECHNIQUE: fillet and chamfer chosen edges. Pick edges by direction (filter_by) or by
# position (sort_by, group_by), never by guessing numbers. Units: mm
from build123d import *

with BuildPart() as part:
    Box(60, 40, 20)
    with Locations((0, 0, 10)):
        Cylinder(radius=10, height=12, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # Do all booleans first, then fillet/chamfer.
    # 1. edges parallel to Z (the four vertical corner edges of the box), rounded:
    vertical = part.edges().filter_by(Axis.Z).filter_by(lambda e: abs(e.center().X) > 20)
    fillet(vertical, radius=5)

    # 2. the lowest edges: sort_by(Axis.Z) orders edges by height, [:4] takes the 4 lowest.
    chamfer(part.edges().sort_by(Axis.Z)[:4], length=2)

    # 3. the top rim of the cylinder: group_by(Axis.Z)[-1] is the group of edges at the highest Z
    top_edges = part.edges().group_by(Axis.Z)[-1]
    chamfer(top_edges, length=1.5)

result = part.part

# Selectors: .edges() .faces() .vertices(); .filter_by(Axis.Z) keeps parallel to Z;
# .sort_by(Axis.X) orders along X; .group_by(Axis.Z)[0] is the lowest group, [-1] the highest.
# If a fillet fails, make its radius smaller than the shortest edge next to it.

export_step(result, "./output/fillet-chamfer.step")
export_stl(result, "./output/fillet-chamfer.stl")
