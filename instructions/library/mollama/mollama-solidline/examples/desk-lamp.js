// A desk lamp in four parts, each built on its own and then placed by its anchors. Sizes in mm.
const BASE_W = 140, BASE_D = 100, BASE_H = 18, STEM_R = 8, STEM_H = 220, ARM_L = 180, SHADE_H = 70;

// The base: a rounded slab with two screw holes cut through it.
const slab = P.box(BASE_W, BASE_D, BASE_H, { r: 10 });
const hole = P.cyl(4, BASE_H + 10).move(0, 0, -5);
const base = P.cut(slab, hole.move(-50, -30, 0), hole.move(50, -30, 0));

// The stem stands on the base, toward its back left.
const stem = P.place(P.cyl(STEM_R, STEM_H), 'bottom', base, 'top', { shift: [-40, 20, 0] });

// The arm lies on top of the stem, starting at its left edge, and reaches out to the right.
const arm = P.place(P.box(ARM_L, 14, 14), 'bottom-left', stem, 'top', { shift: [-STEM_R, 0, 0] });

// The shade hangs under the far end of the arm, its narrow end up.
const shade = P.place(P.cone(55, 18, SHADE_H), 'top', arm, 'right-bottom', { shift: [-30, 0, 0] });

return [P.part('base', base), P.part('stem', stem), P.part('arm', arm), P.part('shade', shade)];
