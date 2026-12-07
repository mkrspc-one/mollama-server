# build123d: the calls, as the installed library has them

Read from the library itself. A name that is not on this page is probably CadQuery's or made up: do not use it.
Units are mm, angles are degrees. `mode=` on any shape is `Mode.ADD` (the usual), `Mode.SUBTRACT` (cut it out) or `Mode.INTERSECT`.

## The shape of every script

```python
from build123d import *
from math import sin, cos, radians      # only if you use them

with BuildPart() as part:               # everything indented here adds to one solid
    Box(40, 30, 10)
result = part.part                      # the solid itself

export_step(result, "./output/NAME.step")
export_stl(result, "./output/NAME.stl")
```

## Solids (inside `with BuildPart():`, or on their own: `b = Box(1, 2, 3)`)

| Call | Makes |
|---|---|
| `Box(length, width, height)` | a block centred on the origin, x by y by z |
| `Cylinder(radius, height)` | along Z, centred |
| `Sphere(radius)` | a ball |
| `Cone(bottom_radius, top_radius, height)` | a cone or a taper; `top_radius=0` for a point |
| `Torus(major_radius, minor_radius)` | a ring |
| `Hole(radius, depth=None)` | cuts a hole down from the current place; no depth goes right through |
| `CounterBoreHole(radius, counter_bore_radius, counter_bore_depth)` | a hole with a wider seat |

A solid sits centred on the origin. To sit it on the floor: `align=(Align.CENTER, Align.CENTER, Align.MIN)`.

## Flat outlines (inside `with BuildSketch(plane):`), then `extrude`

| Call | Draws |
|---|---|
| `Circle(radius)` | a disc |
| `Rectangle(width, height)` | a rectangle |
| `RectangleRounded(width, height, radius)` | with round corners |
| `Ellipse(x_radius, y_radius)` | an oval |
| `RegularPolygon(radius, side_count)` | a hexagon is `RegularPolygon(r, 6)` |
| `Polygon((x1, y1), (x2, y2), (x3, y3), ...)` | any outline, from its corners in order |
| `SlotOverall(width, height)` | a slot with round ends |
| `Trapezoid(width, height, left_side_angle)` | a trapezoid |
| `Text("abc", font_size)` | letters |

The plane a sketch is on: `Plane.XY` (the floor), `Plane.XZ`, `Plane.YZ`, and `Plane.XY.offset(20)` for the floor raised 20.

## Lines for a profile (inside `with BuildLine():` inside a sketch), closed with `make_face()`

`Line((x1, y1), (x2, y2))`, `Polyline((x1, y1), (x2, y2), ..., close=True)`, `Spline((x1, y1), (x2, y2), ...)`,
`RadiusArc(start_point, end_point, radius)`, `ThreePointArc((x1, y1), (x2, y2), (x3, y3))`, `CenterArc(center, radius, start_angle, arc_size)`.

```python
with BuildPart() as vase:
    with BuildSketch(Plane.XZ):
        with BuildLine():
            Polyline((0, 0), (20, 0), (30, 40), (12, 70), (12, 80), (0, 80), close=True)
        make_face()
    revolve(axis=Axis.Z)                # spin the half outline round the upright axis
```

## Turning an outline into a solid (inside `with BuildPart():`, after the sketch)

| Call | Does |
|---|---|
| `extrude(amount=10)` | pushes the last sketch up 10; `amount=-10` down; `both=True` both ways; `taper=5` narrows it; `mode=Mode.SUBTRACT` cuts |
| `revolve(axis=Axis.Z)` | spins it round an axis; `revolution_arc=180` for half |
| `loft()` | joins two or more sketches on different planes into one skin |
| `sweep(path=line)` | carries the sketch along a line |

## Finishing

| Call | Does |
|---|---|
| `fillet(part.edges(), radius=2)` | rounds edges; pick some with `part.edges().filter_by(Axis.Z)` or `.group_by(Axis.Z)[-1]` (the top ones) |
| `chamfer(part.edges().group_by(Axis.Z)[0], length=1)` | bevels edges (here the bottom ones) |
| `offset(amount=-2, openings=part.faces().sort_by(Axis.Z)[-1])` | hollows the solid to a 2 mm wall, open at the top face |
| `mirror(about=Plane.YZ)` | adds a mirror copy |

Hollow first, round after: `offset` on a solid that is already filleted often fails. A cup is `Cylinder(40, 95)` then `offset(amount=-4, openings=cup.faces().sort_by(Axis.Z)[-1])`.

## Placing

| Call | Does |
|---|---|
| `with Locations((x, y, z)):` | what is indented under it is made at that place; several points make several copies |
| `with PolarLocations(radius, count):` | copies round a circle |
| `with GridLocations(x_spacing, y_spacing, x_count, y_count):` | copies in a grid |
| `Pos(x, y, z) * shape` | a solid made on its own, moved |
| `Rot(x_degrees, y_degrees, z_degrees) * shape` | turned; `Pos(...) * Rot(...) * shape` turns, then moves |

## Joining solids made on their own

`a + b` joins, `a - b` cuts b out of a, `a & b` keeps what both share. A `BuildPart` block is not a solid: use its `.part` (`handle.part + body.part`).
Parts that should be one piece must overlap by a little, not just touch.

## Not in build123d

| You may reach for | Write instead |
|---|---|
| `.faces(">Z").workplane()`, `.circle()`, `.rect()`, `.cutBlind()`, `cq.Workplane` | a `BuildSketch` on a plane, then `extrude(..., mode=Mode.SUBTRACT)` |
| `Oval`, `Rect`, `Square` | `Ellipse`, `Rectangle`, `Rectangle(a, a)` |
| `Cylinder(r=5, h=10)`, `Circle(r=5)` | `Cylinder(radius=5, height=10)`, `Circle(radius=5)` |
| `extrude(10)`, `extrude(direction=...)`, `LinearExtrude` | `extrude(amount=10)`; the direction is the sketch's plane |
| `.translate()`, `.move(x, y, z)`, `.rotate()`, `Vec`, `Location(x, y, z)` | `Pos(x, y, z) * shape`, `Rot(x, y, z) * shape` |
| `Plane.Z`, `Plane.X` | `Plane.XY`, `Plane.YZ`, `Plane.XZ`, and `.offset(n)` |
| `shape.export_stl(...)`, `export(...)`, `show_object(...)`, `show(...)` | `export_step(result, path)` and `export_stl(result, path)` |
| `Gear`, `Thread`, `Hinge` | nothing is ready-made: sketch the outline (`toothed-disc.py` shows teeth) and extrude it |
| `shell()`, `hollow()` | `offset(amount=-wall, openings=face)` |
| `from ocp_vscode import *` | leave it out |
