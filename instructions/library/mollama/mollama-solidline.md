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
| Plan it | Send the plan with solid_plan: what it is for, its jobs, every part with its shape and that shape's own fields (a box: width, depth, height; a cylinder: diameter, height; a tube: outer, inner, height; a gear: teeth, module, thick, bore), what it sits on, what moves, what it carries. Nothing is built until the plan is accepted |
| Form it | Then solid_parts, a part or a few at a time, base first: each call adds its parts to the ones already made, places and checks them, and its TIMELINE line says which parts come next and their fields. Joints come from the plan's moves; a shaft's bore and a piston's cylinder are cut by their motion. A part may also be one of CadSmith's ready-made parts (a spring, a hinge leaf, a keyed shaft, a bearing housing, a wood screw...), its name as the shape and its own sizes as fields: it is made at those sizes each time |
| Run it | Build, read the report, fix every fault, run again |
| Detail it | Add the real details the report lists (chamfers, holes, washers, knurls) that the object has |
| Check it | Compare the three views with the photo and the plan, and say what still differs before you say it is done |

| Plan field | Says |
|---|---|
| `does` | what it is for and how it works, in a line or two |
| `loads` | what each part carries: `[{"part": "shelf", "mass": "8 kg", "at": "spread", "held": "both ends"}]`, or a `pressure`, `torque` or `flow`; Solidline works out stress, sag, buckling, pressure and flow and the factor of safety (under 2 is a fault); `reference/loads.md` |
| `works` | each job it does for the person, the parts that do it and how: `[{"job": "sets the angle", "parts": ["leg", "notches"], "how": "the leg's foot drops into one of three notches; the top's weight holds it there"}]` |
| `truth` | the real numbers it rests on: `[{"part": "wheel", "measure": "diameter", "value": 60, "source": "608 bearing catalogue"}]` (width, depth, height, diameter, length, thickness; within 15%) |
| `load` | what carries what down to the base |
| `moves` | each motion, its range and, when it is used at one angle or place, its `rest`: `[{"part": "stand", "range": [0, 30], "rest": 20}]`; each needs a joint, and a part with a rest is built standing in it |
| `assembly` | the order it goes together and what holds each join: `[{"join": ["box", "lid"], "by": "pin", "fastener": "pin"}]` (screw, bolt, pin, fit, glue, snap...); every joint needs one |
| `parts` | the parts by role: `base`, `structure`, `mechanism`, `controls`, `subject` (the one accent), `housing`, `fasteners` |

In Mollama, one stage at a time: solid_plan, then solid_parts, then solid_change to mend it by part name (`set`
{"arm.turn": [0, -30, 0]}, `steps`, `remove`). Large models may also write a script with solid_build; smaller ones always
use the form.

## Make it work like the real product

You are designing a product, not a shape. Before any part, list every job the object does for the person and how the
real one does it: what holds, stops, guides, carries, grips, seals or lets air, light or cable through. Each job needs
the parts that do it, at the sizes that make the physics work. A laptop stand is not a slab and a stick: a top plate
with a lip so the laptop cannot slide off, a back hinge with its pin, a leg on its own hinge whose foot drops into
notches for each angle, rubber feet so it grips, an open back for air. A lamp needs its bulb and socket inside a
hollow shade, a cable path, and a pivot that holds its angle. Parts that move against each other get a running gap
(P.CLEAR); parts that are fixed say what fixes them. Say what each part carries in `loads` and let Solidline check it
will hold. Say each job in the plan's `works`; a job with no part is a fault.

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

For a shape the form cannot say, write a script with the functions in `reference/functions.md` and call solid_build: build each part on its
own at the origin, place it against the part it sits on with P.place, and end with `return [P.part('name', shape), ...]`.
Give the plan and the size (`--parts "lines" --size "w x d x h" --plan plan.json` on the command; parts, size and plan in solid_build), and mend it by its lines.

## Reference pages

Read the one a build needs with open_skill_file, before building that part; each stands on its own.

| Page | Open it when |
|---|---|
| `reference/functions.md` | writing a script: every kit function and what it takes |
| `reference/loads.md` | anything carries weight, force, pressure, twist or flow: the checks and how to design by them |
| `reference/motion.md` | anything moves: wheels, hinges, gears, slides, joints, studies, Play |
| `reference/catalogue.md` | using ready-made parts (bearings, screws, motors, extrusions), fits and hole sizes, fillets, chamfers, loft, sweep, shell |
| `reference/joins.md` | parts are held together: screws, pins, threads, snaps, dovetails, glue |

## Examples

Plan first: list the parts with their sizes and joins, and give them as parts with your first build. Worked examples
that hold parts your plan names are offered with that build's answer. The functions are listed in full at the top of
`kit/model.js`.
