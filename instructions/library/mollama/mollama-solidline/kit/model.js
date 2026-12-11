/*
 * solidline model kit: real solids (manifold-3d) for parts that must also be files.
 *
 *   const K = await ModelKit(wasm)      wasm = await Module(); wasm.setup()   (npm manifold-3d 4.x, Apache-2.0)
 *   K.measure(solid)                    { ok, watertight, genus, volume, area, size:[x,y,z], pieces, tris }   mm, mm3, mm2
 *   K.mesh(solid)                       { pos: Float32Array, tri: Uint32Array }   for MeshKit.fromMesh and the writers
 *   K.stl(parts) K.obj(parts) K.glb(parts) K.threeMF(parts)    parts = [{ name, solid, colour? }] -> Uint8Array | string
 *
 * Units are millimetres, Z up. Every writer takes the same parts list, so one assembly gives every format.
 */
function ModelKit(wasm) {
  "use strict";
  const { Manifold } = wasm;
  const K = { Manifold, CrossSection: wasm.CrossSection };

  K.mesh = (solid) => {
    const m = solid.getMesh(), np = m.numProp, nv = m.vertProperties.length / np;
    const pos = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) { pos[i * 3] = m.vertProperties[i * np]; pos[i * 3 + 1] = m.vertProperties[i * np + 1]; pos[i * 3 + 2] = m.vertProperties[i * np + 2]; }
    return { pos, tri: Uint32Array.from(m.triVerts) };
  };

  K.measure = (solid) => {
    const b = solid.boundingBox(), status = solid.status();
    const empty = solid.isEmpty();
    return {
      ok: status === 'NoError' && !empty, watertight: status === 'NoError' && !empty, status,
      genus: empty ? 0 : solid.genus(), volume: +solid.volume().toFixed(1), area: +solid.surfaceArea().toFixed(1),
      size: empty ? [0, 0, 0] : b.max.map((v, i) => +(v - b.min[i]).toFixed(2)), min: b.min.map((v) => +v.toFixed(2)),
      pieces: empty ? 0 : solid.decompose().length, tris: solid.numTri(),
    };
  };

  const meshes = (parts) => parts.map((p) => ({ name: String(p.name || 'part'), colour: p.colour, ...K.mesh(p.solid) }));

  K.stl = (parts) => {
    const ms = meshes(parts), n = ms.reduce((s, m) => s + m.tri.length / 3, 0);
    const out = new Uint8Array(84 + n * 50), dv = new DataView(out.buffer);
    new TextEncoder().encodeInto('solidline', out);
    dv.setUint32(80, n, true);
    let o = 84;
    for (const { pos, tri } of ms) for (let t = 0; t < tri.length; t += 3) {
      const a = tri[t] * 3, b = tri[t + 1] * 3, c = tri[t + 2] * 3;
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
      const wx = pos[c] - pos[a], wy = pos[c + 1] - pos[a + 1], wz = pos[c + 2] - pos[a + 2];
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx; const l = Math.hypot(nx, ny, nz) || 1;
      for (const v of [nx / l, ny / l, nz / l]) { dv.setFloat32(o, v, true); o += 4; }
      for (const i of [a, b, c]) for (let k = 0; k < 3; k++) { dv.setFloat32(o, pos[i + k], true); o += 4; }
      o += 2;
    }
    return out;
  };

  K.obj = (parts) => {
    const lines = ['# solidline, millimetres, Z up'];
    let base = 1;
    for (const { name, pos, tri } of meshes(parts)) {
      lines.push(`o ${name.replace(/\s+/g, '_')}`);
      for (let i = 0; i < pos.length; i += 3) lines.push(`v ${+pos[i].toFixed(4)} ${+pos[i + 1].toFixed(4)} ${+pos[i + 2].toFixed(4)}`);
      for (let t = 0; t < tri.length; t += 3) lines.push(`f ${tri[t] + base} ${tri[t + 1] + base} ${tri[t + 2] + base}`);
      base += pos.length / 3;
    }
    return lines.join('\n') + '\n';
  };

  const rgb = (c) => { const h = /^#?([0-9a-f]{6})$/i.exec(c || ''); if (!h) return [0.8, 0.8, 0.8]; const n = parseInt(h[1], 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };

  // glTF binary: one mesh and node per part, metres and Y up as glTF asks.
  K.glb = (parts) => {
    const ms = meshes(parts), chunks = [], views = [], accessors = [], meshesJ = [], nodes = [], materials = [];
    let len = 0;
    const push = (arr, target) => { const pad = (4 - (len % 4)) % 4; if (pad) { chunks.push(new Uint8Array(pad)); len += pad; } views.push({ buffer: 0, byteOffset: len, byteLength: arr.byteLength, target }); chunks.push(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)); len += arr.byteLength; return views.length - 1; };
    ms.forEach(({ name, colour, pos, tri }, i) => {
      const p = new Float32Array(pos.length), min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
      for (let k = 0; k < pos.length; k += 3) { const v = [pos[k] / 1000, pos[k + 2] / 1000, -pos[k + 1] / 1000]; p.set(v, k); for (let j = 0; j < 3; j++) { min[j] = Math.min(min[j], v[j]); max[j] = Math.max(max[j], v[j]); } }
      const pv = push(p, 34962), iv = push(new Uint32Array(tri), 34963);
      accessors.push({ bufferView: pv, componentType: 5126, count: p.length / 3, type: 'VEC3', min, max }, { bufferView: iv, componentType: 5125, count: tri.length, type: 'SCALAR' });
      materials.push({ name, pbrMetallicRoughness: { baseColorFactor: [...rgb(colour), 1], metallicFactor: 0, roughnessFactor: 0.7 } });
      meshesJ.push({ name, primitives: [{ attributes: { POSITION: i * 2 }, indices: i * 2 + 1, material: i }] });
      nodes.push({ name, mesh: i });
    });
    const json = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0', generator: 'solidline' }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes: meshesJ, materials, accessors, bufferViews: views, buffers: [{ byteLength: len + ((4 - len % 4) % 4) }] }));
    const jl = json.length + ((4 - json.length % 4) % 4), bl = len + ((4 - len % 4) % 4);
    const out = new Uint8Array(12 + 8 + jl + 8 + bl), dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
    dv.setUint32(12, jl, true); dv.setUint32(16, 0x4e4f534a, true); out.fill(0x20, 20, 20 + jl); out.set(json, 20);
    dv.setUint32(20 + jl, bl, true); dv.setUint32(24 + jl, 0x004e4942, true);
    let o = 28 + jl; for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  };

  // 3MF: a zip (stored, no compression) of three XML files; one object per part, millimetres.
  const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const zip = (files) => {
    const enc = new TextEncoder(), local = [], central = [];
    let off = 0;
    for (const [name, text] of files) {
      const n = enc.encode(name), d = typeof text === 'string' ? enc.encode(text) : text, crc = crc32(d);
      const h = new Uint8Array(30 + n.length), hv = new DataView(h.buffer);
      hv.setUint32(0, 0x04034b50, true); hv.setUint16(4, 20, true); hv.setUint32(14, crc, true); hv.setUint32(18, d.length, true); hv.setUint32(22, d.length, true); hv.setUint16(26, n.length, true); h.set(n, 30);
      const c = new Uint8Array(46 + n.length), cv = new DataView(c.buffer);
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint32(16, crc, true); cv.setUint32(20, d.length, true); cv.setUint32(24, d.length, true); cv.setUint16(28, n.length, true); cv.setUint32(42, off, true); c.set(n, 46);
      local.push(h, d); central.push(c); off += h.length + d.length;
    }
    const cl = central.reduce((s, c) => s + c.length, 0), end = new Uint8Array(22), ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true); ev.setUint32(12, cl, true); ev.setUint32(16, off, true);
    const out = new Uint8Array(off + cl + 22); let o = 0; for (const p of [...local, ...central, end]) { out.set(p, o); o += p.length; }
    return out;
  };
  K.threeMF = (parts) => {
    const esc = (s) => s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    const objs = meshes(parts).map(({ name, pos, tri }, i) => {
      const v = []; for (let k = 0; k < pos.length; k += 3) v.push(`<vertex x="${+pos[k].toFixed(4)}" y="${+pos[k + 1].toFixed(4)}" z="${+pos[k + 2].toFixed(4)}"/>`);
      const t = []; for (let k = 0; k < tri.length; k += 3) t.push(`<triangle v1="${tri[k]}" v2="${tri[k + 1]}" v3="${tri[k + 2]}"/>`);
      return `<object id="${i + 1}" name="${esc(name)}" type="model"><mesh><vertices>${v.join('')}</vertices><triangles>${t.join('')}</triangles></mesh></object>`;
    });
    const model = `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${objs.join('')}</resources><build>${objs.map((_, i) => `<item objectid="${i + 1}"/>`).join('')}</build></model>`;
    return zip([
      ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'],
      ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'],
      ['3D/3dmodel.model', model],
    ]);
  };

  return K;
}

