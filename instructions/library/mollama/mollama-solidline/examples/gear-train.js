// Two spur gears on axles standing in a base plate: the small one drives the big one. Sizes in mm.
const MODULE = 2, BIG = 30, SMALL = 15, THICK = 8, AXLE = 3, PLATE = 6;
const gap = P.gearGap(BIG, SMALL, MODULE);

const axle = P.cyl(AXLE, THICK + 4).move(0, 0, PLATE);
const plate = P.join(P.box(gap + 80, 70, PLATE, { r: 6 }).move(gap / 2, 0, 0), axle, axle.move(gap, 0, 0));

// Each gear turns on its axle: its bore is a running gap larger, and it sits 0.5 mm above the plate.
const big = P.gear(BIG, MODULE, THICK, { bore: 2 * (AXLE + P.CLEAR) }).move(0, 0, PLATE + 0.5);
const small = P.gear(SMALL, MODULE, THICK, { bore: 2 * (AXLE + P.CLEAR), meshes: true }).move(gap, 0, PLATE + 0.5);

P.hinge('big', 'plate', 'big gear', { at: [0, 0, 0], axis: [0, 0, 1] });
P.hinge('small', 'plate', 'small gear', { at: [gap, 0, 0], axis: [0, 0, 1] });
P.gears('small', 'big', SMALL, BIG);
P.study('run', { small: [0, 360] }, { frames: 48 });

return [P.part('plate', plate), P.part('big gear', big), P.part('small gear', small)];
