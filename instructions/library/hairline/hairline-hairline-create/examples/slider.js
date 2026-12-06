/**
 * Slider: a block on a rail between two stops. The pointer's position along
 * the rail is where the block goes, and it comes to rest against a stop. The
 * stop it touches takes the bright stroke. The slider is the block's width.
 *
 * The pattern: one spring for a position, a clamp at both ends, and a hit
 * test on the ground plane, which never moves.
 */
const { Cam, clamp, facing, fit, prism, proj, rings, unproj, spring, stepS, flatDot, mk, place, pointer, put, register, disposer, solid } = HL;

const RL = 56, HT = 14, BH = 12, REST = -14;

function mount({ stage, svg, read }, value) {
  const bag = disposer();
  const C = Cam(45, 0.5, 2.6);
  fit(C, [[-RL, -9, 0], [RL, 9, 0], [0, 0, HT + 4]], 200, 166);
  const P = proj(C), front = facing(C);
  let w = value, over = false, drawn = NaN;

  const g = mk("g", {}, svg);
  const [rr, ri] = rings(-RL, -5, RL, 5, 3, 1.2);
  put(solid(g), prism(P, front, rr, ri, 0, 3));
  const stop = (x0) => {
    const el = solid(g), [r, i] = rings(x0, -8, x0 + 6, 8, 2.4, 1);
    put(el, prism(P, front, r, i, 0, HT));
    return el;
  };
  const stops = [stop(-RL)], block = solid(g);
  stops.push(stop(RL - 6));
  const dot = flatDot(g, C, 0.7, "dot");
  const sp = spring(REST, { eps: 0.02 });
  const limit = () => RL - 6 - w / 2;

  function draw() {
    const x = clamp(sp.x, -limit(), limit());
    if (x === drawn) return;
    drawn = x;
    const [r, i] = rings(x - w / 2, -5, x + w / 2, 5, 3, 1.2);
    put(block, prism(P, front, r, i, 3, 3 + BH));
    place(dot, P(x, 0, 3 + BH));
    stops[0].sil.classList.toggle("hi", over && x <= -limit() + 0.5);
    stops[1].sil.classList.toggle("hi", over && x >= limit() - 0.5);
  }

  const B = register(stage, (dt) => {
    const m = stepS(sp, dt);
    draw();
    return m;
  });
  bag.add(B.unregister);

  function retarget(x) {
    sp.t = over ? clamp(x, -limit(), limit()) : REST;
    dot.setAttribute("class", over ? "dot off" : "dot");
    read.textContent = over ? `x ${Math.round(sp.t)}` : "rest";
    drawn = NaN;
    B.wake();
  }

  bag.add(pointer(stage, {
    move: (p) => {
      const q = unproj(C, p[0], p[1], 3 + BH);
      over = Math.abs(q[0]) < RL + 6 && Math.abs(q[1]) < 14;
      retarget(q[0]);
    },
    leave: () => { over = false; retarget(0); },
  }));
  bag.add(() => svg.replaceChildren());

  return {
    set: (v) => { w = v; drawn = NaN; if (over) retarget(sp.t); B.wake(); },
    destroy: bag.dispose,
  };
}

hairline({
  name: "slider",
  means: "A block on a rail between two stops: it follows the pointer along the rail and stops against the ends.",
  rules: [1, 3, 8],
  range: [10, 18, 28],
  label: "block width",
  tour: [[135, 108], [270, 166], null],
  mount,
});