/*
 * PartKit: the short way to build an object from parts. One call makes a shape that both draws as Solidline lines and,
 * when ModelKit is given, is a real solid that measures and exports.
 *
 *   const P = PartKit(S, { mesh: MeshKit(HL, S), model: K })      both optional: without model, no cut/measure/export
 *
 * Millimetres. Z up, +X right, -Y front, +Y back. Every shape stands on z = 0 and is centred on x and y.
 *   Shapes   P.box(w,d,h,{r,b})  P.cyl(r,h)  P.cone(r1,r2,h)  P.tube(ro,ri,h)  P.ball(r)
 *   Profiles P.rect(w,h,r?)  P.circle(r)  P.poly([[x,y],...])   then  P.extrude(profile,h)  P.spin([[r,z],...],deg?)
 *   Combine  P.join(a,b,...)  P.cut(a,b,...)  P.hull(a,b,...)
 *   Move     s.move(x,y,z)  s.turn(rx,ry,rz)  (degrees, about the shape's own origin)  s.at('top') -> [x,y,z]
 *   Place    P.place(s,'bottom', on,'top', {gap, shift:[x,y,z]})   moves s so its anchor meets on's anchor
 *            anchors: center top bottom left right front back, and joined ones like 'top-front' or 'bottom-left-back'
 *   Repeat   P.row(s,n,[dx,dy,dz])  P.ring(s,n,radius)  P.grid(s,nx,ny,dx,dy)
 *   Parts    P.part(name, shape, {tone, colour})   an assembly is a plain list of parts
 *   Draw     P.draw(sc, node, parts)              adds them to a Solidline scene; convex pieces are exact, cut ones meshed
 *   Check    P.measure(part)  P.check(parts)       sizes, watertight, and which parts touch, cross or float
 *   Joints   P.thread(d,len,{pitch,inside}) P.bolt(d,len) P.nut(d) P.pin(r,len) P.pinHole(r,len) P.bayonet(r,h,{turn}) -> {plug,socket}
 *            P.snapHook(w,h) P.dovetail(w,h,len) -> {tail,slot}    P.CLEAR (0.25 mm) is the gap between parts that move
 *   Moving   P.gear(teeth,module,thick,{bore,meshes})  P.gearGap(teeth1,teeth2,module) -> centre distance  P.rack(teeth,module,thick,h)
 *            P.fork(gap,arm,h,{depth,hole})  P.bearing(outer,inner,w) -> {outer,inner}
 *   Files    P.files(parts, 'stl'|'obj'|'glb'|'3mf')   P.sheet(parts, {title}) -> SVG of the front, top and side views
 */
