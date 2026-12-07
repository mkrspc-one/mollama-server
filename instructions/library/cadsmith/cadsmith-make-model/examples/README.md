START HERE: read techniques/README.md first. It lists what you may need to DO (make it round, hollow it, sweep along a curve, drill a row of holes, repeat round a circle) and the one short script that teaches it, plus the names that do not exist and what to write instead. Take the calls from there.

The scripts below this line are worked scripts showing several techniques together, never to be handed over as the answer. They are not your object: list the real object's features and build each with the technique calls.

Short build123d scripts that show how a part is written: named sizes at the top, BuildPart and BuildSketch, holes, revolves and sweeps, and export_step and export_stl to ./output/<name>.step and .stl at the end.
They show the calls, not your object. Never copy one and rename it: list the features the real object has, with their sizes, then build each with the calls these show. SIZES.md says how to size a part to a request.

Basics
- bracket.py: L-shaped wall bracket; thickness, width, base_length, wall_height, hole_d; BuildPart, Box in Locations, Hole on a top face, Hole on Plane.YZ.offset.
- tube.py: round tube; outer_d, bore_d, length; Cylinder, Mode.SUBTRACT bore, chamfer on edges from sort_by(Axis.Z).
- box-with-lid.py: open box and a separate lid; length, width, height, wall, clearance; two BuildPart blocks, Compound of both bodies.
- rounded-plate.py: plate with four holes; length, width, thickness, corner_radius, hole_d; BuildSketch, RectangleRounded, Circle subtract at Locations, extrude.

Gears (gears/)
- gears/spur-gear.py: spur gear; teeth, module, thickness, bore_d; Polyline polygon from a loop of points, make_face, Circle subtract, extrude.
- gears/gear-pair.py: two gears that mesh; teeth_1, teeth_2, module, thickness, bores; one helper function, centre distance, Compound of two bodies.

Fasteners (fasteners/)
- fasteners/hex-bolt.py: hex head bolt; d, length, thread_pitch, thread_length; RegularPolygon extrude, Cylinder in Locations at a z offset.
- fasteners/hex-nut.py: hex nut with round hole; d; RegularPolygon extrude, Cylinder subtract.
- fasteners/washer.py: flat washer; inner_d, outer_d, thickness; Cylinder, Cylinder subtract.
- fasteners/wood-screw.py: countersunk wood screw with slot and tip; d, length, head_d, tip_length; revolve of a Polyline profile on Plane.XZ, Box subtract.

Motion (motion/)
- motion/compression-spring.py: coil spring; wire_d, coil_d, free_length, pitch; Helix path, Circle on a Plane at the path start, sweep.
- motion/pulley.py: V-groove pulley with bore; outer_d, width, bore_d, groove sizes; revolve of a Polyline profile on Plane.XZ.
- motion/shaft-with-keyway.py: shaft with keyway; shaft_d, length, key_w, key_depth, key_length; Cylinder, chamfer, Box subtract in Locations.
- motion/ball-bearing-housing.py: housing with bearing seat and flange; bearing_od, bearing_width, wall, flange_len, hole_d; Box, Cylinder subtract, Hole at Locations.

Structure (structure/)
- structure/hinge-leaf.py: one hinge leaf; leaf_len, leaf_w, thickness, knuckle_d, knuckles, screws; BuildSketch on Plane.XZ, extrude both=True, Box notches, CounterSinkHole.
- structure/angle-bracket-gusset.py: L bracket with gusset; thickness, width, arm lengths, gusset size, hole_d; Box arms, triangle sketch extruded both=True, Hole.
- structure/standoff.py: hex or round spacer; across, height, hole_d, hex_shape; RegularPolygon or Circle in a sketch, extrude, Cylinder subtract.
- structure/enclosure-with-bosses.py: box with four screw bosses; length, width, height, wall, boss_d, pilot_d; Box cavity subtract, loop over Locations for bosses and pilot holes.

Everyday (everyday/)
- everyday/phone-stand.py: phone stand; stand_w, phone_slot, lean, rest_h, base_t; Box, side-profile Polyline on Plane.YZ extruded, tan and cos for the lean.
- everyday/pipe-clamp.py: half ring with two ears; pipe_d, wall, clamp_w, ear_len, hole_d; Circle and Rectangle with subtract on Plane.XZ, extrude both=True, Hole.
