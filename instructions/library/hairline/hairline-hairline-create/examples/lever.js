/**
 * Lever: a plank on a fulcrum with a block on its far end. The pointer over
 * the near end pushes it down, and the block rises. At rest the plank leans
 * the other way. The slider is the tilt of a push, in degrees.
 *
 * The pattern: a part that turns. Its corners are turned about the pivot,
 * projected, and hulled; the block is built in the plank's own frame, so it
 * turns with it.
 */
const { Cam, fit, fillet, hull, open, poly, prism, proj, facing, rad, rings, unproj, spring, stepS, flatDot, mk, place, pointer, put, register, disposer, solid } = HL;

const ZP = 14, L = 60, W = 8, T = 5, BX = 36, BS = 16, REST = rad(-7);

function mount({ stage, svg, read }, value) {
  const bag = disposer();
  const C = Cam(45, 0.5, 2.6);
  const P = proj(C), front = facing(C);
  const at = (th, u, y, v) => P(u * Math.cos(th) - v * Math.sin(th), y, ZP + u * Math.sin(th) + v * Math.cos(th));
  fit(C, [[-L, 0, 0], [L, 0, 0], [-L, 0, ZP + 3], [BX, 0, ZP + 40]], 200, 166);
  let push = rad(value), over = false;

  const g = mk("g", {}, svg);
  const [fr, fi] = rings(-10, -10, 10, 10, 4, 1.4);
  put(solid(g), prism(P, front, fr, fi, 0, ZP - T / 2));
  const plank = solid(g), block = solid(g);
  const dot = flatDot(g, C, 0.7, "dot");
  const sp = spring(REST, { eps: 0.001 });
  let drawn = NaN;

  function box(th, u0, u1, v0, v1) {
    const pts = [];
    for (const u of [u0, u1]) for (const y of [-W, W]) for (const v of [v0, v1]) pts.push(at(th, u, y, v));
    const h = hull(pts);
    return {
      sil: poly(fillet(h, h.map(() => 2))),
      crease: open([at(th, u0 + 3, W, v1 - 1.2), at(th, u1 - 3, W, v1 - 1.2)]),
    };
  }

  function draw() {
    const th = sp.x;
    if (th === drawn) return;
    drawn = th;
    put(plank, box(th, -L, L, -T / 2, T / 2));
    put(block, box(th, BX - BS / 2, BX + BS / 2, T / 2, T / 2 + BS));
    place(dot, at(th, -L + 8, 0, T / 2));
    block.sil.classList.toggle("hi", th > 0);
  }

  const B = register(stage, (dt) => {
    const m = stepS(sp, dt);
    draw();
    return m;
  });
  bag.add(B.unregister);

  function retarget() {
    sp.t = over ? push : REST;
    dot.setAttribute("class", over ? "dot off" : "dot");
    read.textContent = over ? `lift ${Math.round(BX * Math.sin(push))}` : "rest";
    B.wake();
  }

  bag.add(pointer(stage, {
    move: (p) => {
      const q = unproj(C, p[0], p[1], ZP);
      over = q[0] < -10 && q[0] > -L - 4 && Math.abs(q[1]) < W + 4;
      retarget();
    },
    leave: () => { over = false; retarget(); },
  }));
  bag.add(() => svg.replaceChildren());

  return {
    set: (v) => { push = rad(v); if (over) retarget(); },
    destroy: bag.dispose,
  };
}

hairline({
  name: "lever",
  means: "A plank on a fulcrum: pressing its near end down lifts the block on the far end.",
  rules: [1, 3, 8],
  range: [12, 22, 32],
  label: "push angle",
  tour: [[108, 96], [128, 108], null],
  mount,
});
