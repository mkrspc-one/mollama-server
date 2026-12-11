// A crank-rocker four-bar linkage: the crank turns all the way round and the rocker swings. Parts are built where they
// stand at home; the joints say how they move from there. Sizes in mm.
const GROUND = 100, CRANK = 40, COUPLER = 90, ROCKER = 80, W = 10, T = 5;
const O2 = [0, 0, 0], O4 = [GROUND, 0, 0], A = [CRANK, 0, 0];
// The point that closes the loop in the drawing, worked out, not guessed.
const B = P.circleCross(A, COUPLER, O4, ROCKER, 1);

// The links lie in three layers so they pass over each other; the frame is below them.
const frame = P.box(GROUND + 30, 16, T).move(GROUND / 2, 0, -T - 0.5);
const crank = P.link(O2, A, W, T, { z: 0 });
const coupler = P.link(A, B, W, T, { z: T + 0.5 });
const rocker = P.link(O4, B, W, T, { z: 2 * T + 1 });

P.hinge('crank', 'frame', 'crank', { at: O2, axis: [0, 0, 1] });
P.hinge('coupler', 'crank', 'coupler', { at: A, axis: [0, 0, 1] });
P.hinge('rocker', 'frame', 'rocker', { at: O4, axis: [0, 0, 1] });
P.loop('B', 'coupler', 'rocker', { at: B, axis: [0, 0, 1] });
P.study('turn', { crank: [0, 360] }, { frames: 72 });
P.target('rocker swings', 'span:rocker', { min: 40 });

return [P.part('frame', frame), P.part('crank', crank, { material: 'aluminium' }), P.part('coupler', coupler, { material: 'aluminium' }), P.part('rocker', rocker, { material: 'aluminium' })];
