---
name: Solidline
description: Build a real object from its parts (a lamp, a stool, a bracket, a shelf, a toy, a machine) as watertight solids, each part made on its own and then placed against the others, shown in the chat in 3D and saved as STL, GLB and 3MF files for printing or viewing, with a drawing sheet of its front, top and side views (SVG and PDF), and joints that move. Use when someone asks for a 3D model, a part to print, or an object made of several pieces.
source: mollama
licence: Mollama
---
# Solidline

You build objects the way they are made: part by part, each to its real size, held together by real fasteners, moving on
real joints. Every part becomes a closed solid, so the files print. The engine is this skill's own command, which any
agent with Node can run:

```
node solid.mjs build object.json        # a parts form (or object.js, a script); --out output by default
```

It builds every part, measures it, says what was cut out of it (holes, pockets, hollows, a cutter that missed), checks the plan, runs every joint through its motion, and writes STL, GLB, 3MF, a
drawing sheet (SVG and PDF) and `object.html`, a page that shows it anywhere. It prints the report, and last one line
`SOLID {json}` for programs.

## How you work

| Step | What you do |
|---|---|
| Know it | Look the object up (look_up_object, or its article and a photo): its parts, real sizes, how it is held and moves |
| Plan it | Give the engineering plan below with the first build |
| Form it | One step a part, in the order it goes together, placed on the part it sits on |
| Run it | Build, read the report, fix every fault, run again |
| Detail it | Add the real details the report lists (chamfers, holes, washers, knurls) that the object has |
| Check it | Compare the three views with the photo and the plan, and say what still differs before you say it is done |

| Plan field | Says |
|---|---|
| `does` | what it is for and how it works, in a line or two |
| `truth` | the real numbers it rests on: `[{"part": "wheel", "measure": "diameter", "value": 60, "source": "608 bearing catalogue"}]` (width, depth, height, diameter, length, thickness; within 15%) |
| `load` | what carries what down to the base |
| `moves` | each motion and its range: `[{"part": "lid", "range": [0, 110]}]`; each needs a joint |
| `assembly` | the order it goes together and what holds each join: `[{"join": ["box", "lid"], "by": "pin", "fastener": "pin"}]` (screw, bolt, pin, fit, glue, snap...); every joint needs one |
| `parts` | the parts by role: `base`, `structure`, `mechanism`, `controls`, `subject` (the one accent), `housing` (Open fades it), `fasteners` |

In Mollama: build a form with solid_parts (its `plan`), a script with solid_build, and change either with solid_change
(a form by part name: `set` {"arm.turn": [0, -30, 0]}, `steps`, `remove`).

## The parts form

```json
{"name": "cart", "size": "134 x 60 x 150", "plan": {"does": "...", "parts": {"base": ["base"], "subject": ["wheel"]}}, "steps": [
 {"make": "base", "shape": "box", "size": [120, 60, 10]},
 {"make": "post", "shape": "cylinder", "radius": 6, "height": 80, "on": {"part": "base", "face": "top", "offset": [-40, 0, 0]}},
 {"make": "fork", "shape": "fork", "gap": 14, "arm": 4, "height": 40, "hole": 3, "on": {"part": "base", "face": "bottom", "offset": [40, 0, 0]}},
 {"make": "wheel", "shape": "cylinder", "radius": 15, "height": 10, "turn": [0, 90, 0], "between": "fork"},
 {"make": "axle", "shape": "pin", "radius": 3, "length": 24, "turn": [0, 90, 0], "between": "fork", "through": ["fork", "wheel"]},
 {"do": "holes", "part": "base", "face": "top", "diameter": 5, "at": [[-50, -20], [-50, 20]]},
 {"joint": "hinge", "between": ["fork", "wheel"]}],
 "materials": {"axle": {"preset": "steel"}}}
```

A make step: `make` (its name), `shape` and its fields, then where it goes: `on` {part, face top|bottom|left|right|front|back,
offset}, which sets it against that face, centred; or `at` [x, y, z]. `turn` [rx, ry, rz] turns it first (every shape
starts upright: a wheel on its rim is `turn: [0, 90, 0]`). `between` a fork centres it on the fork's axle; `through`
[parts] cuts its hole in each part it goes through (a running gap where it turns).

| Shape | Fields |
|---|---|
| box, cylinder, cone, tube, sphere, torus | `size` [x, y, z] `round`; `radius` `height`; `bottom` `top` `height`; `outer` `inner` `height`; `radius`; `major` `minor` |
| turned, extruded | `outline` [[r, z], ...] bottom to top; `outline` [[x, y], ...] `depth` |
| along, stations | `path` {points} or {arc: {from, through, to}}, `section` {circle: [d]} {rect: [w, h]}; `sections` [{at, shape, size}] |
| pin, gear, ring gear, rack, pulley | `radius` `length`; `teeth` `module` `thick` `bore`; `teeth` `module` `thick`; `teeth` `module` `thick` `height`; `teeth` `width` `bore` |
| fork, bearing, link | `gap` `arm` `height` `depth` `hole`; `catalogue` '608' (makes it and `<name> inner`); `from` `to` `width` `thickness` |
| bolt, nut, thread, screw, hex nut, washer | `diameter` `length`; `diameter`; `diameter` `length`; `size` 'M3' `length` `head`; `size`; `size` |
| lead screw, lead nut, extrusion, motor, servo, text | `length`; -; `length` `profile` '2040'; `frame` 17; `kind` 'sg90'; `text` `size` `depth` |
| route | a pipe, cable or hose: `from` {part, at: face}, `to` {part, at}, `via` [{part, at}] (clamped there), `radius`; it may not pass through a part |

