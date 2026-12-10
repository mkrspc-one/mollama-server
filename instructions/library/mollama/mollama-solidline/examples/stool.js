// A three-legged stool: a round seat, three legs set in a ring under it, and a ring that braces the legs. Sizes in mm.
const SEAT_R = 170, SEAT_H = 30, LEG_R = 16, LEG_H = 420, BRACE_AT = 140;

const seat = P.cyl(SEAT_R, SEAT_H).move(0, 0, LEG_H);

// One leg, copied three times round the middle; each stands on the floor and meets the seat's underside.
const leg = P.cyl(LEG_R, LEG_H);
const legs = P.ring(leg, 3, SEAT_R - 45);

// A brace ring around the legs, low down; a tube is a ring with its middle taken out.
const brace = P.tube(SEAT_R - 45 + LEG_R, SEAT_R - 45 - LEG_R, 14).move(0, 0, BRACE_AT);

return [P.part('seat', seat), P.part('legs', legs), P.part('brace', brace)];
