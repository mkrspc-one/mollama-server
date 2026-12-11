# Solidline catalogue: ready-made parts, sizes and shape tools

A reference page of the Solidline skill, opened when a build needs it.

## Ready-made parts and sizes

| Call | Makes |
|---|---|
| `P.bearing('608')` (623 to 6202, LM8UU, LM10UU) | `{outer, inner, bore, od, width}`, the inner ring turns |
| `P.ringGear(teeth, module, thick)` `P.pulley(teeth, width, bore)` (GT2) | a ring gear with teeth inside; a belt pulley |
| `P.leadScrew(len)` `P.leadNut()` `P.LEAD` (T8, 8 mm a turn) `P.extrusion(len, '2020' \| '2040')` | a lead screw and its nut; aluminium extrusion along z |
| `P.socketScrew('M3', len)` `P.buttonScrew('M3', len)` `P.hexNut('M3')` `P.washer('M3')` (M2 to M8) | screws with the head's underside at z = 0, shank down |
| `P.nema(17 \| 23)` `P.servo('sg90' \| 'mg996r')` | motor face at z = 0, shaft up; servo shaft at the origin, body toward -x |
| `P.fit(8, 'H7/g6')` `P.clearanceHole('M3')` `P.tapDrill('M3')` `P.insertHole('M3')` `P.fdmHole(d)` | ISO 286 limits and hole sizes in mm |
| `P.part(name, shape, {material: 'PLA'})` | PLA, PETG, ABS, steel, aluminium, brass, wood... gives each part's mass |

## Shape tools

| Call | Makes |
|---|---|
| `P.fillet(s, r)` `P.chamfer(s, c)` | every outside edge rounded or bevelled |
| `P.shell(s, wall, {open: 'top'})` | hollowed to a wall, open at the top or bottom if asked |
| `P.loft([[P.circle(20), 0], [P.rect(30, 30), 40]])` | outlines at heights joined into one skin |
| `P.sweep(P.circle(3), path)` with `P.arc(r, from, to, {rise})` or `[[x, y, z], ...]` | an outline carried along a path |
| `P.text('ABC', h, depth)` | raised letters along +x; join them, or cut them in |
| `P.mirror(s, 'x')` | the mirror image across x = 0 |
| `P.knurl(s, {pitch})` `P.coil(s)` `P.ticks(s, {count, kind: 'ruler'})` `P.groove(s, {inset})` | lines drawn on its faces (screw heads get theirs by themselves) |
| `P.route(from, 'right', to, 'top', {radius, via: [[part, 'top']]})` | `{tube, clamps}`: a pipe or cable from a port to a port, clamped along the way |
