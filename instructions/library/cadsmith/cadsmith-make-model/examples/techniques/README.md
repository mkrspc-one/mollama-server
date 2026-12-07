Technique scripts for build123d. Each file teaches ONE operation on an abstract shape that is not an object. Find what you need to DO below, read that one file, then build the real object's parts with those calls. Never hand over a technique shape as the answer, and never copy one and rename it.

Every script runs on its own, builds one watertight solid, names its sizes at the top and exports to ./output/<name>.step and .stl. Always write `from build123d import *` first.

You need to ... -> read this file -> the calls it shows
- put basic solids (block, post, ball, cone, ring) at places -> primitives.py -> Box, Cylinder(radius=, height=), Sphere, Cone(bottom_radius=, top_radius=, height=), Torus(major_radius=, minor_radius=), Locations, Pos, Rot, align=
- join two solids, cut one from another, keep only the shared part -> boolean.py -> a + b, a - b, a & b, Mode.SUBTRACT, Pos(x, y, z) * solid
- make a flat outline and give it thickness -> sketch-extrude.py -> BuildSketch, Polyline with close=True, make_face, Circle(mode=Mode.SUBTRACT), RectangleRounded, extrude(amount=)
- make it round like a bottle, knob, bowl or pulley (turned shape) -> revolve.py -> BuildSketch(Plane.XZ), Polyline profile, make_face, revolve(axis=Axis.Z, revolution_arc=360)
- follow a curve: handle, pipe, wire, rail -> sweep.py -> BuildLine, Line, ThreePointArc, path.wires()[0], Plane(origin=, z_dir=), sweep()
- change smoothly from one shape to another (taper, transition) -> loft.py -> BuildSketch(Plane.XY.offset(z)), Rectangle, Circle, Ellipse, loft()
- make it hollow with an open side -> shell.py -> offset(amount=-wall, openings=face), faces().sort_by(Axis.Z)[-1]
- round or bevel edges -> fillet-chamfer.py -> fillet(edges, radius=), chamfer(edges, length=), edges().filter_by(Axis.Z), sort_by, group_by
- drill holes (plain, counterbored, countersunk, in a row) -> holes.py -> Hole(radius=, depth=), CounterBoreHole, CounterSinkHole, Locations(*points)
- repeat a feature round a circle or in a grid -> patterns.py -> PolarLocations(radius=, count=), GridLocations(x_spacing, y_spacing, x_count, y_count)
- turn a part, or make a mirror copy -> rotate-mirror.py -> Rot(x, y, z) * part, Pos(...) * part, mirror(part, about=Plane.XZ)
- tilt a plate or arm at an angle and join it to a base -> tilted-plate.py -> Rot(-angle, 0, 0), Pos, add(solid), sin, cos, radians
- engrave or raise text, or cut a mark in a face -> text-mark.py -> Text("..", font_size=), extrude(amount=-depth, mode=Mode.SUBTRACT), SlotOverall
- make a hexagon or other regular polygon, or a rounded slot -> polygon-slot.py -> RegularPolygon(radius=, side_count=), SlotOverall(width=, height=)
- make a dome, or press a dish into a surface -> dome-dish.py -> Sphere & Box for a half sphere, a - Sphere(...) to dish, Rot(90, 0, 0) to keep the sphere's poles out of the surface
- join thin walls and ribs into one piece -> walls-ribs.py -> overlap of 1 mm, Locations, BuildSketch(Plane.YZ.offset(x)), extrude(amount=, both=True)
- place things by angle or by a formula -> maths-angle.py -> from math import sin, cos, pi, radians, for loop with Locations
- make a toothed wheel or serrated rim -> toothed-disc.py -> Circle, PolarLocations with Rectangle, extrude (for true involute gears read ../gears/spur-gear.py)

Names that do not exist -> what to write instead
- polar_array, circular_pattern, polar_pattern, radial_array -> with PolarLocations(radius=, count=):
- grid_array, rectangular_array, linear_array, linear_pattern -> with GridLocations(x_spacing, y_spacing, x_count, y_count):
- cylinder(...), box(...), sphere(...), cone(...) in lower case -> Cylinder(radius=, height=), Box(l, w, h), Sphere(radius=), Cone(bottom_radius=, top_radius=, height=)
- Cylinder(d=...), Cylinder(diameter=...), Cylinder(r=...), Sphere(d=...), Circle(d=...) -> radius= only; write radius = diameter / 2
- Cone(radius1=, radius2=), Torus(R, r) -> Cone(bottom_radius=, top_radius=, height=), Torus(major_radius=, minor_radius=)
- translate(part, x, y, z), move(part, ...) as bare functions -> Pos(x, y, z) * part   (part.moved(Location((x, y, z))) also works)
- rotate(part, 90), a bare rotate(...) -> Rot(rx, ry, rz) * part, or part.rotate(Axis.Z, angle)
- union(a, b), fuse(a, b), a.union(b) (a.fuse(b) exists but write the operator) -> a + b
- cut(a, b), subtract(a, b), difference(a, b) as bare functions -> a - b
- intersect(a, b), intersection(a, b) -> a & b
- Extrude(...), extrude(height=, distance=, depth=) -> extrude(amount=)
- revolve(angle=360), revolve(360) -> revolve(axis=Axis.Z, revolution_arc=360)
- shell(thickness=), shell(part, ...) as a bare function -> offset(amount=-wall, openings=face)
- Hole(diameter=, d=), hole(...) -> Hole(radius=, depth=)
- chamfer(edges, distance=, size=), fillet(edges, r=) -> chamfer(edges, length=), fillet(edges, radius=)
- mirror(part, "XY"), mirror(part, axis) -> mirror(part, about=Plane.XY)
- RegularPolygon(sides=6), Polygon(sides=6) (Polygon takes points) -> RegularPolygon(radius=, side_count=6)
- Slot(...), slot(...) -> SlotOverall(width=, height=)
- Gear(...), Thread(...), Screw(...), Bolt(...), Tube(...) -> not in build123d; build them from the calls above (see ../gears/ and ../fasteners/)
- part.export_step("a.step"), part.export_stl("a.stl"), show(part), export(part) -> export_step(part, "./output/a.step") and export_stl(part, "./output/a.stl"); a BuildPart's solid is part.part
- cq.Workplane(...), .faces(">Z").workplane(), .box(...) chains -> CadQuery, not build123d; use BuildPart, BuildSketch and the calls above
- part.faces(">Z"), part.edges("|Z") with a text selector -> part.faces().sort_by(Axis.Z)[-1], part.edges().filter_by(Axis.Z)
- path @ 0 or path % 0 on a BuildLine -> path.wires()[0] @ 0 and path.wires()[0] % 0
- a variable named result left as a BuildPart -> result = part.part (export the solid, not the builder)
