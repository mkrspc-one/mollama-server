/**
 * Spring button: a push button on a coil spring. The pointer over the cap
 * presses it down, the spring pushes it back up. The slider is the travel.
 *
 * The pattern: one spring per moving number, a hit test on a plane that
 * never moves, and a path redrawn only when its value changed.
 */
const { Cam, facing, fit, prism, proj, rings, unproj, spring, stepS, flatDot, mk, open, place, pointer, put, register, disposer, solid } = HL;

const H0 = 38, R = 7, TURNS = 5, CAP = 7;

function mount({ stage, svg, read }, value) {
  const bag = disposer();
  const C = Cam(45, 0.5, 3.4);
  fit(C, [[-18, -18, -5], [18, 18, -5], [0, 0, H0 + 10]], 200, 166);
  const P = proj(C), front = facing(C);
  let depth = value, over = false;

  const g = mk("g", {}, svg);
  const [br, bi] = rings(-18, -18, 18, 18, 7, 1.8);
  put(solid(g), prism(P, front, br, bi, -5, 0));
  const coil = mk("path", { class: "nf" }, g);
  const cap = solid(g);
  const [cr, ci] = rings(-12, -12, 12, 12, 6, 1.5);
  const dot = flatDot(g, C, 0.7, "dot");
  const sp = spring(H0, { eps: 0.05 });
  let drawn = NaN;

  function draw() {
    const h = sp.x;
    if (h === drawn) return;
    drawn = h;
    const pts = [];
    for (let k = 0; k <= 60; k++) {
      const a = (k / 60) * TURNS * 2 * Math.PI;
      pts.push(P(R * Math.cos(a), R * Math.sin(a), (h * k) / 60));
    }
    coil.setAttribute("d", open(pts));
    put(cap, prism(P, front, cr, ci, h, h + CAP));
    place(dot, P(0, 0, h + CAP));
  }

  const B = register(stage, (dt) => {
    const m = stepS(sp, dt);
    draw();
    return m;
  });
  bag.add(B.unregister);

  function retarget() {
    sp.t = over ? H0 - depth : H0;
    cap.sil.classList.toggle("hi", over);
    dot.setAttribute("class", over ? "dot off" : "dot");
    read.textContent = over ? `down ${Math.round(depth)}` : "rest";
    B.wake();
  }

  bag.add(pointer(stage, {
    move: (p) => {
      const q = unproj(C, p[0], p[1], H0 + CAP);
      over = Math.abs(q[0]) < 14 && Math.abs(q[1]) < 14;
      retarget();
    },
    leave: () => { over = false; retarget(); },
  }));
  bag.add(() => svg.replaceChildren());

  return {
    set: (v) => { depth = v; if (over) retarget(); },
    destroy: bag.dispose,
  };
}

hairline({
  name: "spring-button",
  means: "A push button on a coil spring: the pointer presses it down and the spring lifts it back.",
  rules: [1, 8, 9],
  range: [12, 22, 30],
  label: "travel",
  tour: [[200, 70], [214, 82], null],
  mount,
});
