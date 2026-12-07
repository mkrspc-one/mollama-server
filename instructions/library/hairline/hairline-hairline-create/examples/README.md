# How a figure script is written

There are no figures here to start from. `RECIPES.md` has the working piece for each kind of part (one that stays, lifts, slides, tilts, spins; the loop; the pointer and a click). `script-shape.js` shows the sections every script has, in order, drawn with one plain slab that is not a figure of anything. Your figure has the same sections with your object's parts in them.

Before you write:

1. List the parts the real object has, and how each joins or moves (a seesaw: a plank; a pivot under its middle; the plank turns about the pivot). If you are not sure, call `look_up_object`.
2. Give each part its own solid. A part that turns is drawn from its corners turned about its pivot by the spring's angle; a part that slides is drawn at the spring's offset; a part that stays is put once.
3. Give each number that moves its own `spring`, and let the pointer set targets only.

What the calls are for (every one is in the kernel's index, which you were given; nothing else exists):

| You need | Calls |
|---|---|
| A camera fitted to the figure | `Cam`, `fit`, `proj`, `facing` |
| A block, plate or post | `rings` for its rounded outline, `prism` between two heights, `solid` and `put` to draw it |
| A round part (wheel, knob, ring) | `circ` for its outline, then `prism` |
| A part with its own outline (a blade, a tooth, a wedge) | a list of corner points, `hull` and `fillet`, then `prism` |
| A line, coil, cord or arc | `open` over projected points, on a `path` made with `mk` |
| A part that turns about a pivot | turn its corner points by the spring's angle about the pivot before `hull` |
| A part that slides or lifts | add the spring's value to its position or heights |
| Smooth motion | `spring` and `stepS` for a value that follows the pointer; `tween` and `tset` for a move with a set time |
| Knowing where the pointer is on the object | `unproj` onto a plane of fixed height, tested against the part's place at rest |
| A mark at rest and on the chosen part | `flatDot` and `place`; the class `hi` on the chosen part's `sil` |
| Limits | `clamp` |
| Cleaning up | `disposer`, `register`'s `unregister`, `svg.replaceChildren()` |

Every script ends with the `hairline({...})` call, and says `rest` or a few characters in `read.textContent`.
