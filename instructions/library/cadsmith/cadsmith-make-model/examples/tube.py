# Round tube. Units: mm
from build123d import *

outer_d = 30
bore_d = 24
length = 80
chamfer_size = 1

with BuildPart() as part:
    Cylinder(radius=outer_d / 2, height=length)
    # outer end circles: lowest and highest edge (before the bore is cut)
    ends = part.edges().sort_by(Axis.Z)
    chamfer([ends[0], ends[-1]], length=chamfer_size)
    Cylinder(radius=bore_d / 2, height=length, mode=Mode.SUBTRACT)

result = part.part

export_step(result, "./output/tube.step")
export_stl(result, "./output/tube.stl")
