/*
 * solidline mesh kit: a triangle mesh (OBJ or STL, e.g. from CadSmith) drawn as Hairline line art.
 *
 *   const M = MeshKit(HL, S)           S is SolidKit(HL)
 *   const mesh = M.parse(textOrBytes, {up:'z', scale:1, center:true, crease:32})
 *   const part = M.add(scene, node, mesh, {id, pos, tone})      a scene part like any other: ordered, hidden-lined, picked by its box
 *
 * Per frame: the mesh is turned to the camera, its front faces are rasterised into a small depth buffer, and an edge is drawn
 * only where it is seen: silhouette edges (front meets back) in the edge stroke, creases (dihedral over `crease` degrees, and
 * open borders) in the dim stroke. The outline of what is seen is filled with the ground colour, so other parts hide behind it.
 * Use it for a handful of parts of a few thousand triangles; an assembly of simple solids belongs in S.box / S.cyl / S.lathe.
 */
function MeshKit(HL, S) {
  "use strict";
  const { mk } = HL;
  const M = {};
  const rd = (n) => Math.round(n * 10) / 10;

  M.parse = (src, o = {}) => {
    const raw = [];
    let tris = [];
    const bytes = src instanceof ArrayBuffer ? new Uint8Array(src) : ArrayBuffer.isView(src) ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength) : null;
    const text = bytes ? null : String(src);
    const binary = bytes && bytes.length > 84 && (() => { const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); return 84 + dv.getUint32(80, true) * 50 === bytes.length; })();
    if (binary) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n = dv.getUint32(80, true);
      for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { const b = 84 + i * 50 + 12 + k * 12; raw.push([dv.getFloat32(b, true), dv.getFloat32(b + 4, true), dv.getFloat32(b + 8, true)]); }
      for (let i = 0; i < raw.length; i += 3) tris.push([i, i + 1, i + 2]);
    } else {
      const t = text ?? new TextDecoder().decode(bytes);
      if (/^\s*v\s/m.test(t)) {
        for (const line of t.split(/\r?\n/)) {
          const p = line.trim().split(/\s+/);
          if (p[0] === 'v') raw.push([+p[1], +p[2], +p[3]]);
          else if (p[0] === 'f') {
            const ix = p.slice(1).map((s) => { const v = parseInt(s, 10); return v < 0 ? raw.length + v : v - 1; });
            for (let i = 1; i + 1 < ix.length; i++) tris.push([ix[0], ix[i], ix[i + 1]]);
          }
        }
      } else {
        for (const m of t.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) raw.push([+m[1], +m[2], +m[3]]);
        for (let i = 0; i + 2 < raw.length; i += 3) tris.push([i, i + 1, i + 2]);
      }
    }
    // up axis and scale
    const sc = o.scale ?? 1, up = o.up || 'z';
    let pts = raw.map((p) => (up === 'y' ? [p[0] * sc, -p[2] * sc, p[1] * sc] : [p[0] * sc, p[1] * sc, p[2] * sc]));
    let min = [1e18, 1e18, 1e18], max = [-1e18, -1e18, -1e18];
    for (const p of pts) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
    const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
    if (o.center !== false) {
      const c = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, min[2]];
      pts = pts.map((p) => [p[0] - c[0], p[1] - c[1], p[2] - c[2]]);
      min = [min[0] - c[0], min[1] - c[1], 0]; max = [max[0] - c[0], max[1] - c[1], max[2] - c[2]];
    }
    // weld
    const q = diag * 1e-6, key = new Map(), remap = new Array(pts.length), P = [];
    pts.forEach((p, i) => {
      const k = Math.round(p[0] / q) + ',' + Math.round(p[1] / q) + ',' + Math.round(p[2] / q);
      let j = key.get(k);
      if (j === undefined) { j = P.length; P.push(p); key.set(k, j); }
      remap[i] = j;
    });
    tris = tris.map((t) => t.map((i) => remap[i])).filter((t) => t[0] !== t[1] && t[1] !== t[2] && t[0] !== t[2]);
    const nv = P.length, nt = tris.length, pos = new Float64Array(nv * 3), tri = new Int32Array(nt * 3), tn = new Float64Array(nt * 3);
    P.forEach((p, i) => pos.set(p, i * 3));
    tris.forEach((t, i) => {
      tri.set(t, i * 3);
      const a = P[t[0]], b = P[t[1]], c = P[t[2]];
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      let n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      const l = Math.hypot(n[0], n[1], n[2]) || 1;
      tn.set([n[0] / l, n[1] / l, n[2] / l], i * 3);
    });
    // orient: the signed volume says whether triangle winding points outward
    let vol = 0;
    for (let i = 0; i < nt; i++) {
      const a = tri[i * 3] * 3, b = tri[i * 3 + 1] * 3, c = tri[i * 3 + 2] * 3;
      vol += pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1]) - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c]) + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c]);
    }
    if (vol < 0) { for (let i = 0; i < tn.length; i++) tn[i] = -tn[i]; for (let i = 0; i < nt; i++) { const t = tri[i * 3 + 1]; tri[i * 3 + 1] = tri[i * 3 + 2]; tri[i * 3 + 2] = t; } }
    // edges
    const cosT = Math.cos((o.crease ?? 32) * Math.PI / 180), em = new Map();
    for (let i = 0; i < nt; i++) for (let k = 0; k < 3; k++) {
      const a = tri[i * 3 + k], b = tri[i * 3 + (k + 1) % 3], kk = a < b ? a * nv + b : b * nv + a, e = em.get(kk);
      if (e) e.t1 = i; else em.set(kk, { a: Math.min(a, b), b: Math.max(a, b), t0: i, t1: -1 });
    }
    const E = [];
    for (const e of em.values()) {
      const crease = e.t1 < 0 || (tn[e.t0 * 3] * tn[e.t1 * 3] + tn[e.t0 * 3 + 1] * tn[e.t1 * 3 + 1] + tn[e.t0 * 3 + 2] * tn[e.t1 * 3 + 2] < cosT);
      E.push(e.a, e.b, e.t0, e.t1, crease ? 1 : 0);
    }
    return { pos, tri, tn, nv, nt, edges: Int32Array.from(E), ne: E.length / 5, min, max, diag: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) };
  };

  M.add = (sc, node, mesh, o = {}) => {
    const sil = null;
    const part = {
      id: o.id || 'mesh', pos: o.pos, R: o.R, mesh, free: o.free, bg: o.bg,
      kind: 'custom', geom: { min: mesh.min, max: mesh.max },
      draw(W, c) {
        const g = part.g;
        if (!part.sil) { part.sil = mk('path', { class: 'fo', 'fill-rule': 'evenodd' }, g); part.inner = mk('path', { class: 'nf sil' }, g); part.cr = mk('path', { class: 'nf lo' }, g); part.d = ['', '', '']; }
        const R = W.R, nv = mesh.nv, nt = mesh.nt, pos = mesh.pos, tri = mesh.tri;
        const A = new Array(9);
        for (let j = 0; j < 3; j++) {
          A[j] = c.r0[0] * R[j] + c.r0[1] * R[3 + j] + c.r0[2] * R[6 + j];
          A[3 + j] = c.r1[0] * R[j] + c.r1[1] * R[3 + j] + c.r1[2] * R[6 + j];
          A[6 + j] = c.r2[0] * R[j] + c.r2[1] * R[3 + j] + c.r2[2] * R[6 + j];
        }
        const bx = c.ox + c.r0[0] * W.t[0] + c.r0[1] * W.t[1] + c.r0[2] * W.t[2], by = c.oy + c.r1[0] * W.t[0] + c.r1[1] * W.t[1] + c.r1[2] * W.t[2], bz = c.r2[0] * W.t[0] + c.r2[1] * W.t[1] + c.r2[2] * W.t[2];
        const sx = new Float64Array(nv), sy = new Float64Array(nv), sd = new Float64Array(nv);
        let mnx = 1e9, mny = 1e9, mxx = -1e9, mxy = -1e9;
        for (let i = 0; i < nv; i++) {
          const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
          const X = A[0] * x + A[1] * y + A[2] * z + bx, Y = A[3] * x + A[4] * y + A[5] * z + by;
          sx[i] = X; sy[i] = Y; sd[i] = A[6] * x + A[7] * y + A[8] * z + bz;
          if (X < mnx) mnx = X; if (X > mxx) mxx = X; if (Y < mny) mny = Y; if (Y > mxy) mxy = Y;
        }
        part.box = [mnx, mny, mxx, mxy];
        const hl = [(mesh.max[0] - mesh.min[0]) / 2, (mesh.max[1] - mesh.min[1]) / 2, (mesh.max[2] - mesh.min[2]) / 2];
        const cl = [(mesh.max[0] + mesh.min[0]) / 2, (mesh.max[1] + mesh.min[1]) / 2, (mesh.max[2] + mesh.min[2]) / 2];
        const cw = [R[0] * cl[0] + R[1] * cl[1] + R[2] * cl[2] + W.t[0], R[3] * cl[0] + R[4] * cl[1] + R[5] * cl[2] + W.t[1], R[6] * cl[0] + R[7] * cl[1] + R[8] * cl[2] + W.t[2]];
        part.obb = { c: cw, ax: [[R[0], R[3], R[6]], [R[1], R[4], R[7]], [R[2], R[5], R[8]]], h: hl };
        // front faces
        const front = new Uint8Array(nt), tn = mesh.tn, v = c.v;
        for (let t = 0; t < nt; t++) {
          const x = tn[t * 3], y = tn[t * 3 + 1], z = tn[t * 3 + 2];
          front[t] = (R[0] * x + R[1] * y + R[2] * z) * v[0] + (R[3] * x + R[4] * y + R[5] * z) * v[1] + (R[6] * x + R[7] * y + R[8] * z) * v[2] > 1e-4 ? 1 : 0;
        }
        // depth buffer over the part's box
        const q = o.q ?? 1.6, pad = 2, x0 = Math.floor(mnx - pad), y0 = Math.floor(mny - pad), bw = Math.ceil((mxx - x0 + pad) * q) + 1, bh = Math.ceil((mxy - y0 + pad) * q) + 1;
        const zb = new Float32Array(bw * bh).fill(-1e9);
        for (let t = 0; t < nt; t++) {
          if (!front[t]) continue;
          const a = tri[t * 3], b = tri[t * 3 + 1], cc = tri[t * 3 + 2];
          const ax = (sx[a] - x0) * q, ay = (sy[a] - y0) * q, bxx = (sx[b] - x0) * q, byy = (sy[b] - y0) * q, cx = (sx[cc] - x0) * q, cy = (sy[cc] - y0) * q;
          const den = (byy - cy) * (ax - cx) + (cx - bxx) * (ay - cy);
          if (Math.abs(den) < 1e-9) continue;
          const minx = Math.max(0, Math.floor(Math.min(ax, bxx, cx))), maxx = Math.min(bw - 1, Math.ceil(Math.max(ax, bxx, cx)));
          const miny = Math.max(0, Math.floor(Math.min(ay, byy, cy))), maxy = Math.min(bh - 1, Math.ceil(Math.max(ay, byy, cy)));
          for (let py = miny; py <= maxy; py++) for (let px = minx; px <= maxx; px++) {
            const w0 = ((byy - cy) * (px - cx) + (cx - bxx) * (py - cy)) / den, w1 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den, w2 = 1 - w0 - w1;
            if (w0 < -0.02 || w1 < -0.02 || w2 < -0.02) continue;
            const d = w0 * sd[a] + w1 * sd[b] + w2 * sd[cc];
            if (d > zb[py * bw + px]) zb[py * bw + px] = d;
          }
        }
        const tol = 1.8 / (q * c.S) * 2.2 + mesh.diag * 0.003;
        const at = (X, Y) => { const px = Math.round((X - x0) * q), py = Math.round((Y - y0) * q); return px < 0 || py < 0 || px >= bw || py >= bh ? -1e9 : zb[py * bw + px]; };
        const edges = mesh.edges;
        let dIn = '', dCr = '';
        const outer = [], adj = new Map();
        for (let e = 0; e < mesh.ne; e++) {
          const a = edges[e * 5], b = edges[e * 5 + 1], t0 = edges[e * 5 + 2], t1 = edges[e * 5 + 3], crease = edges[e * 5 + 4];
          const f0 = front[t0], f1 = t1 < 0 ? 0 : front[t1];
          const isSil = f0 !== f1 || (t1 < 0 && f0), isCrease = crease && (f0 || f1);
          if (!isSil && !isCrease) continue;
          const ex = sx[b] - sx[a], ey = sy[b] - sy[a], len = Math.hypot(ex, ey);
          const steps = Math.max(1, Math.ceil(len * q));
          let run = null, anyOuter = false, hits = 0;
          const segs = [];
          for (let s = 0; s <= steps; s++) {
            const u = s / steps, X = sx[a] + ex * u, Y = sy[a] + ey * u, D = sd[a] + (sd[b] - sd[a]) * u;
            const vis = D + tol >= at(X, Y);
            if (vis) { hits++; if (!run) run = [X, Y, X, Y]; else { run[2] = X; run[3] = Y; } } else if (run) { segs.push(run); run = null; }
          }
          if (run) segs.push(run);
          if (isSil && len > 0) {
            // an edge on the outer outline has nothing drawn just outside it, on the side of the back face
            const nx = -ey / len, ny = ex / len, mx = (sx[a] + sx[b]) / 2, my = (sy[a] + sy[b]) / 2, o1 = at(mx + nx * 1.6, my + ny * 1.6), o2 = at(mx - nx * 1.6, my - ny * 1.6);
            anyOuter = (o1 < -1e8 || o2 < -1e8) && hits > steps / 2;
          }
          let d = '';
          for (const s of segs) if (Math.hypot(s[2] - s[0], s[3] - s[1]) > 0.25) d += 'M' + rd(s[0]) + ' ' + rd(s[1]) + 'L' + rd(s[2]) + ' ' + rd(s[3]);
          if (isSil) { dIn += d; if (anyOuter) { outer.push([a, b]); (adj.get(a) || adj.set(a, []).get(a)).push(b); (adj.get(b) || adj.set(b, []).get(b)).push(a); } } else dCr += d;
        }
        // chain the outer edges into loops for the fill
        let dl = '';
        const used = new Set();
        for (const [a0, b0] of outer) {
          const k0 = a0 < b0 ? a0 + ',' + b0 : b0 + ',' + a0;
          if (used.has(k0)) continue;
          used.add(k0);
          const loop = [a0, b0];
          let cur = b0;
          for (let guard = 0; guard < 100000; guard++) {
            const nxt = (adj.get(cur) || []).find((n) => { const k = cur < n ? cur + ',' + n : n + ',' + cur; return !used.has(k); });
            if (nxt === undefined) break;
            used.add(cur < nxt ? cur + ',' + nxt : nxt + ',' + cur);
            loop.push(nxt); cur = nxt;
            if (cur === a0) break;
          }
          if (loop.length > 2) dl += 'M' + loop.map((i) => rd(sx[i]) + ' ' + rd(sy[i])).join('L') + 'Z';
        }
        if (part.d[0] !== dl) { part.d[0] = dl; part.sil.setAttribute('d', dl); }
        if (part.d[1] !== dIn) { part.d[1] = dIn; part.inner.setAttribute('d', dIn); }
        if (part.d[2] !== dCr) { part.d[2] = dCr; part.cr.setAttribute('d', dCr); }
      },
    };
    sc.addCustom(node, part);
    if (o.tone) part.tone(o.tone);
    return part;
  };

  return M;
}
