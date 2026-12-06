/**
 * Gears: a gear of twelve teeth drives one of eight. The pointer's side to
 * side position turns the pair, and they turn opposite ways, the small one
 * faster. At rest they are already turned a little. The slider is how far
 * the pointer can turn them, in radians.
 *
 * The pattern: a toothed outline built from a list of points, turned by one
 * angle, and a second gear whose angle is worked out from the first.
 */
const { Cam, circ, facing, fit, poly, prism, proj, unproj, clamp, spring, stepS, flatDot, mk, place, pointer, put, register, disposer, solid } = HL;

const M = 1.8, T = 6, NA = 12, NB = 8, REST = 0.3;
const RA = NA * M, RB = NB * M, XA = -RA - 2, XB = XA + RA + RB;

/** The outline of a gear of n teeth about (cx, 0) turned by a, lying at height z. */
function teeth(P, n, rp, cx, a, z) {
  const pts = [], step = (2 * Math.PI) / n;
  for (let k = 0; k < n; k++) {
    for (const [d, r] of [[-0.3, rp - 1.2 * M], [-0.15, rp + M], [0.15, rp + M], [0.3, rp - 1.2 * M]]) {
      const t = a + (k + d) * step;
      pts.push(P(cx + r * Math.cos(t), r * Math.sin(t), z));
    }
  }
  return poly(pts);
}

function mount({ stage, svg, read }, value) {
  const bag = disposer();
  const C = Cam(45, 0.5, 4.8);
  fit(C, [[XA - RA - 3, -RA - 3, 0], [XB + RB + 3, RA + 3, T]], 200, 166);
  const P = proj(C), front = facing(C);
  let turn = value, over = 0;

  const g = mk("g", {}, svg);
  const gears = [[NA, RA, XA, 1], [NB, RB, XB, -NA / NB]].map(([n, rp, cx, ratio]) => {
    const low = mk("path", { class: "lo" }, g), body = solid(g), top = mk("path", { class: "sil" }, g);
    const disc = (r) => circ(r, 24).map((q) => ({ ...q, u: q.u + cx }));
    put(body, prism(P, front, disc(rp - 1.2 * M), disc(rp - 1.2 * M - 1.4), 0, T));
    return { n, rp, cx, ratio, low, top };
  });
  const dot = flatDot(g, C, 0.7, "dot");
  place(dot, P(XA + RA, 0, T));
  const sp = spring(REST, { eps: 0.002 });
  let drawn = NaN;

  function draw() {
    const a = sp.x;
    if (a === drawn) return;
    drawn = a;
    for (const q of gears) {
      const b = a * q.ratio + (q.ratio < 0 ? Math.PI / q.n : 0);
      q.low.setAttribute("d", teeth(P, q.n, q.rp, q.cx, b, 0));
      q.top.setAttribute("d", teeth(P, q.n, q.rp, q.cx, b, T));
    }
  }

  const B = register(stage, (dt) => {
    const m = stepS(sp, dt);
    draw();
    return m;
  });
  bag.add(B.unregister);

  function retarget(x) {
    gears.forEach((q, i) => q.top.classList.toggle("hi", over === i + 1));
    dot.setAttribute("class", over ? "dot off" : "dot");
    sp.t = over ? clamp(x / 40, -1, 1) * turn : REST;
    read.textContent = over ? `turn ${Math.round(sp.t * 57.3)}` : "rest";
    B.wake();
  }

  bag.add(pointer(stage, {
    move: (p) => {
      const q = unproj(C, p[0], p[1], 0);
      over = Math.hypot(q[0] - XA, q[1]) < RA + 3 ? 1 : Math.hypot(q[0] - XB, q[1]) < RB + 3 ? 2 : 0;
      retarget(q[0]);
    },
    leave: () => { over = 0; retarget(0); },
  }));
  bag.add(() => svg.replaceChildren());

  return {
    set: (v) => { turn = v; },
    destroy: bag.dispose,
  };
}

hairline({
  name: "gears",
  means: "Two meshing gears: moving the pointer across them turns both, in opposite directions.",
  rules: [1, 5, 8],
  range: [1, 2, 3.5],
  label: "turn",
  tour: [[129, 118], [333, 215], null],
  mount,
});
