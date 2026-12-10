/*
 * solidline kit. Real 3D solids drawn as Hairline line art, with an orbit camera.
 *
 *   const S = SolidKit(HL)            HL is the Hairline kernel the page already loaded
 *
 * World: x right, y toward the viewer at azimuth 0, z up. A part is a convex solid; non-convex things are several parts.
 *
 * Geometry (all in local coordinates, immutable, shareable between parts)
 *   S.rr(x0,y0,x1,y1,r,n)          rounded-rectangle plan: array of [x,y]; r 0 gives 4 corners
 *   S.circle(cx,cy,R,n)            plan of a circle (n 24)
 *   S.box(x0,y0,z0,x1,y1,z1,o)     rounded box: o.r plan radius, o.b top bevel (0.5), o.bb bottom bevel, o.n corner steps
 *   S.prism(plan,z0,z1,o)          any convex plan extruded; o.b, o.bb, o.top = a second plan of equal length (taper)
 *   S.cyl(cx,cy,R,z0,z1,o)         upright cylinder
 *   S.lathe(profile,o)             solid of revolution about z from [[r,z],...], bottom to top, convex; o.n sides
 *   S.mark(geom,'+y',pts,o)        a line lying on a face; pts are [x,z] for +-y, [y,z] for +-x, [x,y] for +-z; o.closed, o.tone 'lo'|'mid';
 *                                  o.tint 'p1'..'p3' | 'n1'..'n3' fills the closed shape with the primary (p) or secondary (n) colour, light to strong
 *   S.clip(geom,N,d)               the part of a convex geom where dot(p,N) >= d
 *   S.bounds(geom)                 {min,max}
 * Scene
 *   const sc = S.scene(host, {w,h,az,el,scale})        draws into an svg in host; returns the scene
 *   sc.node(parent,{pos,yaw,tilt,pivot}) -> node       a rigid frame; node.go(prop,to,now,{delay,dur}) eases a channel, node.set(prop,v) jumps
 *   sc.add(node,geom,{id,pos,R,tone,clip,bg,free}) -> part      part.show, part.tone('dim'|'hi'|'pri'|'ok'|'warn'|'err'|'', on)
 *   sc.bar(node,p0,p1,r,o) -> part                     cylinder between two points
 *   sc.hit(node,min,max,data) -> hit                   a pick box that follows the node's TARGET pose (rule: hit areas don't move); data.at = a local point to aim at (for checks)
 *   sc.pick(x,y,filter) -> hit|null                    nearest hit under a viewBox point (data.low: answers only when nothing else is under it)
 *   sc.look({az,el},now,how) / sc.fit(points,now,o)  glides a figure asks for: the angles (how: true jumps, {dur} in ms), centre and scale
 *   sc.focus(point,now,{dur}) / sc.hitPoint(hit)       glide the target onto a world point; zoom and angles stay
 *   sc.view({az,el,zoom?,target?},now,{dur})           glide to a set view, softly
 *   sc.orbit(daz,del) sc.pan(dx,dy) sc.zoomTo(z,x,y) sc.zoomAt(f,x,y) sc.fling(vaz,vel) sc.hold()   what the hand does, at once
 *   With no limits the camera turns all the way round, tilts from 4 to 88 degrees (the scene is drawn from above), pans freely
 *   and zooms from 0.15 to 16. S.scene option limits {az:[lo,hi], el:[lo,hi], zoom:[lo,hi], pan} (degrees, zoom factor, world
 *                                    units the target may leave the fitted centre by) narrows any of them for one figure: a turn
 *                                    or a pan slows over the last stretch and comes to rest at the limit, never springing back
 *   S.scene option snapPan (viewBox pixels, 0): while panning, within this of where the figure framed it, the view is
 *   pulled onto that place, as a turn is pulled onto a set view.
 *   S.scene option snap [{az,el,zoom?,target?}, ...] (and snapWithin, degrees, 12): set viewpoints. While a turn is under
 *   way the view is pulled onto one it comes near, and leaves it once the hand has gone on past it. Once a turn the person let
 *                                    go of has run out, the camera glides onto the nearest one if it was left within reach of
 *                                    it, and stays where it was left otherwise. Without snap a figure has plain free orbit.
 *   sc.project([x,y,z]) -> [sx,sy]    sc.ground(x,y,z) -> [wx,wy]    sc.rayPlane(x,y,'y',v) -> [wx,wy,wz]
 *   sc.projectTo([x,y,z]) -> [sx,sy]  where a point will be once the camera's glide ends
 *   sc.audit() -> {parts, overlaps, floating}          interpenetration and unsupported parts, at the current pose
 *   sc.start() / sc.wake() / sc.destroy()
 * Input
 *   S.input(host, sc, {filter,hover,click,drag,key,home,focus,focused,glide,orbiting,orbited,wheel})   a 3D viewer's controls:
 *                                    with a mouse, left drag pans and middle (wheel button) or right drag turns about the target,
 *                                    easing out after release, shift + left drag turns too; one finger turns and two pan; wheel and pinch zoom toward the pointer (wheel:'focus' = only while the host
 *                                    has focus or ctrl is held, for a figure inside a page that scrolls); a double click glides
 *                                    the target onto the hit under it (focus:false to leave that to the figure) or calls home on
 *                                    empty space; arrows turn and + / - zoom once the host has focus. Pressing on a hit with
 *                                    .drag moves the item, not the camera. The camera never moves unless asked.
 * Placement helpers
 *   S.top(b) S.hang(b,'+y',w,h,t,o) S.sit(b,w,d,h,o)   boxes {min,max} placed relative to another box
 *   S.frameZ([dx,dy,dz])           rotation (9 numbers) that turns local z onto a direction: pass it as `R` to stand a lathe or cylinder on its side
 */
