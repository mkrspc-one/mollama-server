# TECHNIQUE: a gear-like toothed outline: a disc plus teeth repeated on a circle (PolarLocations).
# This is a plain toothed wheel, not a true involute gear. For real gear teeth read ../gears/spur-gear.py. Units: mm
from build123d import *

teeth = 14
body_r = 20          # radius of the disc under the teeth
tooth_w = 6          # width of a tooth
tooth_h = 5          # how far a tooth sticks out
thickness = 8
bore_r = 5

with BuildPart() as part:
    with BuildSketch(Plane.XY):
        Circle(radius=body_r)
        # one tooth is a Rectangle centred at the rim; PolarLocations repeats it round the circle
        # and turns each copy to face outward (rotate=True is the default).
        with PolarLocations(radius=body_r + tooth_h / 2 - 1, count=teeth):
            Rectangle(tooth_h + 2, tooth_w)       # 2 mm longer: it overlaps the disc so it fuses
        Circle(radius=bore_r, mode=Mode.SUBTRACT)
    extrude(amount=thickness)

result = part.part

export_step(result, "./output/toothed-disc.step")
export_stl(result, "./output/toothed-disc.stl")
