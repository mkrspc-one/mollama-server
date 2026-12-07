# TECHNIQUE: cut text (or any mark) into a face. Units: mm
# Text needs a font on the computer; the default is found by build123d. If text fails, cut a
# simple shape (Rectangle, Circle, SlotOverall) the same way.
from build123d import *

plate_w = 50
plate_d = 30
plate_t = 6
cut_depth = 1.5

with BuildPart() as part:
    Box(plate_w, plate_d, plate_t, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # 1. a sketch on a plane AT the top face (z = plate_t)
    with BuildSketch(Plane.XY.offset(plate_t)):
        Text("AB 12", font_size=10)
    # 2. extrude it DOWN (negative amount) and subtract: this engraves. Use a positive amount
    #    and no subtract to raise the letters instead.
    extrude(amount=-cut_depth, mode=Mode.SUBTRACT)

    # a plain mark works the same way: a slot cut across the bottom face
    with BuildSketch(Plane.XY):
        with Locations((0, -10)):
            SlotOverall(width=20, height=4)
    extrude(amount=cut_depth, mode=Mode.SUBTRACT)

result = part.part

export_step(result, "./output/text-mark.step")
export_stl(result, "./output/text-mark.stl")
