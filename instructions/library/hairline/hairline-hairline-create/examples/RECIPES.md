# Recipes: how each kind of part is written

Every piece below runs as written (they were built together as one figure and checked). They are pieces, not a figure: take the ones your object needs, give them your object's sizes and names, and put them in the sections `script-shape.js` shows. `P`, `front`, `C`, `g`, `T` (the height parts stand on), `value` and `read` are the ones `script-shape.js` sets up.

The file itself is plain browser JavaScript with no `import`, no `export`, no `new Shape`, no canvas and no library but `HL`. `hairline` is one function, called once as the file's last statement; it has no methods.

## A part that stays

```js
const base = solid(g);
const [bo, bi] = rings(-50, -50, 50, 50, 6, 1.5);      // x0, y0, x1, y1, corner radius, crease inset
put(base, prism(P, front, bo, bi, 0, T));               // from height 0 up to T
```

## A round part (a post, a wheel lying flat, a knob, a bulb)

```js
const disc = (r, cx, cy) => circ(r, 24).map((q) => ({ ...q, u: q.u + cx, v: q.v + cy }));
const post = solid(g);
put(post, prism(P, front, disc(6, -30, -30), disc(4.6, -30, -30), T, T + 20));
```

## A part that lifts or drops (a button, a key, a piston)

```js
const lifter = solid(g);
const [lo, li] = rings(-40, 10, -20, 30, 3, 1.2);
const lift = spring(0, { eps: 0.05 });
const drawLifter = () => put(lifter, prism(P, front, lo, li, T + lift.x, T + lift.x + 8));
```

## A part that slides (a drawer, a bolt, a carriage)

```js
const slider = solid(g);
const slide = spring(0, { eps: 0.05 });
const drawSlider = () => {
  const x = clamp(slide.x, -10, 30);                    // its travel
  const [so, si] = rings(x - 8, -40, x + 8, -24, 3, 1.2);
  put(slider, prism(P, front, so, si, T, T + 10));
};
```

A drawer is this with the box made again at `y - slide.x`, so it comes toward the viewer.

## A part that tilts about a level pivot (a seesaw's plank, a lever, a lid, a switch's rocker, a scissor blade seen from the side)

Its eight corners are turned by the angle about the pivot, projected, and wrapped. `u` runs along the part from the pivot, `v` is its thickness, `y` its width.

```js
const plank = solid(g);
const tilt = spring(0, { eps: 0.001 });                 // radians
const PX = 20, PZ = T + 16;                             // where the pivot is: its x and its height
const at = (th, u, y, v) => P(PX + u * Math.cos(th) - v * Math.sin(th), y, PZ + u * Math.sin(th) + v * Math.cos(th));
const tilted = (th, u0, u1, y0, y1, v0, v1) => {
  const pts = [];
  for (const u of [u0, u1]) for (const y of [y0, y1]) for (const v of [v0, v1]) pts.push(at(th, u, y, v));
  const h = hull(pts);
  return { sil: poly(fillet(h, h.map(() => 2))), crease: open([at(th, u0 + 3, y1, v1 - 1), at(th, u1 - 3, y1, v1 - 1)]) };
};
const drawPlank = () => put(plank, tilted(tilt.x, -22, 22, 8, 22, -2, 2));
```

Something riding on the tilting part is drawn with the same `tilted(...)` and the same angle, with `v` above the plank (`v0 = 2, v1 = 12`).

## A flat part that spins about an upright axis (fan blades, a clock hand, a propeller, a dial's pointer)

```js
const blade = mk("path", { class: "sil" }, g);
const spin = spring(0, { eps: 0.002 });                 // radians
const spun = (corners, cx, cy, a, z) => poly(corners.map(([x, y]) => P(cx + x * Math.cos(a) - y * Math.sin(a), cy + x * Math.sin(a) + y * Math.cos(a), z)));
const drawBlade = () => blade.setAttribute("d", spun([[0, -2], [16, -4], [16, 4], [0, 2]], -30, -30, spin.x, T + 21));
```

For three blades make three paths and add `2 * Math.PI / 3` to the angle for each. For a thing that keeps turning, add to `spin.t` in the loop (`spin.t += speed * dt`) and return `true` while it turns.

## One loop for everything that moves

```js
const springs = [lift, slide, tilt, spin];
const B = register(stage, (dt) => {
  let moving = false;
  for (const s of springs) moving = stepS(s, dt) || moving;
  drawLifter(); drawSlider(); drawPlank(); drawBlade();
  return moving;                                         // false lets the loop sleep until B.wake()
});
bag.add(B.unregister);
```

## The pointer: which part it is over, and a click that flips a state

Test the pointer against where each part is at rest, never against what is drawn now. Set targets (`.t`), never values (`.x`).

```js
let on = false, over = "";
const inside = (q, x0, y0, x1, y1) => q[0] > x0 && q[0] < x1 && q[1] > y0 && q[1] < y1;
function retarget(q) {
  lift.t = over === "lifter" ? value : 0;
  slide.t = over === "slider" && q ? q[0] : 0;                       // follows the pointer's x
  tilt.t = over === "plank" && q ? rad(q[0] > PX ? -12 : 12) : 0;    // tips toward the end pointed at
  lifter.sil.classList.toggle("hi", over === "lifter");              // "hi" marks the chosen part
  post.sil.classList.toggle("hi", on);                               // and is how a lamp is lit
  read.textContent = over || (on ? "on" : "rest");
  B.wake();
}
bag.add(pointer(stage, {
  move: (p) => {
    const q = unproj(C, p[0], p[1], T);                              // the point on the plane at height T
    over = inside(q, -40, 10, -20, 30) ? "lifter" : inside(q, -20, -40, 40, -24) ? "slider" : inside(q, -2, 8, 42, 22) ? "plank" : "";
    retarget(q);
  },
  down: () => { on = !on; spin.t = on ? Math.PI : 0; retarget(null); },   // a click
  leave: () => { over = ""; retarget(null); },
}));
```

## Order and fit

- Parts are painted in the order their `solid(g)` or `mk(...)` is made: make the far ones first (smaller `x + y`), the near ones last, and a part standing on another after it.
- `fit(C, points, 200, 166)` takes the corners of everything at rest and at full travel. If the figure is cut off or tiny, change the last number of `Cam(45, 0.5, S)`: 2 to 3 suits an object 80 to 120 across.
- A value that reaches `prism`, `rings` or `P` must be a number: a `NaN` in the drawing is a size or a spring that was never set.
