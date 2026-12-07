# TECHNIQUE: regular polygons and slots (hex bodies, obround slots). Units: mm
from build123d import *

across_corners_r = 20     # RegularPolygon radius runs centre-to-CORNER, not across flats
height = 12

with BuildPart() as part:
    with BuildSketch(Plane.XY):
        # side_count=6 is a hexagon. radius is to a corner. A flat-to-flat size is radius * 0.866 * 2.
        RegularPolygon(radius=across_corners_r, side_count=6)
        # SlotOverall(width, height): a rounded-end slot, `width` is the full length end to end
        with Locations((0, 0)):
            SlotOverall(width=22, height=7, mode=Mode.SUBTRACT)
        # a slot placed and turned: Locations((x, y), angle) moves then turns it by degrees
        with Locations((0, 12.5)):
            SlotOverall(width=8, height=3, mode=Mode.SUBTRACT)
    extrude(amount=height)

    # a square-ish second layer: Rectangle(width, height) and RectangleRounded(width, height, radius)
    with BuildSketch(Plane.XY.offset(height)):
        RectangleRounded(14, 14, radius=3)
        Circle(radius=3, mode=Mode.SUBTRACT)
    extrude(amount=5)

result = part.part

export_step(result, "./output/polygon-slot.step")
export_stl(result, "./output/polygon-slot.stl")
