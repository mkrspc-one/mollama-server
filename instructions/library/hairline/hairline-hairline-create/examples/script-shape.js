/**
 * The shape every figure script has. This is not a figure of anything: it draws one plain slab so that each fixed part
 * of a script can be shown. Your figure has the same sections in the same order, with YOUR object's parts in place of
 * the slab. Work out the parts of the real object first (a seesaw: a plank, a pivot under its middle), then write one
 * solid per part and the motion that object really has.
 */

// 1. Take what you use from HL, the kernel. Only names from the kernel's index exist; nothing else may be called.
const { Cam, facing, fit, prism, proj, rings, unproj, spring, stepS, mk, pointer, put, register, disposer, solid } = HL;

// 2. Sizes of YOUR object, as named numbers, in the figure's own units (about 40 to 120 across).
const W = 60, D = 40, T = 6;

function mount({ stage, svg, read }, value) {
  const bag = disposer();

  // 3. The camera, fitted to the corners of everything you draw (at rest and at full travel).
  const C = Cam(45, 0.5, 3);
  fit(C, [[-W / 2, -D / 2, 0], [W / 2, D / 2, 0], [0, 0, T + 30]], 200, 166);
  const P = proj(C), front = facing(C);

  // 4. One solid per PART of your object, made once, in back-to-front order. A part is a rounded outline (rings)
  //    pulled up between two heights (prism). A part that moves is drawn again in draw(), from its spring's value.
  const g = mk("g", {}, svg);
  const part = solid(g);
  const [outer, inner] = rings(-W / 2, -D / 2, W / 2, D / 2, 6, 1.5);

  // 5. One spring per number that moves (a height, an angle, a slide). The pointer sets its target, never its value.
  const lift = spring(0, { eps: 0.05 });
  let over = false;

  // 6. draw(): put every moving part where its spring says it is. Fixed parts are put once, here or above.
  function draw() {
    put(part, prism(P, front, outer, inner, lift.x, lift.x + T));
  }

  // 7. The loop: step each spring, draw, and say whether anything is still moving.
  const B = register(stage, (dt) => {
    const moving = stepS(lift, dt);
    draw();
    return moving;
  });
  bag.add(B.unregister);

  // 8. The pointer. Test it against a plane or a part AT REST (unproj gives the point on a plane of fixed height),
  //    set the springs' targets, mark the part it chose with "hi", write a few characters to the read-out, wake the loop.
  function retarget() {
    lift.t = over ? value : 0;
    part.sil.classList.toggle("hi", over);
    read.textContent = over ? "up" : "rest";
    B.wake();
  }
  bag.add(pointer(stage, {
    move: (p) => {
      const q = unproj(C, p[0], p[1], T);
      over = Math.abs(q[0]) < W / 2 && Math.abs(q[1]) < D / 2;
      retarget();
    },
    leave: () => { over = false; retarget(); },
  }));
  bag.add(() => svg.replaceChildren());

  // 9. What the page calls: set (the slider moved) and destroy.
  return {
    set: (v) => { value = v; if (over) retarget(); },
    destroy: bag.dispose,
  };
}

// 10. The last call of every script. name: your object, in lowercase. means: one sentence on what it shows.
//     range: the slider's number at low, middle and high. tour: three to six points the pointer visits, then null.
hairline({
  name: "script-shape",
  means: "A plain slab that lifts under the pointer, to show the sections of a figure script.",
  rules: [1, 8, 9],
  range: [6, 14, 24],
  label: "lift",
  tour: [[200, 90], [215, 100], null],
  mount,
});
