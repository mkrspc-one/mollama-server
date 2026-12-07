# TECHNIQUE: hollow a solid with an open face. offset(amount=-wall, openings=face). Units: mm
from build123d import *

wall = 2.5

with BuildPart() as part:
    Box(50, 40, 30)
    # Round the corners BEFORE hollowing so the wall keeps a constant thickness.
    fillet(part.edges().filter_by(Axis.Z), radius=6)
    # Pick the face to leave open: the one with the highest Z centre (the top).
    top_face = part.faces().sort_by(Axis.Z)[-1]
    # A negative amount moves the surface inward; openings= the face(s) left open.
    offset(amount=-wall, openings=top_face)

result = part.part

# A closed hollow (no openings=) leaves a sealed cavity: two bodies' worth of surface, usually not wanted.
# Alternative: subtract a smaller Box placed higher, as bracket.py and enclosure-with-bosses.py do.

export_step(result, "./output/shell.step")
export_stl(result, "./output/shell.stl")
