// A slider-crank: a crank turning round pushes a slider back and forth along a guide through a connecting rod. Sizes in mm.
const CRANK = 25, ROD = 80, W = 10, T = 5;
const A = [CRANK, 0, 0], S = [CRANK + ROD, 0, 0];

const frame = P.box(160, 30, T).move(55, 0, -T - 0.5);
const crank = P.link([0, 0], A, W, T, { z: 0 });
const rod = P.link(A, S, W, T, { z: T + 0.5 });
// The slider runs on the frame, above the crank's layer, under the rod's end.
const slider = P.box(24, 16, T).move(S[0], 0, 2 * T + 1);

P.hinge('crank', 'frame', 'crank', { at: [0, 0, 0] });
P.hinge('rod', 'crank', 'rod', { at: A });
// The slider's value is its x, so its home is where it is drawn.
P.slide('slider', 'frame', 'slider', { axis: [1, 0, 0], home: S[0], limits: [ROD - CRANK, ROD + CRANK] });
P.loop('pin', 'rod', 'slider', { at: S, axis: [0, 0, 1] });
P.study('turn', { crank: [0, 360] }, { frames: 72 });
P.target('stroke', 'span:slider', { min: 2 * CRANK - 0.5 });

return [P.part('frame', frame), P.part('crank', crank), P.part('rod', rod), P.part('slider', slider)];
