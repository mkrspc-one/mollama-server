# Solidline motion: parts that move, joints and studies

A reference page of the Solidline skill, opened when a build needs it.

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
