# Phone stand: base, front lip and a leaning back rest. Units: mm
from build123d import *
from math import tan, cos, radians

stand_w = 80        # width along X
phone_slot = 14     # gap for the phone, its thickness plus a little
lean = 20           # back rest leans back this many degrees from vertical
rest_h = 100        # back rest height
rest_t = 5          # back rest thickness
base_t = 4          # base thickness
lip_t = 4           # front lip thickness
lip_h = 14          # front lip height
# Sizes that work: stand_w 40-150, phone_slot 8-20, lean 5-40, rest_h 50-200, rest_t 3-8, lip_h 6-25
rest_x = lip_t + phone_slot                 # where the rest starts at the base (Y)
rest_run = rest_t / cos(radians(lean))      # its thickness measured along Y
depth = rest_x + rest_run + rest_h * tan(radians(lean))     # base depth reaches the rest's back top

with BuildPart() as part:
    with Locations((stand_w / 2, depth / 2, base_t / 2)):
        Box(stand_w, depth, base_t)
    with Locations((stand_w / 2, lip_t / 2, lip_h / 2)):
        Box(stand_w, lip_t, lip_h)
    # back rest: side profile in (Y, Z), pushed out along X
    with BuildSketch(Plane.YZ):
        with BuildLine():
            Polyline([(rest_x, 0), (rest_x + rest_run, 0),
                      (depth, rest_h), (depth - rest_run, rest_h)], close=True)
        make_face()
    extrude(amount=stand_w)

result = part.part

export_step(result, "./output/phone-stand.step")
export_stl(result, "./output/phone-stand.stl")
