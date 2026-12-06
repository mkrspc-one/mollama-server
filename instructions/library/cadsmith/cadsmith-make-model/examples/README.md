Short build123d templates. Each ends with export_step and export_stl to ./output/<name>.step and .stl.

- bracket.py: L-shaped wall bracket. BuildPart, Box in Locations, Hole on a top face, Hole on an offset plane (Plane.YZ.offset).
- tube.py: round tube. BuildPart, Cylinder, Mode.SUBTRACT bore, chamfer on edges picked with sort_by(Axis.Z).
- box-with-lid.py: open box and a separate lid with a lip. Two BuildPart blocks, Locations, clearance, Compound of both bodies.
- rounded-plate.py: plate with rounded corners and four holes. BuildSketch, RectangleRounded, Circle subtract at Locations, extrude.

Copy the closest one, change the named dimensions at the top, keep the export lines.