function PartKit(S, opt) {
  "use strict";
  opt = opt || {};
  const K = opt.model || null, M = opt.mesh || null;
  const P = {};
  const D2R = Math.PI / 180;
  const I = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const mul = (a, b) => { const o = []; for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o.push(a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]); return o; };
  const app = (R, p) => [R[0] * p[0] + R[1] * p[1] + R[2] * p[2], R[3] * p[0] + R[4] * p[1] + R[5] * p[2], R[6] * p[0] + R[7] * p[1] + R[8] * p[2]];
  const rot = (rx, ry, rz) => {
    const [a, b, c] = [rx * D2R, ry * D2R, rz * D2R];
    const X = [1, 0, 0, 0, Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a)];
    const Y = [Math.cos(b), 0, Math.sin(b), 0, 1, 0, -Math.sin(b), 0, Math.cos(b)];
    const Z = [Math.cos(c), -Math.sin(c), 0, Math.sin(c), Math.cos(c), 0, 0, 0, 1];
    return mul(Z, mul(Y, X));
  };
  const fail = (msg) => { throw new Error(msg); };
  const num = (v, name, fn) => (typeof v === 'number' && isFinite(v) ? v : fail(`${fn}: ${name} must be a number of millimetres, got ${JSON.stringify(v)}`));
  const pos = (v, name, fn) => (num(v, name, fn) > 0 ? v : fail(`${fn}: ${name} must be above 0, got ${v}`));

  // A shape: kind, its own numbers, its children, and where it sits (R then t).
  const shape = (kind, a, kids = []) => {
    const s = { kind, a, kids, R: I, t: [0, 0, 0] };
    s.move = (x = 0, y = 0, z = 0) => moved(s, I, [num(x, 'x', 'move'), num(y, 'y', 'move'), num(z, 'z', 'move')]);
    s.turn = (rx = 0, ry = 0, rz = 0) => moved(s, rot(num(rx, 'rx', 'turn'), num(ry, 'ry', 'turn'), num(rz, 'rz', 'turn')), [0, 0, 0]);
    s.at = (name) => anchor(s, name);
    return s;
  };
  // move shifts the shape; turn spins it in place, about the point it was moved to.
  const moved = (s, R, t) => {
    const n = shape(s.kind, s.a, s.kids);
    n.R = mul(R, s.R);
    n.t = [s.t[0] + t[0], s.t[1] + t[1], s.t[2] + t[2]];
    return n;
  };

  // Local corner points of a shape, for its bounds and anchors.
  const ringPts = (r, z, n = 16) => Array.from({ length: n }, (_, i) => [r * Math.cos(i / n * 2 * Math.PI), r * Math.sin(i / n * 2 * Math.PI), z]);
  const localPts = (s) => {
    const a = s.a;
    switch (s.kind) {
      case 'box': return [-1, 1].flatMap((x) => [-1, 1].flatMap((y) => [0, 1].map((z) => [x * a.w / 2, y * a.d / 2, z * a.h])));
      case 'cyl': case 'tube': return [...ringPts(a.r, 0), ...ringPts(a.r, a.h)];
      case 'cone': return [...ringPts(Math.max(a.r1, 1e-6), 0), ...ringPts(Math.max(a.r2, 1e-6), a.h)];
      case 'ball': return [...ringPts(a.r, a.r), [0, 0, 0], [0, 0, 2 * a.r]];
      case 'extrude': return a.pts.flatMap(([x, y]) => [[x, y, 0], [x, y, a.h]]);
      case 'spin': { const R = Math.max(...a.pts.map((p) => p[0])); return a.pts.flatMap(([, z]) => ringPts(R, z, 8)); }
      default: return s.kids.flatMap(worldPts);
    }
  };
  const worldPts = (s) => localPts(s).map((p) => { const q = app(s.R, p); return [q[0] + s.t[0], q[1] + s.t[1], q[2] + s.t[2]]; });
  const boundsOf = (s) => {
    const pts = s.kind === 'cut' ? worldPts(s.kids[0]) : worldPts(s), min = [1e18, 1e18, 1e18], max = [-1e18, -1e18, -1e18];
    for (const p of pts) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
    return { min, max };
  };
  const WORDS = { left: [0, -1], right: [0, 1], front: [1, -1], back: [1, 1], bottom: [2, -1], top: [2, 1], center: null };
  function anchor(s, name) {
    const b = boundsOf(s), p = b.min.map((v, k) => (v + b.max[k]) / 2);
    for (const w of String(name || 'center').toLowerCase().split(/[-+\s]+/).filter(Boolean)) {
      if (!(w in WORDS)) fail(`anchor "${name}": use center, top, bottom, left, right, front, back, or joined like top-front`);
      const k = WORDS[w]; if (k) p[k[0]] = k[1] < 0 ? b.min[k[0]] : b.max[k[0]];
    }
    return p;
  }
  P.bounds = boundsOf;

  P.box = (w, d, h, o = {}) => shape('box', { w: pos(w, 'width', 'box'), d: pos(d, 'depth', 'box'), h: pos(h, 'height', 'box'), r: o.r || 0, b: o.b ?? 0.5 });
  P.cyl = (r, h, o = {}) => shape('cyl', { r: pos(r, 'radius', 'cyl'), h: pos(h, 'height', 'cyl'), n: o.n });
  P.cone = (r1, r2, h, o = {}) => shape('cone', { r1: num(r1, 'bottom radius', 'cone'), r2: num(r2, 'top radius', 'cone'), h: pos(h, 'height', 'cone'), n: o.n });
  P.tube = (ro, ri, h, o = {}) => (ri >= ro ? fail(`tube: the inner radius ${ri} must be smaller than the outer ${ro}`) : shape('tube', { r: pos(ro, 'outer radius', 'tube'), ri: pos(ri, 'inner radius', 'tube'), h: pos(h, 'height', 'tube'), n: o.n }));
  P.ball = (r, o = {}) => shape('ball', { r: pos(r, 'radius', 'ball'), n: o.n });
  P.rect = (w, h, r = 0) => ({ profile: S.rr(-pos(w, 'width', 'rect') / 2, -pos(h, 'height', 'rect') / 2, w / 2, h / 2, r, 4) });
  P.circle = (r, n = 32) => ({ profile: S.circle(0, 0, pos(r, 'radius', 'circle'), n) });
  P.poly = (pts) => (Array.isArray(pts) && pts.length >= 3 ? { profile: pts.map(([x, y]) => [num(x, 'x', 'poly'), num(y, 'y', 'poly')]) } : fail('poly: give at least three [x, y] points'));
  P.extrude = (pr, h) => shape('extrude', { pts: (pr && pr.profile) || fail('extrude: give a profile from rect, circle or poly'), h: pos(h, 'height', 'extrude') });
  // Joints: the pieces that hold parts together, sized for 3D printing. CLEAR is the gap left between parts that slide
  // or turn in each other (0.25 mm); a hole cutter is made that much larger than what goes through it.
  P.CLEAR = 0.25;
  // A screw thread: d is the outside diameter, pitch the rise of one turn (ISO coarse when not given). Made by twisting a
  // profile whose radius rises and falls once around, so it is a true helix. inside: the cutter for a threaded hole.
  const COARSE = { 2: 0.4, 3: 0.5, 4: 0.7, 5: 0.8, 6: 1, 8: 1.25, 10: 1.5, 12: 1.75, 16: 2, 20: 2.5, 24: 3 };
  P.thread = (d, length, o = {}) => {
    pos(d, 'diameter', 'thread'); pos(length, 'length', 'thread');
    const pitch = o.pitch || COARSE[Math.round(d)] || Math.max(0.4, d * 0.15), extra = o.inside ? P.CLEAR * 2 : 0;
    const rMaj = d / 2 + extra / 2, depth = pitch * 0.54, n = 24, pts = [];
    for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2, f = i / n; pts.push([(rMaj - depth * (1 - 2 * Math.abs(f - 0.5))) * Math.cos(a), (rMaj - depth * (1 - 2 * Math.abs(f - 0.5))) * Math.sin(a)]); }
    return shape('twist', { pts, h: length, n: Math.max(6, Math.ceil(length / pitch) * 6), deg: -(length / pitch) * 360 });
  };
  const hexagon = (across) => { const r = across / Math.sqrt(3); return Array.from({ length: 6 }, (_, i) => [r * Math.cos((i * Math.PI) / 3), r * Math.sin((i * Math.PI) / 3)]); };
  // A hex-head bolt standing on its head: the head at z = 0, the threaded shank above it.
  P.bolt = (d, length, o = {}) => { const head = o.head || d * 0.7, across = o.across || d * 1.6; return P.join(shape('extrude', { pts: hexagon(across), h: head }), P.thread(d, length, o).move(0, 0, head)); };
  // A hex nut with its threaded hole, for the bolt of the same diameter.
  P.nut = (d, o = {}) => { const h = o.height || d * 0.8, across = o.across || d * 1.6; return P.cut(shape('extrude', { pts: hexagon(across), h }), P.thread(d, h + 2, { ...o, inside: true }).move(0, 0, -1)); };
  // A plain pin along z, and the cutter for the hole it turns or slides in (CLEAR larger, a little longer each end).
  P.pin = (r, length) => P.cyl(r, length);
  P.pinHole = (r, length, o = {}) => P.cyl(r + (o.clear ?? P.CLEAR), length + 2).move(0, 0, -1);
  // A bayonet: a plug of radius r and height h with two pins at its foot, and the cutter for its socket, a bore with two
  // L-shaped slots: push the plug in, turn it by turn degrees, and the pins hold it. Cut the socket into the receiving part.
  P.bayonet = (r, h, o = {}) => {
    const pr = o.pin || Math.max(1, r * 0.12), turn = o.turn || 30, c = P.CLEAR, at = pr * 2;
    const pinAt = (deg, rr, len) => P.cyl(rr, len).turn(0, 90, 0).turn(0, 0, deg).move(Math.cos(deg * Math.PI / 180) * (r - 0.5), Math.sin(deg * Math.PI / 180) * (r - 0.5), at);
    const plug = P.join(P.cyl(r, h), pinAt(0, pr, pr * 2.5), pinAt(180, pr, pr * 2.5));
    const slots = [0, 180].flatMap((start) => {
      const down = P.box(pr * 2 + c * 2, pr * 2.5 + c * 2, h - at + pr + c + 1).move(r + pr * 1.25 - 0.5, 0, at - pr - c).turn(0, 0, start);
      const steps = Array.from({ length: Math.max(2, Math.ceil(turn / 6) + 1) }, (_, i) => pinAt(start + (turn * i) / Math.max(1, Math.ceil(turn / 6)), pr + c, pr * 2.5 + c * 2));
      return [down, ...steps.slice(1).map((step, i) => P.hull(steps[i], step))];
    });
    return { plug, socket: P.join(P.cyl(r + c, h + 1).move(0, 0, 0), ...slots) };
  };
  // A snap-fit hook standing up from z = 0: a thin arm of width w and height h that bends, with a lip at its top that
  // catches behind an edge. Lip sticks out toward +x.
  P.snapHook = (w, h, o = {}) => { const t = o.thick || Math.max(1.2, h * 0.08), lip = o.lip || t * 0.9; return P.join(P.box(t, w, h).move(t / 2, 0, 0), P.extrude(P.poly([[0, 0], [lip + t, 0], [t, lip * 1.6]]), w).turn(90, 0, 0).move(0, w / 2, h - lip * 1.6)); };
  // A dovetail: the tail (a wedge along y, length len) and the cutter for the slot it slides into, CLEAR larger.
  P.dovetail = (w, h, len, o = {}) => {
    const flare = o.flare || w * 0.25, c = o.clear ?? P.CLEAR;
    const wedge = (g) => P.extrude(P.poly([[-w / 2 - g, -g], [w / 2 + g, -g], [w / 2 + flare + g, h + g], [-w / 2 - flare - g, h + g]]), len + (g ? 2 : 0)).turn(90, 0, 0).move(0, (len + (g ? 2 : 0)) / 2, 0);
    return { tail: wedge(0), slot: wedge(c) };
  };
  // A spur gear with involute teeth, centred, standing on z = 0, its axle along z. Two gears mesh when they share the
  // module and their centres are P.gearGap apart (a CLEAR of backlash, so the teeth touch and never pass into each other).
  P.gear = (teeth, module, thick, o = {}) => {
    const z = Math.round(num(teeth, 'teeth', 'gear')), m = pos(module, 'module', 'gear');
    if (z < 6) fail(`gear: give at least 6 teeth, got ${teeth}`);
    const pa = (o.pressure || 20) * D2R, rp = m * z / 2, rb = rp * Math.cos(pa), ra = rp + m, rf = Math.max(rp - 1.25 * m, m * 0.5);
    const inv = (a) => Math.tan(a) - a;
    const half = Math.PI / (2 * z) + inv(pa);
    const tMax = Math.sqrt(Math.max(0, (ra / rb) ** 2 - 1));
    const flank = [];
    if (rf < rb) flank.push([rf, half]);
    for (let k = 0; k <= 8; k++) { const t = tMax * k / 8, r = rb * Math.sqrt(1 + t * t); if (r >= rf) flank.push([r, half - (t - Math.atan(t))]); }
    const pts = [];
    for (let i = 0; i < z; i++) {
      const c = i * 2 * Math.PI / z;
      for (const [r, a] of flank) pts.push([r * Math.cos(c - a), r * Math.sin(c - a)]);
      for (const [r, a] of [...flank].reverse()) pts.push([r * Math.cos(c + a), r * Math.sin(c + a)]);
    }
    // A gear set beside another along x (meshes) turns so a gap, not a tooth, faces the other gear's tooth.
    const turn = o.meshes && z % 2 === 0 ? Math.PI / z : 0;
    const g = shape('extrude', { pts: turn ? pts.map(([x, y]) => [x * Math.cos(turn) - y * Math.sin(turn), x * Math.sin(turn) + y * Math.cos(turn)]) : pts, h: pos(thick, 'thickness', 'gear') });
    return o.bore ? P.cut(g, P.cyl(o.bore / 2, thick + 2).move(0, 0, -1)) : g;
  };
  P.gearGap = (z1, z2, module) => pos(module, 'module', 'gearGap') * (Math.round(num(z1, 'teeth1', 'gearGap')) + Math.round(num(z2, 'teeth2', 'gearGap'))) / 2 + P.CLEAR;
  // A rack: a straight row of teeth along x on a bar of height h, for a gear of the same module to roll along.
  P.rack = (teeth, module, thick, h) => {
    const n = Math.round(num(teeth, 'teeth', 'rack')), m = pos(module, 'module', 'rack'), p = Math.PI * m, slant = Math.tan(20 * D2R) * m;
    const pts = [[-n * p / 2, -pos(h, 'height', 'rack')]];
    for (let i = 0; i < n; i++) { const xc = -n * p / 2 + i * p + p / 2; pts.push([xc - p / 4 - slant, 0], [xc - p / 4 + slant, 2 * m], [xc + p / 4 - slant, 2 * m], [xc + p / 4 + slant, 0]); }
    pts.push([n * p / 2, 0], [n * p / 2, -h]);
    return shape('extrude', { pts, h: pos(thick, 'thickness', 'rack') }).turn(90, 0, 0).move(0, thick / 2, h);
  };
  // A fork (clevis): two arms gap apart, joined by a bridge on top, standing on z = 0; with hole, an axle hole of that
  // radius (plus CLEAR) goes through both arms along x, hole + arm above the bottom. A wheel narrower than gap turns
  // between the arms on an axle through that hole.
  P.fork = (gap, arm, h, o = {}) => {
    const g = pos(gap, 'gap', 'fork'), t = pos(arm, 'arm thickness', 'fork'), hh = pos(h, 'height', 'fork'), d = o.depth || Math.max(t * 2, (o.hole || 0) * 3);
    const body = P.join(P.box(t, d, hh).move(-(g + t) / 2, 0, 0), P.box(t, d, hh).move((g + t) / 2, 0, 0), P.box(g + 2 * t, d, t).move(0, 0, hh - t));
    if (!o.hole) return body;
    return P.cut(body, P.cyl(o.hole + P.CLEAR, g + 2 * t + 4).turn(0, 90, 0).move(0, 0, o.hole + t));
  };
  // A plain bearing: an outer and an inner ring with a running gap of CLEAR between them; the inner one turns.
  P.bearing = (outer, inner, w) => {
    const ro = pos(outer, 'outer radius', 'bearing'), ri = pos(inner, 'inner radius', 'bearing'), mid = (ro + ri) / 2;
    if (ri >= ro - 2 * P.CLEAR) fail('bearing: the inner radius must be well inside the outer');
    return { outer: P.tube(ro, mid + P.CLEAR / 2, w), inner: P.tube(mid - P.CLEAR / 2, ri, w) };
  };
  P.spin = (pts, deg = 360) => (Array.isArray(pts) && pts.length >= 2 ? shape('spin', { pts, deg }) : fail('spin: give [[radius, z], ...] from bottom to top'));
  const many = (fn, list) => { const k = list.flat().filter(Boolean); if (k.length < (fn === 'cut' ? 2 : 1)) fail(`${fn}: give at least ${fn === 'cut' ? 'a shape and one to take away' : 'one shape'}`); return shape(fn, {}, k); };
  P.join = (...s) => many('join', s);
  P.cut = (...s) => many('cut', s);
  P.hull = (...s) => many('hull', s);
  P.place = (s, mine, on, theirs, o = {}) => {
    const a = anchor(s, mine), b = anchor(on, theirs), g = o.gap || 0, sh = o.shift || [0, 0, 0];
    const n = String(theirs).toLowerCase(), dir = [0, 0, 0];
    for (const w of n.split(/[-+\s]+/)) { const k = WORDS[w]; if (k) dir[k[0]] = k[1]; }
    return s.move(b[0] - a[0] + dir[0] * g + sh[0], b[1] - a[1] + dir[1] * g + sh[1], b[2] - a[2] + dir[2] * g + sh[2]);
  };
  P.row = (s, n, step) => P.join(Array.from({ length: n }, (_, i) => s.move(step[0] * i, step[1] * i, step[2] * i)));
  P.grid = (s, nx, ny, dx, dy) => P.join(Array.from({ length: nx * ny }, (_, i) => s.move((i % nx - (nx - 1) / 2) * dx, (Math.floor(i / nx) - (ny - 1) / 2) * dy, 0)));
  P.ring = (s, n, r) => P.join(Array.from({ length: n }, (_, i) => { const a = i / n * 360; return s.turn(0, 0, a).move(r * Math.cos(a * D2R), r * Math.sin(a * D2R), 0); }));
  P.part = (name, s, o = {}) => (s && s.kind ? { name: String(name), shape: s, tone: o.tone || '', colour: o.colour } : fail(`part "${name}": give a shape`));

  // Drawing: exact convex pieces where the shape allows, a measured mesh for cut and hull.
  const convex = (pts) => { let sign = 0; for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length], c = pts[(i + 2) % pts.length]; const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]); if (Math.abs(cr) < 1e-9) continue; if (sign && Math.sign(cr) !== sign) return false; sign = Math.sign(cr); } return true; };
  const ccw = (pts) => { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; } return a >= 0 ? pts : pts.slice().reverse(); };
  const pieces = (s, R, t) => {
    const R2 = mul(R, s.R), t2 = (() => { const q = app(R, s.t); return [q[0] + t[0], q[1] + t[1], q[2] + t[2]]; })();
    const a = s.a, b = Math.min(a.b ?? 0.5, 0.3 * Math.min(a.w || a.r * 2 || 9, a.h || 9));
    switch (s.kind) {
      case 'box': return [{ g: S.box(-a.w / 2, -a.d / 2, 0, a.w / 2, a.d / 2, a.h, { r: Math.min(a.r, a.w / 2 - 0.01, a.d / 2 - 0.01), b }), R: R2, t: t2 }];
      case 'cyl': return [{ g: S.cyl(0, 0, a.r, 0, a.h, { n: a.n ?? 24, b: Math.min(0.5, a.r / 4) }), R: R2, t: t2 }];
      case 'cone': return [{ g: S.lathe([[Math.max(a.r1, 0), 0], [Math.max(a.r2, 0), a.h]].flatMap((p, i) => (i === 0 ? [[0, 0], p] : [p, [0, a.h]])), { n: a.n ?? 24 }), R: R2, t: t2 }];
      case 'ball': return [{ g: S.lathe(Array.from({ length: 9 }, (_, i) => { const th = -Math.PI / 2 + i / 8 * Math.PI; return [a.r * Math.cos(th), a.r + a.r * Math.sin(th)]; }), { n: a.n ?? 20 }), R: R2, t: t2 }];
      case 'extrude': if (convex(a.pts)) return [{ g: S.prism(ccw(a.pts), 0, a.h, { b: 0.4 }), R: R2, t: t2 }]; break;
      case 'spin': if (a.deg >= 360) { try { return [{ g: S.lathe(a.pts, { n: 24 }), R: R2, t: t2 }]; } catch { /* not convex: mesh */ } } break;
      case 'join': return s.kids.flatMap((k) => pieces(k, R2, t2));
    }
    return [{ mesh: true, s, R: R2, t: t2 }];
  };
  P.draw = (sc, node, parts) => {
    const out = [];
    for (const p of [].concat(parts)) {
      for (const [i, pc] of pieces(p.shape, I, [0, 0, 0]).entries()) {
        const id = `${p.name}${i ? '.' + i : ''}`;
        if (pc.mesh) {
          if (!K || !M) fail(`part "${p.name}": a cut, hull, tube or uneven profile needs PartKit(S, { mesh, model }) to draw`);
          const solid = toSolid(pc.s, I, [0, 0, 0]);
          const m = K.mesh(solid), lines = [];
          for (let v = 0; v < m.pos.length; v += 3) lines.push(`v ${m.pos[v]} ${m.pos[v + 1]} ${m.pos[v + 2]}`);
          for (let f = 0; f < m.tri.length; f += 3) lines.push(`f ${m.tri[f] + 1} ${m.tri[f + 1] + 1} ${m.tri[f + 2] + 1}`);
          free();
          const part = M.add(sc, node, M.parse(lines.join('\n'), { up: 'z', center: false }), { id, pos: pc.t, tone: p.tone });
          if (part && pc.R !== I) part.R = pc.R;
          out.push(part);
        } else out.push(sc.add(node, pc.g, { id, pos: pc.t, R: pc.R, tone: p.tone || undefined }));
      }
    }
    return out;
  };

  // Real solids. Every Manifold made in one call is freed at its end (WASM memory is not collected).
  let made = [];
  const keep = (m) => { made.push(m); return m; };
  const free = () => { for (const m of made) { try { m.delete(); } catch { /* freed */ } } made = []; };
  const mat4 = (R, t) => [R[0], R[3], R[6], 0, R[1], R[4], R[7], 0, R[2], R[5], R[8], 0, t[0], t[1], t[2], 1];
  const seg = (r) => Math.max(24, Math.min(96, Math.round(r * 4)));
  // plain: a thread is made as a plain rod of its outside diameter, for drawings, where a helix is slow to project.
  function toSolid(s, R, t, plain = false) {
    const { Manifold: Mf, CrossSection: CS } = K;
    const R2 = mul(R, s.R), t2 = (() => { const q = app(R, s.t); return [q[0] + t[0], q[1] + t[1], q[2] + t[2]]; })();
    const a = s.a, place = (m) => keep(keep(m).transform(mat4(R2, t2)));
    switch (s.kind) {
      case 'box': return place(a.r > 0 ? keep(new CS([S.rr(-a.w / 2, -a.d / 2, a.w / 2, a.d / 2, Math.min(a.r, a.w / 2 - 0.01, a.d / 2 - 0.01), 8)])).extrude(a.h) : Mf.cube([a.w, a.d, a.h]).translate([-a.w / 2, -a.d / 2, 0]));
      case 'cyl': return place(Mf.cylinder(a.h, a.r, a.r, a.n || seg(a.r)));
      case 'cone': return place(Mf.cylinder(a.h, Math.max(a.r1, 0), Math.max(a.r2, 0), a.n || seg(Math.max(a.r1, a.r2))));
      case 'ball': return place(Mf.sphere(a.r, a.n || seg(a.r)).translate([0, 0, a.r]));
      case 'tube': { const n = a.n || seg(a.r); return place(Mf.cylinder(a.h, a.r, a.r, n).subtract(keep(Mf.cylinder(a.h + 2, a.ri, a.ri, n)).translate([0, 0, -1]))); }
      case 'extrude': return place(keep(new CS([ccw(a.pts)])).extrude(a.h));
      case 'twist': return plain ? place(Mf.cylinder(a.h, Math.max(...a.pts.map(([x, y]) => Math.hypot(x, y))), Math.max(...a.pts.map(([x, y]) => Math.hypot(x, y))), 24)) : place(keep(new CS([ccw(a.pts)])).extrude(a.h, a.n, a.deg));
      case 'spin': return place(keep(new CS([ccw([[0, a.pts[0][1]], ...a.pts.map(([r, z]) => [Math.max(r, 0), z]), [0, a.pts[a.pts.length - 1][1]]])])).revolve(seg(Math.max(...a.pts.map((p) => p[0]))), a.deg));
      case 'join': return keep(Mf.union(s.kids.map((k) => toSolid(k, R2, t2, plain))));
      case 'cut': return keep(Mf.difference(s.kids.map((k) => toSolid(k, R2, t2, plain))));
      case 'hull': return keep(Mf.hull(s.kids.map((k) => toSolid(k, R2, t2, plain))));
    }
    fail(`unknown shape ${s.kind}`);
  }
  const need = (fn) => K || fail(`${fn}: needs PartKit(S, { model: ModelKit(wasm) })`);
  P.measure = (part) => { need('measure'); try { const m = K.measure(toSolid(part.shape, I, [0, 0, 0])); return { name: part.name, ...m }; } finally { free(); } };
  P.check = (parts) => {
    need('check');
    try {
      const solids = parts.map((p) => toSolid(p.shape, I, [0, 0, 0]));
      const each = parts.map((p, i) => ({ name: p.name, ...K.measure(solids[i]) }));
      const pairs = [];
      for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
        const bi = solids[i].boundingBox(), bj = solids[j].boundingBox();
        const gap = Math.max(...[0, 1, 2].map((k) => Math.max(bj.min[k] - bi.max[k], bi.min[k] - bj.max[k])));
        if (gap > 2) continue;
        const both = keep(solids[i].intersect(solids[j])), vol = both.isEmpty() ? 0 : both.volume();
        pairs.push({ a: parts[i].name, b: parts[j].name, is: vol > 0.5 ? 'CROSSING' : gap <= 0.01 ? 'TOUCHING' : 'NEAR_GAP', overlap: +vol.toFixed(1), gap: +Math.max(gap, 0).toFixed(2) });
      }
      const linked = new Set(pairs.filter((p) => p.is !== 'NEAR_GAP').flatMap((p) => [p.a, p.b]));
      const floating = parts.length > 1 ? parts.map((p) => p.name).filter((n) => !linked.has(n)) : [];
      // For a floating part: the nearest other part, how far, and the move that brings their boxes together.
      const near = {};
      for (const name of floating) {
        const i = parts.findIndex((p) => p.name === name), bi = solids[i].boundingBox();
        let best = null;
        parts.forEach((p, j) => {
          if (j === i) return;
          const bj = solids[j].boundingBox();
          const move = [0, 1, 2].map((k) => (bj.min[k] > bi.max[k] ? bj.min[k] - bi.max[k] : bi.min[k] > bj.max[k] ? -(bi.min[k] - bj.max[k]) : 0));
          const gap = Math.hypot(...move);
          if (!best || gap < best.gap) best = { part: p.name, gap: +gap.toFixed(1), move: move.map((v) => +v.toFixed(1)) };
        });
        if (best) near[name] = best;
      }
      return { parts: each, pairs, floating, near, ok: each.every((e) => e.watertight) && !pairs.some((p) => p.is === 'CROSSING') && !floating.length };
    } finally { free(); }
  };
  // o.plain: threads as plain rods, for a drawing (as technical drawings show them); the files to print keep the helix.
  P.files = (parts, kind = 'stl', o = {}) => {
    need('files');
    try {
      const list = [].concat(parts).map((p) => ({ name: p.name, colour: p.colour, solid: toSolid(p.shape, I, [0, 0, 0], !!o.plain) }));
      const w = { stl: K.stl, obj: K.obj, glb: K.glb, '3mf': K.threeMF }[String(kind).toLowerCase()];
      return w ? w(list) : fail(`files: kind must be stl, obj, glb or 3mf, got ${kind}`);
    } finally { free(); }
  };
  // A drawing sheet: the object's front, top and right side views (third angle: top above the front, side to its right),
  // each part's outline drawn on its own so the joins show, with the overall sizes in millimetres. Returns SVG text.
  // Each part's outline seen from the front, the top and the right side, as polygons (y down, millimetres).
  const projections = (parts) => {
    const views = { front: [[-90, 0, 0]], top: [], side: [[0, 0, -90], [-90, 0, 0]] }, out = {};
    try {
      const list = [].concat(parts);
      for (const [view, turns] of Object.entries(views)) {
        out[view] = list.map((p) => {
          let m = toSolid(p.shape, I, [0, 0, 0], true);
          for (const r of turns) m = keep(m.rotate(r));
          const cs = m.project(), polys = cs.toPolygons();
          cs.delete();
          return polys.map((poly) => poly.map(([x, y]) => [x, -y]));
        });
      }
    } finally { free(); }
    return out;
  };
  // The object's outline from the front, the right side and the top as small text pictures (# is solid), each with its
  // size, so a model that cannot see a picture can still tell whether the shape is the object it meant.
  P.views = (parts, o = {}) => {
    need('views');
    const out = projections(parts), cols = o.cols || 40, result = {};
    for (const [view, list] of Object.entries(out)) {
      const polys = list.flat(1), pts = polys.flat(1);
      if (!pts.length) continue;
      const x0 = Math.min(...pts.map((q) => q[0])), x1 = Math.max(...pts.map((q) => q[0])), y0 = Math.min(...pts.map((q) => q[1])), y1 = Math.max(...pts.map((q) => q[1]));
      const w = Math.max(1e-6, x1 - x0), h = Math.max(1e-6, y1 - y0), cw = w / cols, rows = Math.max(1, Math.min(o.rows || 22, Math.round(h / (cw * 2))));
      const inside = (x, y, poly) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
      const lines = [];
      for (let r = 0; r < rows; r++) {
        let line = '';
        for (let c = 0; c < cols; c++) {
          const x = x0 + (c + 0.5) * cw, y = y0 + ((r + 0.5) * h) / rows;
          // A point is solid when it is inside an odd number of one part's polygons (holes are inner polygons).
          line += list.some((part) => part.filter((poly) => inside(x, y, poly)).length % 2 === 1) ? '#' : '.';
        }
        lines.push(line.replace(/\.+$/, ''));
      }
      result[view] = { width: +w.toFixed(1), height: +h.toFixed(1), grid: lines.join('\n') };
    }
    return result;
  };
  P.sheet = (parts, o = {}) => {
    need('sheet');
    const out = projections(parts);
    const box = (v) => { const pts = out[v].flat(2); return pts.length ? [Math.min(...pts.map((q) => q[0])), Math.min(...pts.map((q) => q[1])), Math.max(...pts.map((q) => q[0])), Math.max(...pts.map((q) => q[1]))] : [0, 0, 1, 1]; };
    const b = { front: box('front'), top: box('top'), side: box('side') };
    const wd = (k) => b[k][2] - b[k][0], ht = (k) => b[k][3] - b[k][1];
    const gap = Math.max(12, 0.25 * Math.max(wd('front'), ht('front'), wd('side'))), pad = gap * 0.9;
    const at = { top: [pad - b.top[0], pad - b.top[1]], front: [pad - b.front[0], pad + ht('top') + gap - b.front[1]], side: [pad + wd('front') + gap - b.side[0], pad + ht('top') + gap - b.side[1]] };
    const W = pad * 2 + wd('front') + gap + wd('side'), H = pad * 2 + ht('top') + gap + ht('front');
    const f = (n) => +n.toFixed(2), mm = (n) => String(Math.round(n * 10) / 10);
    const sw = f(Math.max(W, H) / 500), font = f(Math.max(W, H) / 60);
    const path = (v) => out[v].map((polys) => `<path d="${polys.map((poly) => 'M' + poly.map(([x, y]) => `${f(x + at[v][0])} ${f(y + at[v][1])}`).join('L') + 'Z').join('')}"/>`).join('');
    const dim = (x1, y1, x2, y2, text, side) => {
      const hor = y1 === y2, d = font * 1.4 * side, a = hor ? [x1, y1 + d, x2, y2 + d] : [x1 + d, y1, x2 + d, y2];
      const tx = (a[0] + a[2]) / 2 + (hor ? 0 : d * 0.5), ty = (a[1] + a[3]) / 2 + (hor ? (side > 0 ? font * 1.1 : -font * 0.4) : font * 0.35);
      return `<g class="dim"><path d="M${f(x1)} ${f(y1)}L${f(a[0])} ${f(a[1])}M${f(x2)} ${f(y2)}L${f(a[2])} ${f(a[3])}M${f(a[0])} ${f(a[1])}L${f(a[2])} ${f(a[3])}"/><text x="${f(tx)}" y="${f(ty)}" text-anchor="${hor ? 'middle' : side > 0 ? 'start' : 'end'}">${mm(text)}</text></g>`;
    };
    const F = (k, i) => b.front[i] + at.front[k];
    const dims = [
      dim(F(0, 0), F(1, 3), F(0, 2), F(1, 3), wd('front'), 1),
      dim(F(0, 0), F(1, 1), F(0, 0), F(1, 3), ht('front'), -1),
      dim(b.side[0] + at.side[0], b.side[3] + at.side[1], b.side[2] + at.side[0], b.side[3] + at.side[1], wd('side'), 1)
    ].join('');
    const label = (v, text) => `<text class="name" x="${f(b[v][0] + at[v][0])}" y="${f(b[v][1] + at[v][1] - font * 0.6)}">${text}</text>`;
    const title = String(o.title || '').replace(/[<&>"]/g, '');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f(W)} ${f(H + (title ? font * 2 : 0))}" width="100%" style="color:var(--text-color,#222);background:var(--background-color,#fff)">` +
      `<style>.v path{fill:none;stroke:currentColor;stroke-width:${sw};stroke-linejoin:round}.dim path{fill:none;stroke:currentColor;stroke-width:${f(sw * 0.5)};opacity:.6}text{font-size:${font}px;font-family:var(--font-family,sans-serif);fill:currentColor}.name{opacity:.6}</style>` +
      `<g class="v">${path('top')}${path('front')}${path('side')}</g>${label('top', 'Top')}${label('front', 'Front')}${label('side', 'Right side')}${dims}` +
      (title ? `<text x="${f(pad)}" y="${f(H + font)}">${title}, sizes in mm</text>` : '') + `</svg>`;
  };
  return P;
}
if (typeof module !== 'undefined') module.exports = { ModelKit, PartKit };
