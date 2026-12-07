# TECHNIQUE: revolve a profile round an axis. Use it for anything turned or round
# with a changing width: bottles, knobs, bowls, pulleys. Units: mm
from build123d import *

# The profile is HALF the cross-section: x = distance from the axis (radius), z = height.
# Keep every x >= 0 and close the shape against x = 0 so the solid has no hole in the middle.
points = [
    (0, 0),      # on the axis, bottom
    (18, 0),     # wide foot
    (18, 6),
    (10, 14),    # narrows in
    (10, 30),
    (16, 38),    # swells out
    (6, 50),
    (6, 56),     # neck
    (0, 56),     # back on the axis, top
]

with BuildPart() as part:
    # Plane.XZ: sketch x runs along X, sketch y runs along Z. This is the usual plane for a profile.
    with BuildSketch(Plane.XZ):
        with BuildLine():
            Polyline(points, close=True)
        make_face()
    # axis=Axis.Z is the vertical line through the origin. revolution_arc=360 is a full turn.
    revolve(axis=Axis.Z, revolution_arc=360)

result = part.part

# The wall is solid. To hollow it, see shell.py. For curved profile lines use Spline or
# CenterArc inside the BuildLine instead of straight Polyline segments.

export_step(result, "./output/revolve.step")
export_stl(result, "./output/revolve.stl")
