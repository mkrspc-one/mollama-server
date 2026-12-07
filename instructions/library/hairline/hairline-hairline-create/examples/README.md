# Examples: how a figure script is written

Each is a whole figure that passes every check. Read one to see how a script is put together: the `HL` list, `mount`, motion, the hit test and the `hairline({...})` call. None of them is the object you were asked for. Never start from one and rename it: list the parts the real object has (a door: frame, panel, hinge knuckles, handle), build each of those, and use the calls an example shows only where your object needs them.

- `spring-button.js` (2.5 KB): a push button on a coil spring; the pointer presses it. One `spring`, a coil as an `open` path of projected points, a part that moves up and down with `prism`, a hit test with `unproj` on the part's rest-top plane.
- `lever.js` (2.9 KB): a plank on a fulcrum lifting a block. A part that turns: corners rotated about a pivot, then `hull` and `fillet`; a second part built in the first one's frame so it turns with it; the near end is the hit area.
- `gears.js` (3.3 KB): two meshing gears turning opposite ways. A toothed outline from a list of points turned by an angle, a second angle worked out from the first, `circ` rings moved to a centre, one spring for the angle.
- `slider.js` (2.7 KB): a block on a rail between two stops. Pointer x on a static plane becomes the block's target, `clamp` at both ends, the stop it touches takes `hi`, a slider that changes a size (`set`).
- `terrain.js` (4.5 KB): a field of many pillars, each on its own `spring`, with a falloff by distance from the pointer. Back-to-front painting, redraw only when a value changed, a rest that is a composition.
- `riffle.js` (8.4 KB): eight cards in a tray, with a stagger. Discrete items, `tween` and `tset` with a delay by distance, `controls` (switch, select, slider), `physics`, `fillet` outlines.

Every figure shows the same few habits: a `read.textContent` that says `rest` or a few characters, one bright mark at rest that gives way to the stroke the pointer chooses (`hi`), `register` and `B.wake()` for motion, and `bag.add(() => svg.replaceChildren())` in tear-down.
