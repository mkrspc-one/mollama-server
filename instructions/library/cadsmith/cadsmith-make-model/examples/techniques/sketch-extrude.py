# TECHNIQUE: sketch a flat outline, then extrude it (BuildSketch + extrude(amount=...)),
# including a polygon from a list of points. Units: mm
from build123d import *

plate_t = 8          # extrusion height (Z)
step_h = 14

with BuildPart() as part:
    # 1. A sketch is flat. It lives on Plane.XY unless you pass another plane.
    with BuildSketch(Plane.XY):
        # a polygon from points: draw its lines in BuildLine, then make_face() turns them into a face
        with BuildLine():
            Polyline([(0, 0), (50, 0), (50, 20), (30, 35), (0, 35)], close=True)
        make_face()
        # more shapes in the same sketch add to it; mode=Mode.SUBTRACT cuts holes in the outline
        with Locations((12, 15)):
            Circle(radius=5, mode=Mode.SUBTRACT)
    # 2. extrude the face upward by `amount`. The keyword is amount, not height or distance.
    extrude(amount=plate_t)

    # A second sketch on a plane lifted to the top face, extruded on top of the first
    with BuildSketch(Plane.XY.offset(plate_t)):
        with Locations((35, 12)):
            RectangleRounded(20, 14, radius=3)
    extrude(amount=step_h)

result = part.part

export_step(result, "./output/sketch-extrude.step")
export_stl(result, "./output/sketch-extrude.stl")
