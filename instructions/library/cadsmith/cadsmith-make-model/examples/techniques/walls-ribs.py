# TECHNIQUE: thin walls and ribs joined so the result is ONE piece. Units: mm
# Parts that only touch face to face can come out as separate bodies. Make each part overlap
# its neighbour by 0.5 to 1 mm so the boolean fuses them.
from build123d import *

floor_l = 70
floor_w = 40
wall = 2         # wall thickness
height = 25
rib_t = 2
overlap = 1      # how far a part sinks into its neighbour

with BuildPart() as part:
    # floor
    Box(floor_l, floor_w, wall, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # back wall: stands on the floor, sunk into it by `overlap`
    with Locations((0, floor_w / 2 - wall / 2, wall - overlap)):
        Box(floor_l, wall, height, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # end wall at the right
    with Locations((floor_l / 2 - wall / 2, 0, wall - overlap)):
        Box(wall, floor_w, height, align=(Align.CENTER, Align.CENTER, Align.MIN))

    # ribs: thin triangles in a sketch on the YZ plane, extruded both ways, dropped into the back wall.
    # Their long edge hides inside the wall (x range overlaps the wall's thickness).
    for x in (-20, 0, 20):
        with BuildSketch(Plane.YZ.offset(x)):
            with BuildLine():
                Polyline([(floor_w / 2 - wall / 2, wall - overlap),
                          (floor_w / 2 - wall / 2, wall + 15),
                          (floor_w / 2 - wall / 2 - 15, wall - overlap)], close=True)
            make_face()
        extrude(amount=rib_t / 2, both=True)

result = part.part

export_step(result, "./output/walls-ribs.step")
export_stl(result, "./output/walls-ribs.stl")
