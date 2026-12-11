// A box with a lid on a hinge along its back edge: the lid opens to 110 degrees. Sizes in mm.
const W = 80, D = 60, H = 40, WALL = 2.4, LID = 4;

const box = P.shell(P.box(W, D, H, { r: 4 }), WALL, { open: 'top' });
const lid = P.box(W, D, LID, { r: 4 }).move(0, 0, H);
// The hinge pin along the back top edge, in three knuckles: the outer two on the box, the middle one on the lid.
const knuckle = (x, len) => P.cyl(3, len).turn(0, 90, 0).move(x, D / 2 + 3, H);
const pin = P.cyl(1.2, W - 6).turn(0, 90, 0).move(-(W - 6) / 2, D / 2 + 3, H);
const boxKnuckles = P.cut(P.join(knuckle(-W / 2 + 3, 22), knuckle(W / 2 - 25, 22)), pin);
const lidKnuckle = P.cut(knuckle(-W / 2 + 25.5, W - 51), P.cyl(1.2 + P.CLEAR, W).turn(0, 90, 0).move(-W / 2, D / 2 + 3, H));

// The lid turns about the pin's line; turning about -x lifts its front.
P.hinge('lid', 'box', 'lid', { at: [0, D / 2 + 3, H], axis: [-1, 0, 0], limits: [0, 110] });
P.fix('lid knuckle', 'lid');
P.fix('box knuckles', 'box');
P.fix('pin', 'box knuckles');
P.study('open', { lid: [0, 110] }, { frames: 24 });

return [P.part('box', box), P.part('lid', lid), P.part('box knuckles', boxKnuckles), P.part('lid knuckle', lidKnuckle), P.part('pin', pin, { material: 'steel' })];