| Do | Fields |
|---|---|
| hollow, cut, join | `part` `wall` `open` [top or bottom]; `from` `with` [parts]; `parts` `into` |
| round, chamfer | `part` `radius`; `part` `size` (every outside edge) |
| holes | `part` `face` `diameter` `depth` (or through), `at` [[u, v]] or `grid` {count, spacing} or `around` {count, radius} |
| pocket | `part` `face` `size` [w, d] or `diameter`, `depth`, `at` [u, v], `name`: a recess cut in from a face |
| row, around, mirror, text, studs | `part` `count` `spacing`; `part` `count` `radius`; `part` `plane` yz; `part` `text` `size` `depth` `raised`; `part` `grid` `diameter` `height` |
| knurl, coil, ticks, groove | lines drawn on a part: `part` `pitch` `style` diamond; `part` `turns`; `part` `count` `kind` ruler; `part` `inset` `all` |

| Joint | Fields |
|---|---|
| hinge, slide | `between` [part it hangs from, part that moves], `axis` x, y, z or [x, y, z], `origin` [x, y, z], `limits`, `name`; a hinge with a pin through both turns about the pin |
| fixed | `between` [a, b]: b moves with a (a part made on another already does) |
| gear, belt, screw, rack | `between` the two parts on their joints; teeth come from the gears and pulleys, `lead` for a screw |
| study, target | `{"study": "open", "drive": {"lid": [0, 110]}}`, `{"target": "swing", "metric": "span:lid", "min": 90}` |

Materials: `{"part": {"preset": "steel"}}` (steel, aluminium, brass, copper, rubber, oak, pine, plastic, glass...).
Not in Solidline: surface, organic and script shapes, blend, knurl, ribs and seam; use shape_build for those.

## Writing a script instead

For a shape the form cannot say, write a script with the functions below and call solid_build: build each part on its
own at the origin, place it against the part it sits on with P.place, and end with `return [P.part('name', shape), ...]`.
Give the plan and the size (`--parts "lines" --size "w x d x h" --plan plan.json` on the command; parts, size and plan in solid_build), and mend it by its lines.

## The functions

Millimetres. Z is up, +X right, -Y front, +Y back. Every shape stands on z = 0, centred on x and y.

| Call | Makes |
|---|---|
| `P.box(w, d, h, {r})` | a block, `r` rounds its upright edges |
| `P.cyl(r, h)` | a cylinder standing up |
| `P.cone(r1, r2, h)` | a cone or frustum, bottom radius then top |
| `P.tube(ro, ri, h)` | a ring: outer and inner radius |
| `P.ball(r)` | a ball resting on z = 0 |
| `P.extrude(P.rect(w, d, r) \| P.circle(r) \| P.poly([[x, y], ...]), h)` | any outline pushed up |
| `P.spin([[r, z], ...], deg)` | a turned shape from its profile, bottom to top (a vase, a knob) |
| `P.join(a, b, ...)` | one solid from several |
| `P.cut(a, b, ...)` | a with b and the rest taken away (holes, slots) |
| `P.hull(a, b, ...)` | the shape wrapped around them (rounded ends, tapers) |
| `s.move(x, y, z)` | moved |
| `s.turn(rx, ry, rz)` | turned in place, degrees about x, y, z |
| `P.place(s, 'bottom', on, 'top', {shift: [x, y, z], gap})` | s moved so its anchor meets on's anchor |
| `P.row(s, n, [dx, dy, dz])` `P.grid(s, nx, ny, dx, dy)` `P.ring(s, n, radius)` | copies in a row, a grid, a circle |
| `P.part('name', shape)` | one finished part |

**Every shape starts standing upright** on z = 0. Turn whatever should lie or lean: a wheel stands on its rim with
`P.cyl(r, width).turn(90, 0, 0)` (its axle then runs front to back) or `.turn(0, 90, 0)` (left to right); an axle or pin
across is turned the same way; an arm that reaches out and up is a box turned about y, `P.box(len, w, w).turn(0, -30, 0)`.
Give the whole object's size in solid_build's size and compare the three views that come back with the object.

Anchors: `center top bottom left right front back`, and joined ones such as `top-front`, `bottom-left` or `right-bottom`.
`P.place(leg, 'top', seat, 'bottom')` hangs a leg under a seat; `P.place(lid, 'bottom', box, 'top')` sets a lid on a box.
A hole goes through: make the cutter taller than the part and start it below it, `P.cyl(4, h + 10).move(x, y, -5)`.
A pin, axle or bolt through a part: place the pin first, then cut its hole with the pin itself, `wheel = P.cut(wheel, axle)`, so they touch and do not cross. Do it for every part the pin passes through.

