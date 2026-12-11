// A desk lamp that works: heavy base on rubber feet, a hollow stem the cable runs up, a clevis on top, and an upper arm
// that tilts on a hinge pin with a running gap. The shade is a thin shell open at the bottom; the socket passes through its
// top and the bulb hangs inside without touching it. Sizes in mm.
const C = P.CLEAR, FOOT = 3, BASE_R = 75, BASE_H = 20, STEM_X = -40, STEM_R = 9, CABLE_R = 4, STEM_H = 200;
const ARM_T = 10, ARM_H = 12, PIN_R = 4, PLATE_T = 4, CLEVIS_H = 30, SHADE_X = 95;
const baseTop = FOOT + BASE_H, stemTop = baseTop + STEM_H, pivotZ = stemTop + 4 + CLEVIS_H / 2 - 2;

// Base: a heavy disc with the cable hole under the stem, on three rubber feet.
const base = P.cut(P.cyl(BASE_R, BASE_H).move(0, 0, FOOT), P.cyl(CABLE_R, BASE_H + 2).move(STEM_X, 0, FOOT - 1));
const feet = [0, 120, 240].map((a) => P.cyl(6, FOOT).move(60 * Math.cos(a * Math.PI / 180), 60 * Math.sin(a * Math.PI / 180), 0));

// Stem: a tube, so the cable runs inside it from the base to the arm.
const stem = P.tube(STEM_R, CABLE_R, STEM_H).move(STEM_X, 0, baseTop);

// Clevis: two cheeks on a foot, standing on the stem; the arm sits between them with a running gap each side.
const gap = ARM_T + 2 * C;
const cheek = P.box(20, PLATE_T, CLEVIS_H).move(STEM_X, 0, stemTop + 4);
const clevisFoot = P.box(20, gap + 2 * PLATE_T, 4).move(STEM_X, 0, stemTop);
const pinHole = P.cyl(PIN_R, 40).turn(90, 0, 0).move(STEM_X, 20, pivotZ + 2);
const clevis = P.cut(P.join(clevisFoot, cheek.move(0, (gap + PLATE_T) / 2, 0), cheek.move(0, -(gap + PLATE_T) / 2, 0)), pinHole);

// Hinge pin: pressed into the cheeks (same size), running in the arm (a clearance hole), with a head and a washer face.
const pinLen = gap + 2 * PLATE_T;
const pin = P.join(P.cyl(PIN_R, pinLen).turn(90, 0, 0).move(STEM_X, pinLen / 2, pivotZ + 2), P.cyl(6.5, 2).turn(90, 0, 0).move(STEM_X, pinLen / 2 + 2, pivotZ + 2), P.cyl(6.5, 2).turn(90, 0, 0).move(STEM_X, -pinLen / 2, pivotZ + 2));

// Upper arm: a bar from just past the pivot out over the shade, with its clearance hole for the pin.
const armL = SHADE_X + 15 - (STEM_X - 8), armZ = pivotZ + 2 - ARM_H / 2;
const arm = P.cut(P.box(armL, ARM_T, ARM_H, { r: 3 }).move(STEM_X - 8 + armL / 2, 0, armZ), P.cyl(PIN_R + C, 40).turn(90, 0, 0).move(STEM_X, 20, pivotZ + 2));

// Shade: a thin cone shell, open at the bottom, with a hole in its top for the socket.
const SHADE_H = 90, shadeTop = armZ - 25;
const shade = P.cut(P.shell(P.cone(60, 22, SHADE_H), 1.6, { open: 'bottom' }).move(SHADE_X, 0, shadeTop - SHADE_H), P.cyl(12, 10).move(SHADE_X, 0, shadeTop - 5));

// Socket through the shade's top, held to the arm by a short hollow stem; the bulb screws into the socket.
const socket = P.cyl(12, 30).move(SHADE_X, 0, shadeTop - 25);
const hanger = P.tube(5, 2.5, armZ - (shadeTop + 5)).move(SHADE_X, 0, shadeTop + 5);
const bulb = P.join(P.cyl(10, 12).move(SHADE_X, 0, shadeTop - 37), P.ball(24).move(SHADE_X, 0, shadeTop - 84));

// The arm tilts on the pin; everything hung from it moves with it.
P.hinge('tilt', 'clevis', 'upper arm', { at: [STEM_X, 0, pivotZ + 2], axis: [0, 1, 0], limits: [-20, 25] });
P.fix('stem', 'base');
P.fix('clevis', 'stem');
P.fix('hinge pin', 'clevis');
P.fix('foot 1', 'base');
P.fix('foot 2', 'base');
P.fix('foot 3', 'base');
P.fix('hanger', 'upper arm');
P.fix('socket', 'hanger');
P.fix('shade', 'socket');
P.fix('bulb', 'socket');
P.study('tilt the arm', { tilt: [-20, 25] });

return [
  P.part('base', base, { material: 'steel' }), ...feet.map((f, i) => P.part(`foot ${i + 1}`, f, { material: 'rubber' })),
  P.part('stem', stem, { material: 'aluminium' }), P.part('clevis', clevis, { material: 'aluminium' }),
  P.part('hinge pin', pin, { material: 'steel' }), P.part('upper arm', arm, { material: 'aluminium' }),
  P.part('shade', shade, { material: 'aluminium' }), P.part('socket', socket, { material: 'plastic' }),
  P.part('hanger', hanger, { material: 'steel' }), P.part('bulb', bulb, { material: 'glass' })
];
