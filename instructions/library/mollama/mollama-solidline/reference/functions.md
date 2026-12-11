# Solidline functions

A reference page of the Solidline skill, opened when a build needs it.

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
