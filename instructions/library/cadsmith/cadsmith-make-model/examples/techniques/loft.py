# TECHNIQUE: loft between sections. Use it for tapers and transitions, for example a
# square that becomes a circle. Units: mm
from build123d import *

with BuildPart() as part:
    # Each section is its own BuildSketch on a plane at a different height.
    # Plane.XY.offset(z) is the XY plane lifted by z.
    with BuildSketch(Plane.XY):
        Rectangle(40, 40)
    with BuildSketch(Plane.XY.offset(25)):
        Circle(radius=12)
    with BuildSketch(Plane.XY.offset(45)):
        Ellipse(x_radius=8, y_radius=5)
    # loft() joins all the sections made so far, bottom to top, in order.
    loft()

result = part.part

# Sections should each be ONE closed shape and be listed in height order.
# For a plain straight taper use extrude(amount=h, taper=angle) instead (see sketch-extrude.py).

export_step(result, "./output/loft.step")
export_stl(result, "./output/loft.stl")