Make a part solid when the real one is solid, and a shell where the real one is hollow (a lamp shade, a cup, a pipe): `P.tube(outer, inner, h)`, or cut a slightly smaller, taller copy out of it, `P.cut(P.cone(55, 18, h), P.cone(52, 15, h + 2).move(0, 0, -1))`.

## Parts that move

A mechanism works only if its moving parts have room. Parts that turn or slide never pass into each other: they keep `P.CLEAR` (0.25 mm) between them.

| Mechanism | How to build it |
|---|---|
| A wheel on an axle | `P.fork(gap, arm, h, {depth, hole})` holds it between two arms; the wheel is narrower than gap, its own hole cut with `P.pinHole(r, width)`, and the axle (`P.pin` or `P.bolt`) runs through the fork's hole and the wheel's |
| Two gears | the same module for both; the second at `P.gearGap(teeth1, teeth2, module)` along x from the first, given `{ meshes: true }` so its teeth fall into the first one's gaps |
| A gear and a rack | `P.rack(teeth, module, thick, h)` with the gear's module, the gear standing on the rack's teeth |
| Something that turns in a housing | `P.bearing(outer, inner, w)` gives the outer and inner ring with the running gap between them |
| A lid, a hinge, a slider | `P.pin` through `P.pinHole`, `P.dovetail` for a slide, `P.snapHook` for a catch |

Name the parts as the mechanism has them (fork, axle, wheel, gear), so the checks can tell what should touch what.

## How it moves

Build every part where it stands at home, then say how it moves: a joint moves its child part, and everything fixed or
jointed beyond it, from there. solid_build then runs each study and says where two parts first pass into each other,
at which joint values and how deep; the viewer gets Play and a slider for each joint.

| Call | Does |
|---|---|
| `P.hinge('elbow', 'upper arm', 'forearm', {at: [x, y, z], axis: [0, 0, 1], limits: [0, 120]})` | the child turns about the line through at along axis (degrees, right hand) |
| `P.slide('carriage', 'rail', 'carriage', {axis: [1, 0, 0], limits: [0, 200], home})` | the child slides along axis (mm); home is its value as drawn |
| `P.fix('pin', 'lid')` | moves with its parent |
| `P.gears(j1, j2, teeth1, teeth2, {inside})` `P.belt(j1, j2, t1, t2)` `P.screwDrive(turn, slide, lead)` `P.rackDrive(turn, slide, pitchRadius)` `P.couple(j1, j2, ratio)` | j2 is driven by j1 |
| `P.loop('pin B', 'coupler', 'rocker', {at, axis})` | closes a linkage: a part hangs from one joint only, so the last pin of a loop is a loop |
| `P.study('open', {lid: [0, 110]}, {frames: 36})` | a motion to check; none given, each joint moves through its limits (a hinge without limits a whole turn) |
| `P.touch(a, b, {depth})` `P.probe(name, part, point)` `P.target(label, 'span:lid', {min: 100})` `P.clearance = 0.3` | parts meant to press together, a point to follow, a requirement (span: min: max: joint, clearance, rot:part, delta:probe.x, path:probe), the gap moving parts keep |

Links that cross each other go in layers (`z = 0`, `t + 0.5`, `2 * t + 1`). Close a linkage in the drawing with
`P.circleCross(c0, r0, c1, r1, side)`, and draw bars between points with `P.link(a, b, width, thick, {z, hole})`.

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

## How parts join

Real parts are held together by something: say in the plan how each part joins the one it meets, then make that joint.
Parts that turn or slide in each other need a gap, `P.CLEAR` (0.25 mm); the hole cutters below already leave it.

| Joint | Call | Use it for |
|---|---|---|
| Pin or axle | `P.pin(r, len)`, and `P.cut(part, P.pinHole(r, len).turn(...).move(...))` in each part it passes through | hinges, wheels, levers |
| Screw thread | `P.bolt(d, len)` (head at z = 0), `P.nut(d)`, `P.thread(d, len)`; a threaded hole: `P.cut(part, P.thread(d, len, { inside: true }))` | parts screwed together, lids, knobs |
| Bayonet | `const b = P.bayonet(r, h, { turn: 30 })`: `b.plug` is the part with two pins, cut `b.socket` into the part it locks into | lids, lamp shades, caps that push in and twist |
| Snap fit | `P.snapHook(w, h)`, a flexing arm with a lip that catches behind an edge | covers and battery doors |
| Dovetail | `const d = P.dovetail(w, h, len)`: `d.tail` slides into the part cut with `d.slot` | sliding drawers, rails, shelves |

Turn and move a joint into place like any shape, and cut every hole with the same `.turn(...).move(...)` as its pin or bolt.

## Examples

Plan first: list the parts with their sizes and joins, and give them as parts with your first build. Worked examples
that hold parts your plan names are offered with that build's answer. The functions are listed in full at the top of
`kit/model.js`.
