# Loads: strength, stiffness, pressure and flow

Say what each part carries in the plan's `loads`; Solidline works out the numbers from the part as built (its real
section, holes and hollows included) and its material, and reports each one. You never do the arithmetic.

```json
"loads": [
 {"part": "shelf", "mass": "8 kg", "at": "spread", "held": "both ends", "why": "books along it"},
 {"part": "bracket", "force": "80 N", "at": "end", "why": "the shelf's half, at its tip"},
 {"part": "leg", "kind": "compress", "mass": "40 kg", "ends": "pinned", "along": "z"},
 {"part": "hinge pin", "kind": "shear", "force": "60 N", "planes": "double"},
 {"part": "shaft", "torque": "4 N·m"},
 {"part": "tank", "pressure": "3 bar"},
 {"part": "hose", "flow": "12 L/min", "fluid": "water"}
]
```

| Check | Give | Solidline works out |
|---|---|---|
| `bend` (beams, arms, shelves, brackets, lips) | `force` or `mass`; `at` end, middle or spread; `held` one end or both ends; `direction` of the load (down by default); `along` the axis it reaches along | bending stress, factor of safety, how far it sags |
| `compress` (legs, posts, columns, struts) | `force` or `mass`; `ends` free (one end fixed), pinned or fixed; `along` its length axis | crushing stress and the load at which it buckles (Euler) |
| `pull` (rods, cables, straps, hooks) | `force` or `mass` | tensile stress |
| `shear` (pins, bolts, axles, rivets) | `force`; `planes` double when it passes through a fork or clevis | shear stress on the shank |
| `torque` (shafts, handles, knobs) | `torque` | twisting stress |
| `pressure` (pipes, tanks, cylinders, bottles) | `pressure`; `wall` to override | hoop stress in the wall (Lamé) and the wall that would pass |
| `flow` (pipes, hoses, nozzles, ducts) | `flow`; `fluid` water, air, oil, petrol, milk, blood; `length` | speed, Reynolds number, laminar or turbulent, pressure lost, and a bore for a calm speed |

Units may be written with the value: N, kN, kg, lb; bar, kPa, MPa, psi; N·m, N·mm; L/min, L/s, m3/h, gpm. A plain
number is N, bar, N·m or L/min.

A factor of safety under 2 is a fault, under 1 it breaks; either way the report gives the size that would pass. Printed
plastics (PLA, PETG, ABS...) are weaker across their layers, which the figures already allow for: lay a part so its
load runs along the layers. With any load or a `works` list, the report also says whether the object stands: its
centre of mass over its footprint, and how far it tips before falling.

Design by the result: a deeper section stiffens a beam fastest (stiffness grows with depth cubed); a hollow tube
carries nearly as much as a solid bar for far less material; a column buckles long before it crushes, so shorten it,
widen it or brace it; a pin in a clevis shares its load between two faces; a pipe's wall grows with pressure times
bore, so a smaller bore needs a thinner wall; water runs best under about 2 m/s, air under about 15 m/s.
