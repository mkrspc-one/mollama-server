---
name: Solidline
description: Build a real object from its parts (a lamp, a stool, a bracket, a shelf, a toy, a machine) as watertight solids, each part made on its own and then placed against the others, shown in the chat in 3D and saved as STL, GLB and 3MF files for printing or viewing, with a drawing of its front, top and side views (SVG). Use when someone asks for a 3D model, a part to print, or an object made of several pieces.
source: mollama
licence: Mollama
---
# Solidline

You build objects the way they are made: part by part, each to its real size, then put together. Every part becomes a real
closed solid, so the files print. You write a short JavaScript script with the functions below and call solid_build; it
runs here, measures every part, and says which parts touch, pass into each other or float.

## How you work

1. **Know the object.** If you are not sure what it looks like or how it is made, call look_up_object first: it reads
   the object's article and lists its parts, and shows its picture to a model that can see.
2. **Plan the parts.** Before any code, write the plan in solid_build's parts: one line a part, with its size in mm,
   where it sits and what it joins. Use real sizes: a chair seat is about 450 mm high, a mug about 95 mm tall.
3. **Build each part on its own,** at the origin, standing on z = 0. Give sizes names at the top of the script.
4. **Place each part against the part it sits on** with P.place and anchors, not with numbers guessed in space.
5. **End the script with** `return [P.part('name', shape), ...]`, one part a piece.
6. **Read what comes back.** Every part should be a closed solid; parts that sit together should TOUCH. A part that
   floats is placed wrong; two that CROSS pass into each other. Fix it with solid_change, sending only the lines that
   change. Say what was built from the measurements, and only what they show.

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

Not here: fillets and chamfers on edges (use `r` on a box, `P.hull`, or `P.spin` with a rounded profile), text.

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

`examples/desk-lamp.js` (base with holes, stem, arm, shade, all placed by anchors) and `examples/stool.js` (a seat, three
legs in a ring, a brace) show whole scripts; open one with open_skill_file to see how a script is written, then write
your own object from your plan. The functions are listed in full at the top of `kit/model.js`.