function SolidKit(HL) {
  "use strict";
  const { mk, spring, stepS, tween, tset, tval, tdone, register, clamp } = HL;
  const S = { version: 1 };
  const PI = Math.PI, TAU = PI * 2;
  const rd = (n) => Math.round(n * 10) / 10;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const unit = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

  // ---------------------------------------------------------------- geometry
  function convexPlan(pts) {
    const out = [];
    for (const p of pts) if (!out.length || Math.hypot(p[0] - out[out.length - 1][0], p[1] - out[out.length - 1][1]) > 1e-7) out.push(p);
    if (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < 1e-7) out.pop();
    return out;
  }
  S.rr = (x0, y0, x1, y1, r = 0, n = 3) => {
    r = Math.min(r, (x1 - x0) / 2, (y1 - y0) / 2);
    if (r <= 1e-9) return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const pts = [];
    for (const [cx, cy, a0] of [[x1 - r, y0 + r, -90], [x1 - r, y1 - r, 0], [x0 + r, y1 - r, 90], [x0 + r, y0 + r, 180]])
      for (let k = 0; k <= n; k++) {
        const a = (a0 + 90 * k / n) * PI / 180;
        pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
    return convexPlan(pts);
  };
  S.circle = (cx, cy, R, n = 24) => Array.from({ length: n }, (_, i) => [cx + R * Math.cos(i / n * TAU), cy + R * Math.sin(i / n * TAU)]);

  function inset(plan, b) {
    const n = plan.length;
    let cx = 0, cy = 0;
    for (const p of plan) { cx += p[0] / n; cy += p[1] / n; }
    const en = (i) => {
      const a = plan[i], c = plan[(i + 1) % n];
      let nx = c[1] - a[1], ny = a[0] - c[0];
      const l = Math.hypot(nx, ny) || 1;
      nx /= l; ny /= l;
      if (nx * ((a[0] + c[0]) / 2 - cx) + ny * ((a[1] + c[1]) / 2 - cy) < 0) { nx = -nx; ny = -ny; }
      return [nx, ny];
    };
    return plan.map((p, i) => {
      const na = en((i + n - 1) % n), nb = en(i), d = 1 + na[0] * nb[0] + na[1] * nb[1];
      const mx = (na[0] + nb[0]) / d, my = (na[1] + nb[1]) / d;
      return [p[0] - b * mx, p[1] - b * my];
    });
  }

  /** V: [x,y,z] list; F: index lists; E: [a,b,faceA,faceB] crease edges. Orients each normal away from the centroid. */
  function finish(V, F, E) {
    const n = V.length, v = new Float64Array(n * 3);
    const min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9], cen = [0, 0, 0];
    V.forEach((p, i) => {
      for (let k = 0; k < 3; k++) { v[i * 3 + k] = p[k]; min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); cen[k] += p[k] / n; }
    });
    const fn = new Float64Array(F.length * 3);
    F.forEach((f, i) => {
      let nx = 0, ny = 0, nz = 0, mx = 0, my = 0, mz = 0;
      for (let j = 0; j < f.length; j++) {
        const a = V[f[j]], b = V[f[(j + 1) % f.length]];
        nx += (a[1] - b[1]) * (a[2] + b[2]); ny += (a[2] - b[2]) * (a[0] + b[0]); nz += (a[0] - b[0]) * (a[1] + b[1]);
        mx += a[0] / f.length; my += a[1] / f.length; mz += a[2] / f.length;
      }
      const l = Math.hypot(nx, ny, nz);
      if (l < 1e-9) return;
      nx /= l; ny /= l; nz /= l;
      if (nx * (mx - cen[0]) + ny * (my - cen[1]) + nz * (mz - cen[2]) < 0) { nx = -nx; ny = -ny; nz = -nz; }
      fn[i * 3] = nx; fn[i * 3 + 1] = ny; fn[i * 3 + 2] = nz;
    });
    return { v, n, faces: F, fn, edges: Int32Array.from(E.flat()), marks: [], min, max };
  }

  S.prism = (plan, z0, z1, o = {}) => {
    plan = convexPlan(plan);
    const N = plan.length;
    let mw = 1e9;
    for (let k = 0; k < 2; k++) { let lo = 1e9, hi = -1e9; for (const p of plan) { lo = Math.min(lo, p[k]); hi = Math.max(hi, p[k]); } mw = Math.min(mw, hi - lo); }
    const b = Math.min(o.b ?? 0.5, 0.4 * mw), bb = Math.min(o.bb ?? 0, 0.4 * mw, (z1 - z0) * 0.4);
    const layers = [];
    if (bb > 0) layers.push({ p: inset(plan, bb), z: z0 });
    layers.push({ p: plan, z: bb > 0 ? z0 + bb : z0 });
    if (o.top) {
      layers.push({ p: convexPlan(o.top), z: b > 0 ? z1 - b : z1 });
      if (b > 0) layers.push({ p: inset(convexPlan(o.top), b), z: z1 });
    } else {
      layers.push({ p: plan, z: b > 0 ? z1 - b : z1 });
      if (b > 0) layers.push({ p: inset(plan, b), z: z1 });
    }
    const V = [], F = [], E = [];
    layers.forEach((l) => l.p.forEach((p) => V.push([p[0], p[1], l.z])));
    const at = (li, i) => li * N + (i % N);
    F.push(Array.from({ length: N }, (_, i) => at(0, i)));
    const strips = [];
    for (let li = 0; li + 1 < layers.length; li++) {
      strips.push(F.length);
      for (let i = 0; i < N; i++) F.push([at(li, i), at(li, i + 1), at(li + 1, i + 1), at(li + 1, i)]);
    }
    const capTop = F.length, last = layers.length - 1;
    F.push(Array.from({ length: N }, (_, i) => at(last, i)));
    const topStrip = strips[strips.length - 1];
    for (let i = 0; i < N; i++) E.push([at(last, i), at(last, i + 1), capTop, topStrip + i]);
    const wallStrip = strips[bb > 0 ? 1 : 0];
    for (let i = 0; i < N; i++) {
      const a = plan[(i + N - 1) % N], c = plan[i], d = plan[(i + 1) % N];
      const u = unit([c[0] - a[0], c[1] - a[1], 0]), w = unit([d[0] - c[0], d[1] - c[1], 0]);
      if (dot(u, w) < 0.82) {
        const lo = bb > 0 ? 1 : 0, hi = lo + 1;
        E.push([at(lo, i), at(hi, i), wallStrip + (i + N - 1) % N, wallStrip + i]);
      }
    }
    return finish(V, F, E);
  };
  S.box = (x0, y0, z0, x1, y1, z1, o = {}) => S.prism(S.rr(x0, y0, x1, y1, o.r ?? 0, o.n ?? 3), z0, z1, o);
  S.cyl = (cx, cy, R, z0, z1, o = {}) => S.prism(S.circle(cx, cy, R, o.n ?? 20), z0, z1, o);

  S.lathe = (profile, o = {}) => {
    const n = o.n ?? 18, V = [], F = [], E = [], rows = [];
    profile.forEach(([r, z]) => {
      if (r < 1e-9) { rows.push([V.length]); V.push([0, 0, z]); } else {
        const row = [];
        for (let i = 0; i < n; i++) { row.push(V.length); V.push([r * Math.cos(i / n * TAU), r * Math.sin(i / n * TAU), z]); }
        rows.push(row);
      }
    });
    const first = rows[0].length > 1, lastRow = rows[rows.length - 1].length > 1;
    if (first) F.push(rows[0].slice());
    const strips = [];
    for (let k = 0; k + 1 < rows.length; k++) {
      strips.push(F.length);
      for (let i = 0; i < n; i++) {
        const a = rows[k][i % rows[k].length], b = rows[k][(i + 1) % rows[k].length], c = rows[k + 1][(i + 1) % rows[k + 1].length], d = rows[k + 1][i % rows[k + 1].length];
        F.push([...new Set([a, b, c, d])]);
      }
    }
    let capTop = -1;
    if (lastRow) { capTop = F.length; F.push(rows[rows.length - 1].slice()); }
    const turn = (k) => {
      const a = profile[k - 1], b = profile[k], c = profile[k + 1];
      const u = unit([b[0] - a[0], 0, b[1] - a[1]]), w = unit([c[0] - b[0], 0, c[1] - b[1]]);
      return dot(u, w);
    };
    for (let k = 1; k + 1 < rows.length; k++) if (rows[k].length > 1 && turn(k) < 0.88)
      for (let i = 0; i < n; i++) E.push([rows[k][i], rows[k][(i + 1) % n], strips[k - 1] + i, strips[k] + i]);
    if (capTop >= 0) for (let i = 0; i < n; i++) E.push([rows[rows.length - 1][i], rows[rows.length - 1][(i + 1) % n], capTop, strips[strips.length - 1] + i]);
    return finish(V, F, E);
  };

  const FACE = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] };
  S.mark = (g, key, pts, o = {}) => {
    const nrm = FACE[key], ax = key[1] === 'x' ? 0 : key[1] === 'y' ? 1 : 2, at = key[0] === '+' ? g.max[ax] : g.min[ax];
    let f = 0, best = -2;
    for (let i = 0; i < g.faces.length; i++) {
      const d = g.fn[i * 3] * nrm[0] + g.fn[i * 3 + 1] * nrm[1] + g.fn[i * 3 + 2] * nrm[2];
      if (d > best + 1e-9) { best = d; f = i; }
    }
    const xyz = new Float64Array(pts.length * 3);
    pts.forEach((p, i) => {
      const q = ax === 0 ? [at, p[0], p[1]] : ax === 1 ? [p[0], at, p[1]] : [p[0], p[1], at];
      xyz.set(q, i * 3);
    });
    g.marks.push({ f, xyz, closed: !!o.closed || !!o.tint, tone: o.tone || 'lo', tint: o.tint || null });
    return g;
  };
  S.bounds = (g) => ({ min: g.min.slice(), max: g.max.slice() });

  S.clip = (g, N, d) => {
    const P = (i) => [g.v[i * 3], g.v[i * 3 + 1], g.v[i * 3 + 2]];
    const V = [], key = new Map(), F = [], faceMap = new Map(), cut = [];
    const vid = (p) => {
      const k = Math.round(p[0] * 1e4) + ',' + Math.round(p[1] * 1e4) + ',' + Math.round(p[2] * 1e4);
      let i = key.get(k);
      if (i === undefined) { i = V.length; V.push(p); key.set(k, i); }
      return i;
    };
    g.faces.forEach((f, fi) => {
      const poly = [];
      for (let j = 0; j < f.length; j++) {
        const a = P(f[j]), b = P(f[(j + 1) % f.length]), da = dot(a, N) - d, db = dot(b, N) - d;
        if (da >= 0) poly.push(a);
        if ((da >= 0) !== (db >= 0)) {
          const t = da / (da - db), p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
          poly.push(p); cut.push(p);
        }
      }
      if (poly.length >= 3) { faceMap.set(fi, F.length); F.push(poly.map(vid)); }
    });
    if (!F.length) return null;
    const E = [];
    for (let e = 0; e < g.edges.length; e += 4) {
      const fa = faceMap.get(g.edges[e + 2]), fb = faceMap.get(g.edges[e + 3]);
      if (fa === undefined || fb === undefined) continue;
      const a = P(g.edges[e]), b = P(g.edges[e + 1]), da = dot(a, N) - d, db = dot(b, N) - d;
      if (da < 0 && db < 0) continue;
      let p = a, q = b;
      if (da < 0) { const t = da / (da - db); p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
      if (db < 0) { const t = da / (da - db); q = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
      E.push([vid(p), vid(q), fa, fb]);
    }
    if (cut.length >= 3) {
      const ids = [...new Set(cut.map(vid))];
      if (ids.length >= 3) F.push(ids);
    }
    return finish(V, F, E);
  };

  // ---------------------------------------------------------------- placement
  S.top = (b) => b.max[2];
  S.hang = (b, key, w, h, t, o = {}) => {
    const dx = o.dx ?? 0, dz = o.dz ?? 0, cx = (b.min[0] + b.max[0]) / 2, cz = (b.min[2] + b.max[2]) / 2, cy = (b.min[1] + b.max[1]) / 2;
    if (key === '+y') return { min: [cx - w / 2 + dx, b.max[1], cz - h / 2 + dz], max: [cx + w / 2 + dx, b.max[1] + t, cz + h / 2 + dz] };
    if (key === '-y') return { min: [cx - w / 2 + dx, b.min[1] - t, cz - h / 2 + dz], max: [cx + w / 2 + dx, b.min[1], cz + h / 2 + dz] };
    if (key === '+x') return { min: [b.max[0], cy - w / 2 + dx, cz - h / 2 + dz], max: [b.max[0] + t, cy + w / 2 + dx, cz + h / 2 + dz] };
    return { min: [b.min[0] - t, cy - w / 2 + dx, cz - h / 2 + dz], max: [b.min[0], cy + w / 2 + dx, cz + h / 2 + dz] };
  };
  S.sit = (b, w, d, h, o = {}) => {
    const cx = (b.min[0] + b.max[0]) / 2 + (o.dx ?? 0), cy = (b.min[1] + b.max[1]) / 2 + (o.dy ?? 0);
    return { min: [cx - w / 2, cy - d / 2, b.max[2]], max: [cx + w / 2, cy + d / 2, b.max[2] + h] };
  };

  // ---------------------------------------------------------------- matrices
  const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const mul3 = (a, b) => {
    const o = new Array(9);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    return o;
  };
  const app = (R, p) => [R[0] * p[0] + R[1] * p[1] + R[2] * p[2], R[3] * p[0] + R[4] * p[1] + R[5] * p[2], R[6] * p[0] + R[7] * p[1] + R[8] * p[2]];
  const rotZ = (a) => [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1];
  const rotX = (a) => [1, 0, 0, 0, Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a)];
  const frameZ = (d) => {
    d = unit(d);
    const h = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], u = unit(cross(h, d)), w = cross(d, u);
    return [u[0], w[0], d[0], u[1], w[1], d[1], u[2], w[2], d[2]];
  };

  S.frameZ = frameZ;

  // ---------------------------------------------------------------- scene
  const SVGNS = 'http://www.w3.org/2000/svg';
  let styled = new WeakSet();
  const CSS = `
[data-solid]{--hairline-plate:var(--background-color);--hairline-hi:var(--text-color);--hairline-edge:var(--text-muted);--hairline-mid:var(--border-color);--hairline-lo:var(--border-light,var(--border-color));aspect-ratio:var(--solid-aspect,8/5);width:100%;margin:0 auto;color:var(--text-color);touch-action:pan-y;outline:none;cursor:grab}
[data-solid][data-pick]{cursor:pointer}[data-solid][data-drag]{cursor:grabbing}
[data-solid]>svg{overflow:hidden}
[data-solid] .s-dim path{stroke:color-mix(in srgb,var(--hl-lo) 55%,var(--hairline-plate))}[data-solid] .s-dim path.sil{stroke:color-mix(in srgb,var(--hl-mid) 50%,var(--hairline-plate))}
[data-solid] .s-hi path.sil{stroke:var(--hl-hi)}[data-solid] .s-hi path.nf{stroke:var(--hl-edge)}
[data-solid] .s-pri path.sil{stroke:var(--primary-color)}[data-solid] .s-pri path.nf{stroke:var(--primary-accent-color,var(--primary-color))}
[data-solid] .s-ok path.sil{stroke:var(--success-color)}[data-solid] .s-warn path.sil{stroke:var(--warning-color)}[data-solid] .s-err path.sil{stroke:var(--error-color)}
[data-solid] path.mid{stroke:var(--hl-mid)}
[data-solid] path.tint{stroke:none}
[data-solid] .t-p1{fill:color-mix(in srgb,var(--primary-color) 16%,transparent)}[data-solid] .t-p2{fill:color-mix(in srgb,var(--primary-color) 34%,transparent)}[data-solid] .t-p3{fill:color-mix(in srgb,var(--primary-color) 58%,transparent)}
[data-solid] .t-n1{fill:color-mix(in srgb,var(--secondary-color,var(--warning-color)) 16%,transparent)}[data-solid] .t-n2{fill:color-mix(in srgb,var(--secondary-color,var(--warning-color)) 34%,transparent)}[data-solid] .t-n3{fill:color-mix(in srgb,var(--secondary-color,var(--warning-color)) 58%,transparent)}
[data-solid] .s-dim path.tint{opacity:.35}
@media (prefers-reduced-motion:reduce){[data-solid] path{transition:none}}
`;
  function styleOnce(doc) {
    if (styled.has(doc)) return;
    styled.add(doc);
    const st = doc.createElement('style');
    st.setAttribute('data-solid-style', '');
    st.textContent = CSS;
    doc.head.appendChild(st);
  }

  S.scene = (host, o = {}) => {
    const doc = host.ownerDocument;
    HL.inject(doc);
    styleOnce(doc);
    const bag = HL.disposer();
    host.setAttribute('data-hairline', 'solid');
    host.setAttribute('data-solid', '');
    const addedTab = !host.hasAttribute('tabindex');
    if (addedTab) host.setAttribute('tabindex', '0');
    const sc = { w: o.w || 640, h: o.h || 400, parts: [], nodes: [], hits: [], moving: false };
    const svg = mk('svg', { viewBox: `0 0 ${sc.w} ${sc.h}`, role: 'img', 'aria-label': o.label || 'Interactive 3D drawing', preserveAspectRatio: 'xMidYMid meet' }, host);
    const layer = mk('g', {}, svg);
    sc.svg = svg; sc.host = host;
    host.style.setProperty('--solid-aspect', `${sc.w} / ${sc.h}`);

    const cam = { az: spring((o.az ?? 24) * PI / 180, { k: 90, c: 17, eps: 0.0004 }), el: spring((o.el ?? 27) * PI / 180, { k: 90, c: 17, eps: 0.0004 }), scale: tween(o.scale ?? 1.5), tx: tween(o.tx ?? 0), ty: tween(o.ty ?? 0), tz: tween(o.tz ?? 0), ver: 0 };
    sc.cam = cam;
    const lim = o.limits || null;
    sc.limits = lim;
    cam.zoom = spring(1, { k: 120, c: 22, eps: 0.0004 });
    cam.px = spring(0, { k: 90, c: 19, eps: 0.01 });
    cam.py = spring(0, { k: 90, c: 19, eps: 0.01 });
    cam.raw = { az: o.az ?? 24, el: o.el ?? 27 };
    const EL = [4 * PI / 180, 88 * PI / 180];
    const camNow = (now) => {
      const az = cam.az.x, el = clamp(cam.el.x, EL[0], EL[1]), k = Math.sin(el), zf = Math.cos(el), c = Math.cos(az), s = Math.sin(az), S_ = tval(cam.scale, now) * cam.zoom.x;
      const T = [tval(cam.tx, now) + cam.px.x, tval(cam.ty, now) + cam.py.x, tval(cam.tz, now)];
      const r0 = [S_ * c, -S_ * s, 0], r1 = [S_ * k * s, S_ * k * c, -S_ * zf], r2 = [zf * s, zf * c, k];
      return { az, el, k, zf, c, s, S: S_, T, r0, r1, r2, ox: sc.w / 2 - dot(r0, T), oy: sc.h / 2 - dot(r1, T), v: r2 };
    };
    const camTarget = () => {
      const az = cam.az.t, el = clamp(cam.el.t, EL[0], EL[1]), k = Math.sin(el), zf = Math.cos(el), c = Math.cos(az), s = Math.sin(az), S_ = cam.scale.to * cam.zoom.t;
      const T = [cam.tx.to + cam.px.t, cam.ty.to + cam.py.t, cam.tz.to];
      const r0 = [S_ * c, -S_ * s, 0], r1 = [S_ * k * s, S_ * k * c, -S_ * zf];
      return { k, zf, c, s, S: S_, T, r0, r1, ox: sc.w / 2 - dot(r0, T), oy: sc.h / 2 - dot(r1, T), v: [zf * s, zf * c, k] };
    };
    let cn = camNow(0);

    // ---- nodes
    const nodeMat = (n, tgt) => {
      const ch = tgt ? n.tgt : n.cur;
      const Rn = mul3(rotZ(ch.yaw), rotX(ch.tilt));
      const pv = n.pivot, rp = app(Rn, pv);
      const tn = [ch.x + pv[0] - rp[0], ch.y + pv[1] - rp[1], ch.z + pv[2] - rp[2]];
      if (!n.parent) return { R: Rn, t: tn };
      const P = nodeMat(n.parent, tgt), t = app(P.R, tn);
      return { R: mul3(P.R, Rn), t: [t[0] + P.t[0], t[1] + P.t[1], t[2] + P.t[2]] };
    };
    sc.node = (parent, init = {}) => {
      const pos = init.pos || [0, 0, 0];
      const n = { parent: parent || null, pivot: init.pivot || [0, 0, 0], cur: { x: pos[0], y: pos[1], z: pos[2], yaw: init.yaw || 0, tilt: init.tilt || 0 }, tgt: null, ch: {}, ver: 1, world: null, wver: -1, hid: false };
      n.tgt = { ...n.cur };
      n.set = (prop, v) => { n.cur[prop] = v; n.tgt[prop] = v; delete n.ch[prop]; n.ver++; sc.wake(); };
      n.go = (prop, to, now, opt = {}) => {
        if (n.tgt[prop] === to && n.ch[prop]) return;
        n.tgt[prop] = to;
        let tw = n.ch[prop];
        if (!tw) tw = n.ch[prop] = tween(n.cur[prop], opt.dur || 700);
        else if (opt.dur) { tw.dur = opt.dur; tw.base = opt.dur; }
        tset(tw, to, now, opt.delay || 0);
        sc.wake();
      };
      n.targetMat = () => nodeMat(n, true);
      n.mat = () => nodeMat(n, false);
      sc.nodes.push(n);
      return n;
    };

    // ---- parts
    sc.add = (node, geom, opt = {}) => {
      const g = mk('g', { 'data-part': opt.id || '' }, layer);
      const part = { id: opt.id || '', node, geom, cur: geom, pos: opt.pos || [0, 0, 0], R: opt.R || I3, g, sil: mk('path', { class: 'sil' }, g), cr: mk('path', { class: 'nf lo' }, g), mk1: null, mk2: null, show: true, clip: opt.clip || null, bg: !!opt.bg, free: !!opt.free, tones: new Set(), d: ['', '', '', ''], vis: true, kind: 'solid' };
      part.setTone = (t, on) => {
        if (on === part.tones.has(t)) return;
        on ? part.tones.add(t) : part.tones.delete(t);
        g.classList.toggle('s-' + t, on);
      };
      part.tone = (t) => { for (const x of [...part.tones]) if (x !== t) part.setTone(x, false); if (t) part.setTone(t, true); };
      if (opt.tone) part.tone(opt.tone);
      sc.parts.push(part);
      sc.dirty = true; sc.wake();
      return part;
    };
    sc.addCustom = (node, part) => {
      const g = mk('g', {}, layer);
      Object.assign(part, { node, g, show: true, tones: new Set(), kind: 'custom', pos: part.pos || [0, 0, 0], R: part.R || I3, vis: true });
      part.setTone = (t, on) => { if (on === part.tones.has(t)) return; on ? part.tones.add(t) : part.tones.delete(t); g.classList.toggle('s-' + t, on); };
      part.tone = (t) => { for (const x of [...part.tones]) if (x !== t) part.setTone(x, false); if (t) part.setTone(t, true); };
      sc.parts.push(part);
      sc.dirty = true; sc.wake();
      return part;
    };
    sc.bar = (node, p0, p1, r, o2 = {}) => {
      const d = sub(p1, p0), L = Math.hypot(d[0], d[1], d[2]);
      return sc.add(node, S.cyl(0, 0, r, 0, L, { n: o2.n ?? 12, b: o2.b ?? Math.min(0.3, r / 3) }), { ...o2, pos: p0, R: frameZ(d) });
    };
    sc.remove = (part) => {
      part.g.remove();
      const i = sc.parts.indexOf(part);
      if (i >= 0) sc.parts.splice(i, 1);
      sc.dirty = true;
    };
    sc.drop = (node) => {
      const gone = new Set([node]);
      for (const n of sc.nodes) if (n.parent && gone.has(n.parent)) gone.add(n);
      for (const p of sc.parts.slice()) if (gone.has(p.node)) sc.remove(p);
      sc.hits = sc.hits.filter((h) => !gone.has(h.node));
      sc.nodes = sc.nodes.filter((n) => !gone.has(n));
    };
    sc.hit = (node, min, max, data = {}) => {
      const h = { node, min, max, data, on: true, drag: !!data.drag };
      sc.hits.push(h);
      return h;
    };

    // ---- projection and picking
    sc.project = (p) => [cn.ox + dot(cn.r0, p), cn.oy + dot(cn.r1, p)];
    sc.projectTo = (p) => { const ct = camTarget(); return [ct.ox + dot(ct.r0, p), ct.oy + dot(ct.r1, p)]; };
    sc.ground = (sx, sy, z = 0) => {
      const X = (sx - cn.ox) / cn.S, Y = ((sy - cn.oy) / cn.S + z * cn.zf) / cn.k;
      return [cn.c * X + cn.s * Y, -cn.s * X + cn.c * Y];
    };
    sc.rayPlane = (sx, sy, axis, v) => {
      const p0 = [...sc.ground(sx, sy, 0), 0], d = cn.v, a = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
      const t = (v - p0[a]) / d[a];
      return [p0[0] + d[0] * t, p0[1] + d[1] * t, p0[2] + d[2] * t];
    };
    sc.pick = (sx, sy, filter) => {
      const ct = camTarget();
      const X = (sx - ct.ox) / ct.S, Y = ((sy - ct.oy) / ct.S) / ct.k;
      const p0 = [ct.c * X + ct.s * Y, -ct.s * X + ct.c * Y, 0], d = ct.v;
      let best = null, bt = -1e18;
      for (const h of sc.hits) {
        if (!h.on || (filter && !filter(h))) continue;
        const M = h.node.targetMat(), Rt = [M.R[0], M.R[3], M.R[6], M.R[1], M.R[4], M.R[7], M.R[2], M.R[5], M.R[8]];
        const o2 = app(Rt, sub(p0, M.t)), d2 = app(Rt, d);
        let t0 = -1e18, t1 = 1e18, ok = true;
        for (let a = 0; a < 3; a++) {
          if (Math.abs(d2[a]) < 1e-9) { if (o2[a] < h.min[a] || o2[a] > h.max[a]) { ok = false; break; } continue; }
          let ta = (h.min[a] - o2[a]) / d2[a], tb = (h.max[a] - o2[a]) / d2[a];
          if (ta > tb) [ta, tb] = [tb, ta];
          t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
          if (t0 > t1) { ok = false; break; }
        }
        const score = (h.data.low ? -1e6 : 0) + t1;
        if (ok && score > bt) { bt = score; best = h; }
      }
      return best;
    };
    sc.hitCenter = (h) => {
      const M = h.node.targetMat(), l = h.data.at || [(h.min[0] + h.max[0]) / 2, (h.min[1] + h.max[1]) / 2, (h.min[2] + h.max[2]) / 2], c = app(M.R, l);
      const ct = camTarget();
      const p = [c[0] + M.t[0], c[1] + M.t[1], c[2] + M.t[2]];
      return [ct.ox + dot(ct.r0, p), ct.oy + dot(ct.r1, p)];
    };

    // ---- camera control (after three.js OrbitControls: the camera turns about a target point, pans it, and zooms toward
    // the pointer; it moves on its own only when a figure asks for a glide: look, fit, focus)
    const elDeg = [EL[0] * 180 / PI, EL[1] * 180 / PI];
    const clampAz = (d) => (lim && lim.az ? clamp(d, lim.az[0], lim.az[1]) : d);
    const clampEl = (d) => (lim && lim.el ? clamp(d, lim.el[0], lim.el[1]) : clamp(d, elDeg[0], elDeg[1]));
    // a step toward a limit shrinks over the last few degrees, so the camera comes to rest at it and never springs back
    const soft = (v, d, lo, hi, zone) => {
      if (d > 0 && v > hi - zone) d *= Math.max(0, (hi - v) / zone);
      else if (d < 0 && v < lo + zone) d *= Math.max(0, (v - lo) / zone);
      return clamp(v + d, lo, hi);
    };
    const pace = (sp, dur) => { const w = 6000 / Math.max(120, dur); sp.k = w * w; sp.c = 2 * w; };
    /** Glide the angles to az / el (degrees). The third argument is true to jump, or { dur } in ms for a slower glide. */
    sc.look = (a, now, how) => {
      const dur = how && how !== true && how.dur ? how.dur : 620;
      cam.spin = null; cam.hand = null; cam.handPan = null;
      if (a.az !== undefined) { cam.raw.az = clampAz(a.az); cam.az.t = cam.raw.az * PI / 180; pace(cam.az, dur); }
      if (a.el !== undefined) { cam.raw.el = clampEl(a.el); cam.el.t = cam.raw.el * PI / 180; pace(cam.el, dur); }
      if (how === true) { cam.az.x = cam.az.t; cam.el.x = cam.el.t; cam.az.v = cam.el.v = 0; }
      sc.wake();
    };
    /** Turn by degrees, at once (a drag): the angles follow the hand, and stop softly at the limits. */
    sc.orbit = (daz, del) => {
      // The hand's own angle is kept apart from the one drawn, so a set view near it can hold the drawing a while.
      if (!cam.hand) cam.hand = { az: cam.az.x * 180 / PI, el: cam.el.x * 180 / PI };
      const elL = (lim && lim.el) || elDeg, hand = cam.hand;
      hand.az = lim && lim.az ? soft(hand.az, daz, lim.az[0], lim.az[1], 9) : hand.az + daz;
      hand.el = soft(hand.el, del, elL[0], elL[1], 7);
      const near = pulled(hand.az, hand.el);
      cam.raw.az = near.az; cam.raw.el = near.el;
      cam.az.x = cam.az.t = cam.raw.az * PI / 180; cam.el.x = cam.el.t = cam.raw.el * PI / 180;
      cam.az.v = cam.el.v = 0;
      sc.wake();
    };
    /** Let a turn run on after the hand lets go, in degrees a second; it eases out. sc.hold() stops it. */
    sc.fling = (vaz, vel) => { cam.spin = Math.hypot(vaz, vel) > 2 ? [clamp(vaz, -360, 360), clamp(vel, -240, 240)] : null; cam.settle = true; sc.wake(); };
    sc.hold = () => { cam.spin = null; cam.settle = false; cam.hand = null; cam.handPan = null; };
    /** Glide to a set view { az, el, zoom?, target? }: a soft ease, never a jump. */
    sc.view = (v, now, opt = {}) => {
      const dur = opt.dur ?? 1100, zl = (lim && lim.zoom) || [0.15, 16];
      sc.look({ az: v.az, el: v.el }, now, { dur });
      if (v.zoom) { pace(cam.zoom, dur); cam.zoom.t = clamp(v.zoom, zl[0], zl[1]); }
      if (v.target) sc.focus(v.target, now, { dur });
      sc.wake();
    };
    /** With the scene option snap: [views], the camera left near one of them glides onto it; left anywhere else it stays. */
    const snap = o.snap || null, snapWithin = o.snapWithin ?? 12, snapPan = o.snapPan || 0;
    // A set view pulls a turn onto it: held exactly in the inner part of its reach, eased toward it in the outer part.
    const ease = (d, reach) => { const t = clamp((d - reach * 0.35) / (reach * 0.65), 0, 1); return 1 - t * t * (3 - 2 * t); };
    function pulled(az, el) {
      if (!snap || !snap.length) return { az, el };
      let best = null, bd = snapWithin;
      for (const v of snap) { const d = Math.hypot(v.az - az, v.el - el); if (d < bd) { bd = d; best = v; } }
      if (!best) return { az, el };
      const k = ease(bd, snapWithin);
      return { az: az + (best.az - az) * k, el: el + (best.el - el) * k };
    }
    sc.snapNear = (now) => {
      if (!snap || !snap.length) return false;
      const az = cam.az.x * 180 / PI, el = cam.el.x * 180 / PI;
      let best = null, bd = snapWithin;
      for (const v of snap) { const d = Math.hypot(v.az - az, v.el - el); if (d < bd) { bd = d; best = v; } }
      if (!best || bd < 0.2) return false;
      sc.view(best, now);
      return true;
    };
    sc.settle = () => {};
    /** Move the target by a number of viewBox pixels (a pan): the room follows the hand. */
    sc.pan = (dx, dy) => {
      const ct = camTarget(), X = -dx / ct.S, Y = -dy / (ct.S * ct.k), lm = (lim && lim.pan) || 1e9, zone = lm * 0.3;
      if (!cam.handPan) cam.handPan = { x: cam.px.t, y: cam.py.t };
      const hand = cam.handPan;
      hand.x = soft(hand.x, ct.c * X + ct.s * Y, -lm, lm, zone);
      hand.y = soft(hand.y, -ct.s * X + ct.c * Y, -lm, lm, zone);
      // Near where the figure framed it (no pan), the view is pulled back onto that place.
      const reach = snapPan / ct.S, d = Math.hypot(hand.x, hand.y), k = reach > 0 && d < reach ? ease(d, reach) : 0;
      cam.px.x = cam.px.t = hand.x * (1 - k);
      cam.py.x = cam.py.t = hand.y * (1 - k);
      cam.px.v = cam.py.v = 0;
      sc.wake();
    };
    /** Zoom to an absolute factor about a viewBox point: the world point under it stays under it. */
    sc.zoomTo = (z, sx, sy) => {
      const zl = (lim && lim.zoom) || [0.15, 16], z0 = cam.zoom.t, z1 = clamp(z, zl[0], zl[1]);
      if (z1 === z0) return;
      cam.zoom.k = 120; cam.zoom.c = 22;
      const ct = camTarget(), X0 = (sx - ct.ox) / ct.S, Y0 = ((sy - ct.oy) / ct.S + ct.T[2] * ct.zf) / ct.k;
      const P = [ct.c * X0 + ct.s * Y0, -ct.s * X0 + ct.c * Y0];
      cam.zoom.t = z1;
      const S1 = cam.scale.to * z1, a = (sx - sc.w / 2) / S1, b = (sy - sc.h / 2) / S1 / ct.k;
      const u = ct.c * a + ct.s * b, v = -ct.s * a + ct.c * b, lm = (lim && lim.pan) || 1e9;
      cam.px.t = clamp(P[0] - u - cam.tx.to, -lm, lm); cam.py.t = clamp(P[1] - v - cam.ty.to, -lm, lm);
      sc.wake();
    };
    sc.zoomAt = (f, sx, sy) => sc.zoomTo(cam.zoom.t * f, sx, sy);
    // what the hand did (pan, zoom) becomes the place a glide starts from
    const fold = (now, zoom) => {
      const x = tval(cam.tx, now) + cam.px.x, y = tval(cam.ty, now) + cam.py.x;
      cam.tx = tween(x); cam.ty = tween(y);
      cam.px.x = cam.px.t = cam.py.x = cam.py.t = 0; cam.px.v = cam.py.v = 0;
      if (zoom) { cam.scale = tween(tval(cam.scale, now) * cam.zoom.x); cam.zoom.x = cam.zoom.t = 1; cam.zoom.v = 0; }
      cam.spin = null;
    };
    /** Glide the target to a world point (a double click, a picked item); zoom and angles stay as they are. */
    sc.focus = (p, now, opt = {}) => {
      fold(now, false);
      const dur = opt.dur ?? 900;
      for (const [tw, to] of [[cam.tx, p[0]], [cam.ty, p[1]], [cam.tz, p[2] ?? 0]]) { tw.dur = dur; tw.base = dur; tset(tw, to, now, opt.delay || 0); }
      sc.wake();
    };
    sc.hitPoint = (h) => {
      const M = h.node.targetMat(), l = h.data.at || [(h.min[0] + h.max[0]) / 2, (h.min[1] + h.max[1]) / 2, (h.min[2] + h.max[2]) / 2], c = app(M.R, l);
      return [c[0] + M.t[0], c[1] + M.t[1], c[2] + M.t[2]];
    };
    /** Centre and scale so the world points fill the frame at the camera's target angles. */
    sc.fit = (pts, now, opt = {}) => {
      const ct = camTarget(), c0 = { ...ct, S: 1, r0: [ct.c, -ct.s, 0], r1: [ct.k * ct.s, ct.k * ct.c, -ct.zf] };
      let a = 1e9, b = -1e9, cmin = 1e9, d = -1e9, mx = [0, 0, 0];
      for (const p of pts) {
        const x = dot(c0.r0, p), y = dot(c0.r1, p);
        a = Math.min(a, x); b = Math.max(b, x); cmin = Math.min(cmin, y); d = Math.max(d, y);
        for (let i = 0; i < 3; i++) mx[i] += p[i] / pts.length;
      }
      const m = opt.margin ?? 0.9, S_ = Math.min(sc.w * m / (b - a), sc.h * m / (d - cmin), opt.max ?? 6);
      const cx = (a + b) / 2, cy = (cmin + d) / 2;
      // the world point that projects to the middle of those extents, on the plane through the mean of the points
      const T = [0, 0, mx[2]];
      const det = ct.c * ct.k * ct.c + ct.s * ct.k * ct.s;
      const px = (cx * ct.k * ct.c + ct.s * (cy + ct.zf * mx[2])) / det, py = (-ct.s * cx * ct.k + ct.c * (cy + ct.zf * mx[2])) / det;
      T[0] = px; T[1] = py;
      if (!opt.keepZoom) fold(now, true);
      const dur = opt.dur ?? 700;
      for (const [tw, to] of [[cam.scale, S_], [cam.tx, T[0]], [cam.ty, T[1]], [cam.tz, T[2]]]) { tw.dur = dur; tw.base = dur; tset(tw, to, now, opt.delay || 0); }
      sc.wake();
    };

    // ---- drawing
    const KEYS = new Float64Array(4096), HOUT = new Int32Array(8200);
    const hullPts = (sx, sy, n) => {
      const keys = KEYS.subarray(0, n);
      for (let i = 0; i < n; i++) keys[i] = Math.round((sx[i] + sy[i] * 1e-4 + 4096) * 64) * 4096 + i;
      keys.sort();
      const idx = new Int32Array(n);
      for (let i = 0; i < n; i++) idx[i] = keys[i] % 4096;
      const out = HOUT;
      let m = 0;
      const cr = (o, a, b) => (sx[a] - sx[o]) * (sy[b] - sy[o]) - (sy[a] - sy[o]) * (sx[b] - sx[o]);
      for (let k = 0; k < n; k++) { while (m > 1 && cr(out[m - 2], out[m - 1], idx[k]) <= 0) m--; out[m++] = idx[k]; }
      const lo = m + 1;
      for (let k = n - 2; k >= 0; k--) { while (m >= lo && cr(out[m - 2], out[m - 1], idx[k]) <= 0) m--; out[m++] = idx[k]; }
      return out.subarray(0, m - 1);
    };
    const SX = new Float64Array(4096), SY = new Float64Array(4096);
    const vworld = (M, part) => {
      const R = mul3(M.R, part.R), t0 = app(M.R, part.pos);
      return { R, t: [t0[0] + M.t[0], t0[1] + M.t[1], t0[2] + M.t[2]] };
    };
    // a line that lost its numbers (a part thousands of pixels off-screen while culling is off) is left undrawn
    const setD = (part, slot, el, d) => { if (d.includes('NaN')) d = ''; if (part.d[slot] !== d) { part.d[slot] = d; el.setAttribute('d', d); } };

    function drawSolid(part, W, c) {
      let geom = part.geom;
      if (part.clip) {
        const N = part.clip.N, d = part.clip.d;
        const Nl = [W.R[0] * N[0] + W.R[3] * N[1] + W.R[6] * N[2], W.R[1] * N[0] + W.R[4] * N[1] + W.R[7] * N[2], W.R[2] * N[0] + W.R[5] * N[1] + W.R[8] * N[2]];
        const dl = d - dot(N, W.t);
        let lo = 0, hi = 0;
        for (let a = 0; a < 3; a++) { const x0 = Nl[a] * geom.min[a], x1 = Nl[a] * geom.max[a]; lo += Math.min(x0, x1); hi += Math.max(x0, x1); }
        if (hi <= dl + 1e-6) { part.vis = false; return; }
        if (lo < dl - 1e-6) {
          const key = Nl.map((x) => x.toFixed(3)).join() + '|' + dl.toFixed(2);
          if (!part.cache || part.cache.key !== key) part.cache = { key, geom: S.clip(part.geom, Nl, dl) };
          geom = part.cache.geom;
          if (!geom) { part.vis = false; return; }
        }
      }
      part.vis = true;
      part.cur = geom;
      const A = [0, 0, 0, 0, 0, 0, 0, 0, 0], r0 = c.r0, r1 = c.r1, r2 = c.r2, R = W.R;
      for (let j = 0; j < 3; j++) {
        A[j] = r0[0] * R[j] + r0[1] * R[3 + j] + r0[2] * R[6 + j];
        A[3 + j] = r1[0] * R[j] + r1[1] * R[3 + j] + r1[2] * R[6 + j];
        A[6 + j] = r2[0] * R[j] + r2[1] * R[3 + j] + r2[2] * R[6 + j];
      }
      const bx = c.ox + dot(r0, W.t), by = c.oy + dot(r1, W.t), bz = dot(r2, W.t);
      const v = geom.v, n = geom.n;
      let mnx = 1e9, mxx = -1e9, mny = 1e9, mxy = -1e9;
      for (let i = 0; i < n; i++) {
        const x = v[i * 3], y = v[i * 3 + 1], z = v[i * 3 + 2];
        const sx = A[0] * x + A[1] * y + A[2] * z + bx, sy = A[3] * x + A[4] * y + A[5] * z + by;
        SX[i] = sx; SY[i] = sy;
        if (sx < mnx) mnx = sx; if (sx > mxx) mxx = sx; if (sy < mny) mny = sy; if (sy > mxy) mxy = sy;
      }
      part.box = [mnx, mny, mxx, mxy];
      if (sc.cull !== false && (mxx < -40 || mnx > sc.w + 40 || mxy < -40 || mny > sc.h + 40)) { part.vis = false; return; }
      const hp = hullPts(SX, SY, n);
      const hl_ = hp.length * 2, hull = part.hull && part.hull.length === hl_ ? part.hull : (part.hull = new Float64Array(hl_));
      for (let i = 0; i < hp.length; i++) { hull[i * 2] = SX[hp[i]]; hull[i * 2 + 1] = SY[hp[i]]; }
      let d = 'M';
      for (let i = 0; i < hp.length; i++) d += (i ? 'L' : '') + rd(SX[hp[i]]) + ' ' + rd(SY[hp[i]]);
      setD(part, 0, part.sil, d + 'Z');
      // faces turned toward the viewer
      const nf = geom.faces.length, fr = part.front && part.front.length >= nf ? part.front : (part.front = new Uint8Array(nf)), fn = geom.fn;
      const vv = c.v;
      for (let f = 0; f < nf; f++) {
        const x = fn[f * 3], y = fn[f * 3 + 1], z = fn[f * 3 + 2];
        const wx = R[0] * x + R[1] * y + R[2] * z, wy = R[3] * x + R[4] * y + R[5] * z, wz = R[6] * x + R[7] * y + R[8] * z;
        fr[f] = wx * vv[0] + wy * vv[1] + wz * vv[2] > 1e-4 ? 1 : 0;
      }
      let cd = '', lx = NaN, ly = NaN;
      const ed = geom.edges;
      for (let e = 0; e < ed.length; e += 4) {
        if (!fr[ed[e + 2]] || !fr[ed[e + 3]]) continue;
        const a = ed[e], b = ed[e + 1], ax = rd(SX[a]), ay = rd(SY[a]), bx2 = rd(SX[b]), by2 = rd(SY[b]);
        cd += (ax === lx && ay === ly ? '' : 'M' + ax + ' ' + ay) + 'L' + bx2 + ' ' + by2;
        lx = bx2; ly = by2;
      }
      setD(part, 1, part.cr, cd);
      if (geom.marks.length && !part.clip) {
        let m1 = '', m2 = '';
        const tint = {};
        for (const m of geom.marks) {
          if (!fr[m.f]) continue;
          const xyz = m.xyz;
          let s = '';
          for (let i = 0; i < xyz.length / 3; i++) {
            const x = xyz[i * 3], y = xyz[i * 3 + 1], z = xyz[i * 3 + 2];
            s += (i ? 'L' : 'M') + rd(A[0] * x + A[1] * y + A[2] * z + bx) + ' ' + rd(A[3] * x + A[4] * y + A[5] * z + by);
          }
          if (m.closed) s += 'Z';
          if (m.tint) tint[m.tint] = (tint[m.tint] || '') + s;
          else if (m.tone === 'mid') m2 += s; else m1 += s;
        }
        // tints lie on the face under every line of it, each strength one path
        part.tint = part.tint || {};
        for (const k of new Set([...Object.keys(tint), ...Object.keys(part.tint)])) {
          if (!part.tint[k]) { if (!tint[k]) continue; part.tint[k] = { el: mk('path', { class: `tint t-${k}` }, part.g), d: '' }; part.g.insertBefore(part.tint[k].el, part.cr); }
          const t = part.tint[k], d = tint[k] || '';
          if (t.d !== d) { t.d = d; t.el.setAttribute('d', d); }
        }
        if (m1 && !part.mk1) part.mk1 = mk('path', { class: 'nf lo' }, part.g);
        if (m2 && !part.mk2) part.mk2 = mk('path', { class: 'nf mid' }, part.g);
        if (part.mk1) setD(part, 2, part.mk1, m1);
        if (part.mk2) setD(part, 3, part.mk2, m2);
      } else {
        // a part whose geometry was swapped for one without marks (a drawer front that gains its holder) must not keep the old lines
        if (part.mk1) setD(part, 2, part.mk1, '');
        if (part.mk2) setD(part, 3, part.mk2, '');
        for (const t of Object.values(part.tint || {})) if (t.d) { t.d = ''; t.el.setAttribute('d', ''); }
      }
      // oriented box for ordering
      const hl = [(geom.max[0] - geom.min[0]) / 2, (geom.max[1] - geom.min[1]) / 2, (geom.max[2] - geom.min[2]) / 2];
      const cl = [(geom.max[0] + geom.min[0]) / 2, (geom.max[1] + geom.min[1]) / 2, (geom.max[2] + geom.min[2]) / 2];
      const cw = app(R, cl);
      part.obb = { c: [cw[0] + W.t[0], cw[1] + W.t[1], cw[2] + W.t[2]], ax: [[R[0], R[3], R[6]], [R[1], R[4], R[7]], [R[2], R[5], R[8]]], h: hl };
    }

    // two convex outlines on the screen: false when a line separates them (then their order does not matter)
    function hullsTouch(a, b) {
      for (const P of [a, b]) {
        const n = P.length / 2;
        for (let i = 0; i < n; i++) {
          const x0 = P[i * 2], y0 = P[i * 2 + 1], x1 = P[((i + 1) % n) * 2], y1 = P[((i + 1) % n) * 2 + 1], nx = y1 - y0, ny = x0 - x1;
          let a0 = 1e18, a1 = -1e18, b0 = 1e18, b1 = -1e18;
          for (let k = 0; k < a.length; k += 2) { const d = nx * a[k] + ny * a[k + 1]; if (d < a0) a0 = d; if (d > a1) a1 = d; }
          for (let k = 0; k < b.length; k += 2) { const d = nx * b[k] + ny * b[k + 1]; if (d < b0) b0 = d; if (d > b1) b1 = d; }
          const eps = 0.05 * Math.hypot(nx, ny);
          if (a1 < b0 - eps || b1 < a0 - eps) return false;
        }
      }
      return true;
    }

    function sepOrder(a, b, vv) {
      const A = a.obb, B = b.obb, d = [B.c[0] - A.c[0], B.c[1] - A.c[1], B.c[2] - A.c[2]];
      let best = 0, bg = -1e9, anyGap = -1e9, anyOrder = 0;
      const test = (L) => {
        const l = Math.hypot(L[0], L[1], L[2]);
        if (l < 1e-6) return;
        L = [L[0] / l, L[1] / l, L[2] / l];
        let ra = 0, rb = 0;
        for (let i = 0; i < 3; i++) { ra += A.h[i] * Math.abs(dot(L, A.ax[i])); rb += B.h[i] * Math.abs(dot(L, B.ax[i])); }
        const dist = dot(L, d), gap = Math.abs(dist) - ra - rb;
        if (gap < -1e-3) return;
        const lv = dot(L, vv), bNearer = (dist > 0) === (lv > 0);
        if (gap > anyGap) { anyGap = gap; anyOrder = bNearer ? 1 : -1; }
        if (Math.abs(lv) > 0.03 && gap > bg) { bg = gap; best = bNearer ? 1 : -1; }
      };
      for (let i = 0; i < 3; i++) test(A.ax[i]);
      for (let i = 0; i < 3; i++) test(B.ax[i]);
      if (!best) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) test(cross(A.ax[i], B.ax[j]));
      return best || anyOrder;
    }

    let order = [];
    function sortParts(list, vv) {
      const n = list.length, out = new Array(n);
      const dep = list.map((p) => dot(p.obb.c, vv));
      const idx = list.map((_, i) => i).sort((i, j) => list[i].box[0] - list[j].box[0]);
      const adj = Array.from({ length: n }, () => []), indeg = new Int32Array(n);
      for (let ii = 0; ii < n; ii++) {
        const i = idx[ii], a = list[i].box;
        for (let jj = ii + 1; jj < n; jj++) {
          const j = idx[jj], b = list[j].box;
          if (b[0] > a[2]) break;
          if (b[1] > a[3] || b[3] < a[1]) continue;
          const o2 = sepOrder(list[i], list[j], vv);
          // an order that goes against the depth of the centres is where cycles start: keep it only if the outlines really touch
          if (o2 !== 0 && (o2 > 0) !== (dep[i] < dep[j]) && list[i].hull && list[j].hull && !hullsTouch(list[i].hull, list[j].hull)) continue;
          if (o2 > 0) { adj[i].push(j); indeg[j]++; } else if (o2 < 0) { adj[j].push(i); indeg[i]++; }
        }
      }
      const ready = [], done = new Uint8Array(n);
      for (let i = 0; i < n; i++) if (!indeg[i]) ready.push(i);
      let m = 0;
      const next = () => {
        let bi = -1, bd = 1e18;
        for (let k = 0; k < ready.length; k++) if (dep[ready[k]] < bd) { bd = dep[ready[k]]; bi = k; }
        return bi;
      };
      while (m < n) {
        let k = next(), i;
        if (k < 0) {
          i = -1; let bd = 1e18;
          for (let q = 0; q < n; q++) if (!done[q] && dep[q] < bd) { bd = dep[q]; i = q; }
          sc.cycles = (sc.cycles || 0) + 1;
          const log = sc.cycleLog || (sc.cycleLog = new Set());
          if (log.size < 24) for (let q = 0; q < n; q++) if (!done[q] && q !== i && (adj[q].includes(i) || adj[i].includes(q))) log.add(list[i].id + ' | ' + list[q].id);
        } else { i = ready[k]; ready.splice(k, 1); }
        done[i] = 1; out[m++] = list[i];
        for (const j of adj[i]) if (!done[j] && --indeg[j] === 0) ready.push(j);
      }
      return out;
    }

    let lastCam = '';
    sc.render = (now, force) => {
      cn = camNow(now);
      const ck = [cn.az, cn.el, cn.S, cn.ox, cn.oy].map((x) => x.toFixed(4)).join();
      const camMoved = ck !== lastCam;
      lastCam = ck;
      const list = [], T0 = performance.now();
      const mats = new Map();
      for (const p of sc.parts) {
        const n = p.node;
        let hidden = !p.show;
        for (let q = n; q && !hidden; q = q.parent) if (q.hid) hidden = true;
        if (hidden) { if (!p.hiddenSet) { p.g.setAttribute('display', 'none'); p.hiddenSet = true; } p.vis = false; continue; }
        let M = mats.get(n);
        if (!M) { M = n.mat(); mats.set(n, M); }
        const W = vworld(M, p);
        if (sc.cull !== false && p.geom) {
          const g = p.geom, lc = [(g.min[0] + g.max[0]) / 2, (g.min[1] + g.max[1]) / 2, (g.min[2] + g.max[2]) / 2], rr = Math.hypot(g.max[0] - g.min[0], g.max[1] - g.min[1], g.max[2] - g.min[2]) / 2 * cn.S + 6;
          const cw = app(W.R, lc), q = [cw[0] + W.t[0], cw[1] + W.t[1], cw[2] + W.t[2]], sx = cn.ox + dot(cn.r0, q), sy = cn.oy + dot(cn.r1, q);
          if (sx + rr < 0 || sx - rr > sc.w || sy + rr < 0 || sy - rr > sc.h) { if (!p.hiddenSet) { p.g.setAttribute('display', 'none'); p.hiddenSet = true; } p.vis = false; continue; }
        }
        if (p.kind === 'custom') { p.draw(W, cn, now); p.vis = true; } else drawSolid(p, W, cn);
        if (!p.vis) { if (!p.hiddenSet) { p.g.setAttribute('display', 'none'); p.hiddenSet = true; } continue; }
        if (p.hiddenSet) { p.g.removeAttribute('display'); p.hiddenSet = false; }
        list.push(p);
      }
      const T1 = performance.now();
      // ground slabs (bg: a floor, a mat) lie under everything: drawn first, lowest first, never part of the sort
      const ord = list.some((p) => p.bg) ? list.filter((p) => p.bg).sort((a, b) => a.obb.c[2] - b.obb.c[2]).concat(sortParts(list.filter((p) => !p.bg), cn.v)) : sortParts(list, cn.v);
      const T2 = performance.now();
      let same = ord.length === order.length;
      for (let i = 0; same && i < ord.length; i++) if (ord[i] !== order[i]) same = false;
      if (!same) {
        const f = doc.createDocumentFragment();
        for (const p of ord) f.appendChild(p.g);
        layer.appendChild(f);
        order = ord;
      }
      sc.order = ord;
      sc.dirty = false;
      const T3 = performance.now(), pr = sc.prof || (sc.prof = { draw: 0, sort: 0, dom: 0, n: 0 });
      pr.draw += T1 - T0; pr.sort += T2 - T1; pr.dom += T3 - T2; pr.n++;
    };

    sc.frame = (dt, now) => {
      let moving = false;
      if (stepS(cam.az, dt)) moving = true;
      if (stepS(cam.el, dt)) moving = true;
      if (stepS(cam.zoom, dt)) moving = true;
      if (stepS(cam.px, dt)) moving = true;
      if (stepS(cam.py, dt)) moving = true;
      if (cam.spin) {
        sc.orbit(cam.spin[0] * dt, cam.spin[1] * dt);
        const f = Math.exp(-dt * 4.5);
        cam.spin = [cam.spin[0] * f, cam.spin[1] * f];
        if (Math.hypot(cam.spin[0], cam.spin[1]) < 1.5) cam.spin = null; else moving = true;
      }
      if (cam.settle && !cam.spin) { cam.settle = false; if (sc.snapNear(now)) moving = true; }
      for (const tw of [cam.scale, cam.tx, cam.ty, cam.tz]) if (!tdone(tw, now)) moving = true;
      for (const n of sc.nodes) {
        for (const prop in n.ch) {
          const tw = n.ch[prop], v = tval(tw, now);
          if (v !== n.cur[prop]) { n.cur[prop] = v; n.ver++; }
          if (tdone(tw, now)) { n.cur[prop] = tw.to; delete n.ch[prop]; n.ver++; } else moving = true;
        }
      }
      const t0 = performance.now();
      sc.render(now);
      sc.lastMs = performance.now() - t0;
      sc.frames = (sc.frames || 0) + 1;
      sc.msSum = (sc.msSum || 0) + sc.lastMs;
      sc.msMax = Math.max(sc.msMax || 0, sc.lastMs);
      sc.moving = moving;
      return moving;
    };
    sc.dirty = true;
    const reg = register(host, (dt, now) => sc.frame(dt, now));
    sc.wake = () => reg.wake();
    sc.start = sc.wake;
    sc.resize = (w, h) => {
      if (w === sc.w && h === sc.h) return;
      sc.w = w; sc.h = h;
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      host.style.setProperty('--solid-aspect', `${w} / ${h}`);
      sc.wake();
    };

    // ---- audit: the pose as it stands
    sc.audit = (opt = {}) => {
      sc.cull = false; sc.render(performance.now());
      const tol = opt.tol ?? 0.2, items = [];
      for (const p of sc.parts) {
        if (!p.show || p.kind !== 'solid' || !p.obb || !p.vis) continue;
        let hidden = false;
        for (let q = p.node; q; q = q.parent) if (q.hid) hidden = true;
        if (!hidden) items.push(p);
      }
      sc.cull = true;
      const overlaps = [], touching = new Set();
      for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
        const A = items[i].obb, B = items[j].obb, d = sub(B.c, A.c);
        let sep = -1e9;
        const test = (L) => {
          const l = Math.hypot(L[0], L[1], L[2]);
          if (l < 1e-6) return;
          L = [L[0] / l, L[1] / l, L[2] / l];
          let ra = 0, rb = 0;
          for (let k = 0; k < 3; k++) { ra += A.h[k] * Math.abs(dot(L, A.ax[k])); rb += B.h[k] * Math.abs(dot(L, B.ax[k])); }
          sep = Math.max(sep, Math.abs(dot(L, d)) - ra - rb);
        };
        for (let k = 0; k < 3; k++) { test(A.ax[k]); test(B.ax[k]); }
        for (let k = 0; k < 3; k++) for (let m = 0; m < 3; m++) test(cross(A.ax[k], B.ax[m]));
        if (sep < -tol) overlaps.push([items[i].id, items[j].id, +(-sep).toFixed(2)]);
        if (sep <= 0.15) { touching.add(i); touching.add(j); }
      }
      const floating = items.filter((p, i) => !touching.has(i) && !p.free && !p.bg).map((p) => p.id);
      sc.render(performance.now());
      return { parts: items.length, overlaps, floating, cycles: sc.cycles || 0, cycleLog: sc.cycleLog ? [...sc.cycleLog] : [] };
    };

    sc.destroy = () => {
      reg.unregister();
      bag.dispose();
      svg.remove();
      host.removeAttribute('data-hairline'); host.removeAttribute('data-solid'); host.removeAttribute('data-pick'); host.removeAttribute('data-drag');
      if (addedTab) host.removeAttribute('tabindex');
      host.style.removeProperty('--solid-aspect');
      host.style.removeProperty('touch-action');
      if (!host.getAttribute('style')) host.removeAttribute('style');
      sc.parts = []; sc.nodes = []; sc.hits = [];
    };
    sc.bag = bag;
    sc.camNow = () => cn;
    sc.render(performance.now());
    return sc;
  };

  // ---------------------------------------------------------------- input
  // The controls of a 3D viewer: with a mouse, left drag pans and middle or right drag (or shift + left drag) turns about the
  // target; on a touch screen one finger turns and two pan; the wheel
  // and a pinch zoom toward the pointer, a turn eases out after the hand lets go, a double click glides the target onto
  // what is under it, arrow keys turn and + / - zoom while the stage has focus. Pressing on a hit with `drag` moves that
  // item instead of the camera.
  S.input = (host, sc, h = {}) => {
    const bag = sc.bag;
    let down = null, dragging = null, hover = null;
    const box = () => host.getBoundingClientRect();
    const pt = (e) => {
      const r = box();
      return [(e.clientX - r.left) / r.width * sc.w, (e.clientY - r.top) / r.height * sc.h];
    };
    const setHover = (hit) => {
      if (hit === hover) return;
      hover = hit;
      host.toggleAttribute('data-pick', !!hit);
      h.hover && h.hover(hit);
    };
    host.style.touchAction = 'none';
    const ptrs = new Map();
    let two = null;
    const twoPoint = () => { const a = [...ptrs.values()]; return { d: Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]) || 1, mx: (a[0][0] + a[1][0]) / 2, my: (a[0][1] + a[1][1]) / 2 }; };
    // The wheel button's own scrolling is kept off the stage, so pressing it turns the view.
    bag.on(host, 'mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    bag.on(host, 'auxclick', (e) => { if (e.button === 1) e.preventDefault(); });
    bag.on(host, 'pointerdown', (e) => {
      if (e.button > 2) return;
      sc.hold();
      ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (ptrs.size === 2) {
        if (down && down.mode === 'drag') h.drag && h.drag.end(dragging, pt(e), true);
        down = null; dragging = null; host.removeAttribute('data-drag');
        two = { ...twoPoint(), z: sc.cam.zoom.t };
        return;
      }
      const p = pt(e), touch = e.pointerType !== 'mouse';
      const turn = touch ? e.button === 0 && !e.shiftKey : e.button !== 0 || e.shiftKey, left = e.button === 0 && !e.shiftKey;
      down = { x: e.clientX, y: e.clientY, p, turn, left, hit: left ? sc.pick(p[0], p[1], h.filter) : null, id: e.pointerId, mode: null, lx: e.clientX, ly: e.clientY, lt: performance.now(), v: [0, 0], touch };
      try { host.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
    });
    bag.on(host, 'pointermove', (e) => {
      if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (two && ptrs.size >= 2) {
        const q = twoPoint(), r = box(), kx = sc.w / r.width, ky = sc.h / r.height;
        sc.pan((q.mx - two.mx) * kx, (q.my - two.my) * ky);
        two.mx = q.mx; two.my = q.my;
        sc.zoomTo(two.z * q.d / two.d, (q.mx - r.left) * kx, (q.my - r.top) * ky);
        h.orbiting && h.orbiting();
        return;
      }
      if (!down) { if (e.pointerType === 'mouse') { const p = pt(e); setHover(sc.pick(p[0], p[1], h.filter)); } return; }
      const dx = e.clientX - down.x, dy = e.clientY - down.y;
      if (!down.mode && Math.hypot(dx, dy) > (down.touch ? 8 : 4)) {
        down.mode = down.hit && down.hit.drag ? 'drag' : down.turn ? 'orbit' : 'pan';
        host.toggleAttribute('data-drag', true);
        if (down.mode === 'drag') { dragging = down.hit; h.drag && h.drag.start(down.hit, down.p); } else setHover(null);
      }
      const ddx = e.clientX - down.lx, ddy = e.clientY - down.ly, t = performance.now(), dt = Math.max(1, t - down.lt) / 1000;
      if (down.mode === 'orbit') {
        const a = ddx * 0.4, b = ddy * 0.3;
        sc.orbit(a, b);
        down.v = [down.v[0] * 0.5 + (a / dt) * 0.5, down.v[1] * 0.5 + (b / dt) * 0.5];
        h.orbiting && h.orbiting();
      } else if (down.mode === 'pan') {
        const r = box();
        sc.pan(ddx * sc.w / r.width, ddy * sc.h / r.height);
        h.orbiting && h.orbiting();
      } else if (down.mode === 'drag') {
        h.drag && h.drag.move(dragging, pt(e));
      }
      down.lx = e.clientX; down.ly = e.clientY; down.lt = t;
    });
    const up = (e, cancel) => {
      ptrs.delete(e.pointerId);
      if (two) { if (ptrs.size < 2) { two = null; h.orbited && h.orbited(); } return; }
      if (!down) return;
      const d = down; down = null;
      host.removeAttribute('data-drag');
      try { host.releasePointerCapture(d.id); } catch (err) { /* none */ }
      if (d.mode === 'drag') { h.drag && h.drag.end(dragging, pt(e), cancel); dragging = null; }
      else if (d.mode === 'orbit') { if (performance.now() - d.lt < 90) sc.fling(d.v[0], d.v[1]); else sc.fling(0, 0); h.orbited && h.orbited(); }
      else if (d.mode === 'pan') h.orbited && h.orbited();
      else if (!cancel && d.left) {
        const p = pt(e), hit = sc.pick(p[0], p[1], h.filter);
        h.click && h.click(hit, p, e);
      }
    };
    bag.on(host, 'pointerup', (e) => up(e, false));
    bag.on(host, 'pointercancel', (e) => up(e, true));
    bag.on(host, 'pointerleave', () => { if (!down) setHover(null); });
    bag.on(host, 'contextmenu', (e) => e.preventDefault());
    bag.on(host, 'dblclick', (e) => {
      const p = pt(e), hit = sc.pick(p[0], p[1], h.filter);
      if (hit) { if (h.focus !== false) sc.focus(sc.hitPoint(hit), performance.now(), { dur: h.glide || 900 }); h.focused && h.focused(hit); } else if (h.home) h.home();
    });
    bag.on(host, 'keydown', (e) => {
      if (e.key === 'ArrowLeft') sc.fling(-48, 0);
      else if (e.key === 'ArrowRight') sc.fling(48, 0);
      else if (e.key === 'ArrowUp') sc.fling(0, 32);
      else if (e.key === 'ArrowDown') sc.fling(0, -32);
      else if (e.key === '+' || e.key === '=') sc.zoomAt(1.2, sc.w / 2, sc.h / 2);
      else if (e.key === '-' || e.key === '_') sc.zoomAt(1 / 1.2, sc.w / 2, sc.h / 2);
      else if (h.key) h.key(e);
      else return;
      e.preventDefault();
    });
    bag.on(host, 'wheel', (e) => {
      if (h.wheel === 'focus' && !e.ctrlKey && !e.metaKey && host.ownerDocument.activeElement !== host) return;
      e.preventDefault();
      sc.hold();
      const p = pt(e);
      sc.zoomAt(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.04 : 0.0016)), p[0], p[1]);
    }, { passive: false });
    return { setHover: (x) => setHover(x) };
  };

  return S;
}
