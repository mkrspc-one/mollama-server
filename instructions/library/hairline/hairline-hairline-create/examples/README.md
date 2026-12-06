# Examples: pick the closest, copy it, change the object

Each is a whole figure in the format you write. Keep its shape (the `HL` list, `mount`, the `hairline({...})` call) and change the parts.

- `spring-button.js` (2.5 KB): a push button on a coil spring; the pointer presses it. One `spring`, a coil as an `open` path of projected points, a part that moves up and down with `prism`, a hit test with `unproj` on the part's rest-top plane. Good for: buttons, keys, switches, springs, pistons, presses, plungers.
- `lever.js` (2.9 KB): a plank on a fulcrum lifting a block. A part that turns: corners rotated about a pivot, then `hull` and `fillet`; a second part built in the first one's frame so it turns with it; the near end is the hit area. Good for: levers, seesaws, see-saws, balances, scales, doors and lids on hinges, cranks, arms, anything that turns about a pivot.
- `gears.js` (3.3 KB): two meshing gears turning opposite ways. A toothed outline from a list of points turned by an angle, a second angle worked out from the first, `circ` rings moved to a centre, one spring for the angle. Good for: gears, cogs, wheels, pulleys, fans, dials, anything that spins.
- `slider.js` (2.7 KB): a block on a rail between two stops. Pointer x on a static plane becomes the block's target, `clamp` at both ends, the stop it touches takes `hi`, a slider that changes a size (`set`). Good for: sliders, drawers, pistons, rails, trains, lifts, anything that moves along a line.
- `terrain.js` (4.5 KB): a field of many pillars, each on its own `spring`, with a falloff by distance from the pointer. Back-to-front painting, redraw only when a value changed, a rest that is a composition. Good for: fields of many parts, grids, keyboards, bar charts, waves.
- `riffle.js` (8.4 KB): eight cards in a tray, with a stagger. Discrete items, `tween` and `tset` with a delay by distance, `controls` (switch, select, slider), `physics`, `fillet` outlines. Good for: stacks of cards, books, files, tiles, menus with controls.

Every figure shows the same few habits: a `read.textContent` that says `rest` or a few characters, one bright mark at rest that gives way to the stroke the pointer chooses (`hi`), `register` and `B.wake()` for motion, and `bag.add(() => svg.replaceChildren())` in tear-down.
