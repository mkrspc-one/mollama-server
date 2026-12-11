# Solidline joins: how parts are held together

A reference page of the Solidline skill, opened when a build needs it.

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
