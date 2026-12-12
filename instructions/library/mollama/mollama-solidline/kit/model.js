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
  const K = { Manifold, CrossSection: wasm.CrossSection, Mesh: wasm.Mesh };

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

  const meshes = (parts) => parts.map((p) => ({ name: String(p.name || 'part'), colour: p.colour, marks: p.marks, ...K.mesh(p.solid) }));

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
    for (const { name, pos, tri, marks } of meshes(parts)) {
      lines.push(`o ${name.replace(/\s+/g, '_')}`);
      for (let i = 0; i < pos.length; i += 3) lines.push(`v ${+pos[i].toFixed(4)} ${+pos[i + 1].toFixed(4)} ${+pos[i + 2].toFixed(4)}`);
      for (let t = 0; t < tri.length; t += 3) lines.push(`f ${tri[t] + base} ${tri[t + 1] + base} ${tri[t + 2] + base}`);
      let next = base + pos.length / 3;
      for (const line of marks || []) { for (const p of line) lines.push(`v ${p.map((v) => +v.toFixed(3)).join(' ')}`); lines.push(`l ${line.map((_, i) => next + i).join(' ')}`); next += line.length; }
      base = next;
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
 *   Catalogue P.bearing('608') P.ringGear(teeth,module,thick) P.pulley(teeth,width,bore) P.leadScrew(len) P.leadNut() P.extrusion(len,'2020')
 *            P.socketScrew('M3',len) P.buttonScrew('M3',len) P.hexNut('M3') P.washer('M3') P.nema(17|23) P.servo('sg90'|'mg996r')
 *            P.fit(d,'H7/g6') P.zone(d,'g6') P.clearanceHole('M3') P.tapDrill('M3') P.insertHole('M3') P.fdmHole(d)
 *   Tools    P.fillet(s,r) P.chamfer(s,c) P.shell(s,wall,{open}) P.loft([[profile,z],...]) P.sweep(profile,path) P.arc(r,from,to)
 *            P.text(words,h,depth) P.mirror(s,'x') P.link(a,b,width,thick,{z,hole}) P.circleCross(c0,r0,c1,r1,side)
 *   Motion   P.hinge(name,parent,child,{at,axis,limits,home}) P.slide(...) P.fix(child,parent) P.gears(j1,j2,t1,t2) P.belt(...)
 *            P.screwDrive(turn,slide,lead) P.rackDrive(turn,slide,r) P.couple(j1,j2,ratio) P.loop(name,a,b,{at,axis})
 *            P.study(name,{joint:[from,to]},{frames}) P.touch(a,b,{depth}) P.probe(name,part,point) P.target(label,metric,{min,max})
 *            P.moveThrough(parts) -> each study's positions, collisions, loops that cannot close, targets
 *   Files    P.files(parts, 'stl'|'obj'|'glb'|'3mf')   P.sheet(parts, {title}) -> SVG of the front, top and side views
 *   Mass     P.part(name, shape, {material}) -> P.check gives each part's mass from P.MATERIALS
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
  const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], scale3 = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], unit3 = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const fail = (msg) => { throw new Error(msg); };
  // A size written as text ("M6", "12", "12 mm") is read as its number.
  const asNum = (v) => (typeof v === 'string' && /^\s*M?\s*-?\d+(?:\.\d+)?\s*(?:mm)?\s*$/i.test(v) ? Number(v.replace(/[^\d.-]/g, '')) : v);
  const num = (v0, name, fn) => { const v = asNum(v0); return typeof v === 'number' && isFinite(v) ? v : fail(`${fn}: ${name} must be a number of millimetres, got ${JSON.stringify(v0)}`); };
  const pos = (v, name, fn) => (num(v, name, fn) > 0 ? asNum(v) : fail(`${fn}: ${name} must be above 0, got ${v}`));

  // A shape: kind, its own numbers, its children, and where it sits (R then t).
  const shape = (kind, a, kids = []) => {
    const s = { kind, a, kids, R: I, t: [0, 0, 0] };
    s.move = (x = 0, y = 0, z = 0) => moved(s, I, [num(x, 'x', 'move'), num(y, 'y', 'move'), num(z, 'z', 'move')]);
    s.turn = (rx = 0, ry = 0, rz = 0) => moved(s, rot(num(rx, 'rx', 'turn'), num(ry, 'ry', 'turn'), num(rz, 'rz', 'turn')), [0, 0, 0]);
    s.at = (name) => anchor(s, name);
    s.place = (mine, on, theirs, o) => P.place(s, mine, on, theirs, o);
    s.cut = (...k) => P.cut(s, ...k);
    s.join = (...k) => P.join(s, ...k);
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
      case 'rings': return a.rings.flat();
      case 'mesh': return [0, 1].flatMap((i) => [0, 1].flatMap((j) => [0, 1].map((k) => [i ? a.max[0] : a.min[0], j ? a.max[1] : a.min[1], k ? a.max[2] : a.min[2]])));
      case 'torus': return [...ringPts(a.R + a.r, -a.r), ...ringPts(a.R + a.r, a.r)];
      case 'text': return a.segs.flatMap(([x1, y1, x2, y2]) => [[x1 - a.w, y1 - a.w, 0], [x2 + a.w, y2 + a.w, a.h]]);
      case 'mirror': return worldPts(s.kids[0]).map((p) => p.map((v, k) => (k === a.k ? -v : v)));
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
  const pointOf = (v) => {
    const list = Array.isArray(v) ? v : typeof v === 'string' && /^\s*\[?\s*-?[\d.]+\s*,\s*-?[\d.]+\s*,\s*-?[\d.]+\s*\]?\s*$/.test(v) ? v.replace(/[[\]\s]/g, '').split(',') : null;
    return list && list.length === 3 && list.every((n) => isFinite(Number(n))) ? Array.from(list, Number) : null;
  };
  P.pointOf = pointOf;
  function anchor(s, name) {
    const given = pointOf(name);
    if (given) return given;
    const b = boundsOf(s), p = b.min.map((v, k) => (v + b.max[k]) / 2);
    for (const w of String(name || 'center').toLowerCase().split(/[-+\s]+/).filter(Boolean)) {
      if (!(w in WORDS)) fail(`anchor "${name}": use center, top, bottom, left, right, front, back, or joined like top-front`);
      const k = WORDS[w]; if (k) p[k[0]] = k[1] < 0 ? b.min[k[0]] : b.max[k[0]];
    }
    return p;
  }
  P.bounds = boundsOf;

  P.box = (w, d, h, o = {}) => (Array.isArray(w) && w.length === 3 ? P.box(w[0], w[1], w[2], d && typeof d === 'object' ? d : {}) : shape('box', { w: pos(w, 'width', 'box'), d: pos(d, 'depth', 'box'), h: pos(h, 'height', 'box'), r: o.r || 0, b: o.b ?? 0.5 }));
  P.cyl = (r, h, o = {}) => shape('cyl', { r: pos(r, 'radius', 'cyl'), h: pos(h, 'height', 'cyl'), n: o.n });
  P.cone = (r1, r2, h, o = {}) => shape('cone', { r1: num(r1, 'bottom radius', 'cone'), r2: num(r2, 'top radius', 'cone'), h: pos(h, 'height', 'cone'), n: o.n });
  P.tube = (ro, ri, h, o = {}) => (ri >= ro ? fail(`tube: the inner radius ${ri} must be smaller than the outer ${ro}`) : shape('tube', { r: pos(ro, 'outer radius', 'tube'), ri: pos(ri, 'inner radius', 'tube'), h: pos(h, 'height', 'tube'), n: o.n }));
  // A ready-made part as triangles (pos: x, y, z of each corner; tri: three corners each), stood on z = 0 and centred.
  P.mesh = (pos, tri) => {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], pos[i + k]); max[k] = Math.max(max[k], pos[i + k]); }
    const shift = [-(min[0] + max[0]) / 2, -(min[1] + max[1]) / 2, -min[2]], moved = new Float32Array(pos.length);
    for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) moved[i + k] = pos[i + k] + shift[k];
    return shape('mesh', { pos: moved, tri: Uint32Array.from(tri), min: min.map((v, k) => v + shift[k]), max: max.map((v, k) => v + shift[k]) });
  };
  P.ball = (r, o = {}) => shape('ball', { r: pos(r, 'radius', 'ball'), n: o.n });
  // Names models reach for from other CAD kits, taken as the kit's own.
  P.cylinder = (r, h, o) => P.cyl(r, h, o); P.sphere = (r, o) => P.ball(r, o); P.cube = (w, d = w, h = w, o) => P.box(w, d, h, o);
  P.holes = (s, face, d, depth, at) => {
    const f = String(face || 'top').toLowerCase(), b = boundsOf(s), cx = (b.min[0] + b.max[0]) / 2, cy = (b.min[1] + b.max[1]) / 2, deep = asNum(depth) > 0 ? asNum(depth) : b.max[2] - b.min[2];
    if (!['top', 'bottom'].includes(f)) fail('P.holes(part, face, diameter, depth, [[x, y], ...]) drills from the top or the bottom face; for a side, cut P.cyl(r, len).turn(...) placed there');
    const r = pos(d, 'diameter', 'holes') / 2, z0 = f === 'top' ? b.max[2] - deep : b.min[2] - 1;
    return P.cut(s, ...[].concat(at || [[0, 0]]).map(([x, y]) => P.cyl(r, deep + 1).move(cx + num(x, 'x', 'holes'), cy + num(y, 'y', 'holes'), z0)));
  };
  P.union = (...a) => P.join(...a); P.difference = (...a) => P.cut(...a); P.subtract = (...a) => P.cut(...a);
  P.rect = (w, h, r = 0) => ({ profile: S.rr(-pos(w, 'width', 'rect') / 2, -pos(h, 'height', 'rect') / 2, w / 2, h / 2, r, 4) });
  P.circle = (r, n = 32) => ({ profile: S.circle(0, 0, pos(r, 'radius', 'circle'), n) });
  P.poly = (pts) => (Array.isArray(pts) && pts.length >= 3 ? { profile: Array.from(pts, ([x, y]) => [num(x, 'x', 'poly'), num(y, 'y', 'poly')]) } : fail('poly: give at least three [x, y] points'));
  P.extrude = (pr, h) => shape('extrude', { pts: (pr && pr.profile) || fail('extrude: give a profile from rect, circle or poly'), h: pos(h, 'height', 'extrude') });
  // Joints: the pieces that hold parts together, sized for 3D printing. CLEAR is the gap left between parts that slide
  // or turn in each other (0.25 mm); a hole cutter is made that much larger than what goes through it.
  P.CLEAR = 0.25;
  // A screw thread: d is the outside diameter, pitch the rise of one turn (ISO coarse when not given). Made by twisting a
  // profile whose radius rises and falls once around, so it is a true helix. inside: the cutter for a threaded hole.
  const COARSE = { 2: 0.4, 3: 0.5, 4: 0.7, 5: 0.8, 6: 1, 8: 1.25, 10: 1.5, 12: 1.75, 16: 2, 20: 2.5, 24: 3 };
  P.thread = (d, length, o = {}) => { d = asNum(d); length = asNum(length);
    pos(d, 'diameter', 'thread'); pos(length, 'length', 'thread');
    const pitch = o.pitch || COARSE[Math.round(d)] || Math.max(0.4, d * 0.15), extra = o.inside ? P.CLEAR * 2 : 0;
    const rMaj = d / 2 + extra / 2, depth = pitch * 0.54, n = 24, pts = [];
    for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2, f = i / n; pts.push([(rMaj - depth * (1 - 2 * Math.abs(f - 0.5))) * Math.cos(a), (rMaj - depth * (1 - 2 * Math.abs(f - 0.5))) * Math.sin(a)]); }
    return shape('twist', { pts, h: length, n: Math.max(6, Math.ceil(length / pitch) * 6), deg: -(length / pitch) * 360 });
  };
  const hexagon = (across) => { const r = across / Math.sqrt(3); return Array.from({ length: 6 }, (_, i) => [r * Math.cos((i * Math.PI) / 3), r * Math.sin((i * Math.PI) / 3)]); };
  // A hex-head bolt standing on its head: the head at z = 0, the threaded shank above it.
  P.bolt = (d, length, o = {}) => { d = asNum(d); length = asNum(length); const head = o.head || d * 0.7, across = o.across || d * 1.6; return P.join(shape('extrude', { pts: hexagon(across), h: head }), P.thread(d, length, o).move(0, 0, head)); };
  // A hex nut with its threaded hole, for the bolt of the same diameter.
  P.nut = (d, o = {}) => { d = asNum(d); const h = o.height || d * 0.8, across = o.across || d * 1.6; return P.cut(shape('extrude', { pts: hexagon(across), h }), P.thread(d, h + 2, { ...o, inside: true }).move(0, 0, -1)); };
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
    return P.cut(body, P.cyl(o.hole + P.CLEAR, g + 2 * t + 4).turn(0, 90, 0).move(-(g + 2 * t + 4) / 2, 0, o.hole + t));
  };
  // A plain bearing: an outer and an inner ring with a running gap of CLEAR between them; the inner one turns.
  // P.bearing('608') takes a catalogue bearing (bore, outside diameter, width in mm).
  const BEARINGS = { 623: [3, 10, 4], 624: [4, 13, 5], 625: [5, 16, 5], 626: [6, 19, 6], 608: [8, 22, 7], 688: [8, 16, 5], 6000: [10, 26, 8], 6001: [12, 28, 8], 6002: [15, 32, 9], 6003: [17, 35, 10], 6004: [20, 42, 12], 6005: [25, 47, 12], 6200: [10, 30, 9], 6201: [12, 32, 10], 6202: [15, 35, 11], LM8UU: [8, 15, 24], LM10UU: [10, 19, 29] };
  P.bearing = (outer, inner, w) => {
    if (typeof outer === 'string') {
      const key = outer.toUpperCase().replace(/[-\s]?(?:ZZ|2RS|RS|Z)$/, ''), b = BEARINGS[key] || BEARINGS[key.replace(/^(\d+).*/, '$1')];
      if (!b) fail(`bearing: no bearing "${outer}"; there are ${Object.keys(BEARINGS).join(', ')}`);
      return { ...P.bearing(b[1] / 2, b[0] / 2, b[2]), bore: b[0], od: b[1], width: b[2] };
    }
    const ro = pos(outer, 'outer radius', 'bearing'), ri = pos(inner, 'inner radius', 'bearing'), mid = (ro + ri) / 2;
    if (ri >= ro - 2 * P.CLEAR) fail('bearing: the inner radius must be well inside the outer');
    return { outer: P.tube(ro, mid + P.CLEAR / 2, w), inner: P.tube(mid - P.CLEAR / 2, ri, w) };
  };
  // A ring gear with teeth inside, for a pinion of pinion teeth turning in it at (teeth - pinion) * module / 2 from its
  // centre; the gap between its teeth faces +x, so a pinion set there with { meshes: true } (even teeth) falls in.
  P.ringGear = (teeth, module, thick, o = {}) => {
    const z = Math.round(num(teeth, 'teeth', 'ringGear')), m = pos(module, 'module', 'ringGear');
    if (z < 20) fail(`ringGear: give at least 20 teeth, got ${teeth}`);
    const rim = o.rim || 2.5 * m, outside = (z * m) / 2 + 1.25 * m + rim;
    const cutter = P.gear(z, m, thick + 2, { pressure: o.pressure });
    const teethShape = shape('extrude', { pts: cutter.a.pts.map(([x, y]) => { const r = Math.hypot(x, y), a = Math.atan2(y, x) + Math.PI / z, rr = r + P.CLEAR; return [rr * Math.cos(a), rr * Math.sin(a)]; }), h: thick + 2 });
    return P.cut(P.cyl(outside, pos(thick, 'thickness', 'ringGear'), { n: 96 }), teethShape.move(0, 0, -1));
  };
  // A GT2 belt pulley: pitch diameter 2 * teeth / pi, its teeth as grooves, a flange each side and a bore.
  P.pulley = (teeth, width, bore, o = {}) => {
    const z = Math.round(num(teeth, 'teeth', 'pulley')), pd = (2 * z) / Math.PI, ro = pd / 2 - 0.254, fl = o.flange ?? 1;
    const pts = [];
    for (let i = 0; i < z * 4; i++) { const a = (i / (z * 4)) * 2 * Math.PI, r = i % 4 === 0 || i % 4 === 1 ? ro - 0.75 : ro; pts.push([r * Math.cos(a), r * Math.sin(a)]); }
    const body = P.join(P.cyl(ro + 1, fl), shape('extrude', { pts, h: pos(width, 'width', 'pulley') }).move(0, 0, fl), P.cyl(ro + 1, fl).move(0, 0, fl + width));
    return bore ? P.cut(body, P.cyl(bore / 2, width + 2 * fl + 2).move(0, 0, -1)) : body;
  };
  // A T8 lead screw (8 mm, 2 mm pitch, 8 mm lead, drawn as a plain rod) and its brass nut: flange at z = 0..3.5 with four
  // holes, body below to z = -11.5, bore 8.
  P.leadScrew = (length) => P.cyl(4, pos(length, 'length', 'leadScrew'));
  P.LEAD = 8;
  P.leadNut = () => P.cut(P.join(P.cyl(11, 3.5), P.cyl(5.1, 15).move(0, 0, -11.5)), P.cyl(4, 20).move(0, 0, -15), P.ring(P.cyl(1.75, 6).move(0, 0, -1), 4, 8));
  // Aluminium extrusion along z from z = 0, 20 x 20 or 20 x 40, with its T-slots and centre bores.
  P.extrusion = (length, kind = '2020') => {
    const two = String(kind) === '2040', L = pos(length, 'length', 'extrusion');
    const slot = (x, y, side) => (side % 2 ? P.box(6.2, 6, L + 2) : P.box(6, 6.2, L + 2)).move(x + [7.01, 0, -7.01, 0][side], y + [0, 7.01, 0, -7.01][side], -1);
    const cells = two ? [-10, 10] : [0];
    const slots = two ? [slot(0, -10, 0), slot(0, -10, 2), slot(0, 10, 0), slot(0, 10, 2), slot(0, 10, 1), slot(0, -10, 3)] : [0, 1, 2, 3].map((side) => slot(0, 0, side));
    return P.cut(P.box(20, two ? 40 : 20, L), ...slots, ...cells.map((y) => P.cyl(2.1, L + 2).move(0, y, -1)));
  };
  // ISO metric fasteners, M2 to M8. Screws stand with the underside of the head on z = 0 and the shank down, so
  // screw.move(x, y, top of the plate) seats it; nuts and washers stand on z = 0.
  const SIZES = { M2: { d: 2, head: [3.8, 2], button: [3.5, 1.3], nut: [4, 1.6], washer: [5, 0.3], hole: [2.2, 2.4, 2.6], tap: 1.6, insert: 3.2 }, 'M2.5': { d: 2.5, head: [4.5, 2.5], button: [4.7, 1.5], nut: [5, 2], washer: [6, 0.5], hole: [2.7, 2.9, 3.1], tap: 2.05, insert: 3.6 }, M3: { d: 3, head: [5.5, 3], button: [5.7, 1.65], nut: [5.5, 2.4], washer: [7, 0.5], hole: [3.2, 3.4, 3.6], tap: 2.5, insert: 4 }, M4: { d: 4, head: [7, 4], button: [7.6, 2.2], nut: [7, 3.2], washer: [9, 0.8], hole: [4.3, 4.5, 4.8], tap: 3.3, insert: 5.6 }, M5: { d: 5, head: [8.5, 5], button: [9.5, 2.75], nut: [8, 4.7], washer: [10, 1], hole: [5.3, 5.5, 5.8], tap: 4.2, insert: 6.4 }, M6: { d: 6, head: [10, 6], button: [10.5, 3.3], nut: [10, 5.2], washer: [12, 1.6], hole: [6.4, 6.6, 7], tap: 5, insert: 8 }, M8: { d: 8, head: [13, 8], button: [14, 4.4], nut: [13, 6.8], washer: [16, 1.6], hole: [8.4, 9, 10], tap: 6.8, insert: 10 } };
  const size = (s, fn) => SIZES[String(s).toUpperCase()] || fail(`${fn}: size must be one of ${Object.keys(SIZES).join(', ')}, got ${JSON.stringify(s)}`);
  P.socketScrew = (s, length) => { const z = size(s, 'socketScrew'), [hd, hh] = z.head; return P.join(P.cut(P.cyl(hd / 2, hh), shape('extrude', { pts: hexagon(z.d * 0.5), h: hh * 0.6 }).move(0, 0, hh * 0.4 + 0.01)), P.cyl(z.d / 2, pos(length, 'length', 'socketScrew')).move(0, 0, -length)); };
  P.buttonScrew = (s, length) => { const z = size(s, 'buttonScrew'), [hd, hh] = z.button; return P.join(P.spin([[hd / 2, 0], [hd / 2, hh * 0.3], [hd * 0.3, hh], [0.01, hh]]), P.cyl(z.d / 2, pos(length, 'length', 'buttonScrew')).move(0, 0, -length)); };
  P.hexNut = (s) => { const z = size(s, 'hexNut'), [across, h] = z.nut; return P.cut(shape('extrude', { pts: hexagon(across), h }), P.cyl(z.d / 2, h + 2).move(0, 0, -1)); };
  P.washer = (s) => { const z = size(s, 'washer'); return P.tube(z.washer[0] / 2, z.hole[0] / 2, z.washer[1]); };
  // Hole sizes: through a part for a screw (close, normal or loose fit), drilled to tap a thread, for a heat-set insert,
  // and printed: a printed hole comes out small, so it is made clearance larger (0.2 mm when not given).
  P.clearanceHole = (s, fit = 'normal') => size(s, 'clearanceHole').hole[['close', 'normal', 'loose'].indexOf(fit) < 0 ? fail('clearanceHole: fit is close, normal or loose') : ['close', 'normal', 'loose'].indexOf(fit)];
  P.tapDrill = (s) => size(s, 'tapDrill').tap;
  P.insertHole = (s) => size(s, 'insertHole').insert;
  P.fdmHole = (d, clearance = 0.2) => pos(d, 'diameter', 'fdmHole') + clearance;
  // ISO 286 fits: P.fit(8, 'H7/g6') -> { hole: [min, max], shaft: [min, max], clearance: [min, max] } in mm; a negative
  // clearance is interference (a press fit).
  const STEPS = [3, 6, 10, 18, 30, 50, 80, 120, 180, 250, 315, 400, 500];
  const IT = { 5: [4, 5, 6, 8, 9, 11, 13, 15, 18, 20, 23, 25, 27], 6: [6, 8, 9, 11, 13, 16, 19, 22, 25, 29, 32, 36, 40], 7: [10, 12, 15, 18, 21, 25, 30, 35, 40, 46, 52, 57, 63], 8: [14, 18, 22, 27, 33, 39, 46, 54, 63, 72, 81, 89, 97], 9: [25, 30, 36, 43, 52, 62, 74, 87, 100, 115, 130, 140, 155], 10: [40, 48, 58, 70, 84, 100, 120, 140, 160, 185, 210, 230, 250], 11: [60, 75, 90, 110, 130, 160, 190, 220, 250, 290, 320, 360, 400] };
  const UPPER = { d: [-20, -30, -40, -50, -65, -80, -100, -120, -145, -170, -190, -210, -230], e: [-14, -20, -25, -32, -40, -50, -60, -72, -85, -100, -110, -125, -135], f: [-6, -10, -13, -16, -20, -25, -30, -36, -43, -50, -56, -62, -68], g: [-2, -4, -5, -6, -7, -9, -10, -12, -14, -15, -17, -18, -20], h: Array(13).fill(0) };
  const LOWER = { k: [0, 1, 1, 1, 2, 2, 2, 3, 3, 4, 4, 4, 5], m: [2, 4, 6, 7, 8, 9, 11, 13, 15, 17, 20, 21, 23], n: [4, 8, 10, 12, 15, 17, 20, 23, 27, 31, 34, 37, 40], p: [6, 12, 15, 18, 22, 26, 32, 37, 43, 50, 56, 62, 68] };
  const zone = (d, text, fn) => {
    const m = /^([A-Za-z]{1,2})(\d{1,2})$/.exec(String(text).trim()) || fail(`${fn}: a zone is a letter and a grade, such as H7 or g6, got ${text}`);
    const at = STEPS.findIndex((top) => d <= top), grade = Number(m[2]);
    if (at < 0 || d <= 0) fail(`${fn}: the size must be above 0 and at most 500 mm`);
    if (!IT[grade]) fail(`${fn}: grades 5 to 11 are known, got ${grade}`);
    const t = IT[grade][at], L = m[1], low = L.toLowerCase(), hole = L === L.toUpperCase();
    let lo, hi;
    if (low === 'js') { lo = -t / 2; hi = t / 2; }
    else if (UPPER[low]) { hi = UPPER[low][at]; lo = hi - t; if (hole) [lo, hi] = [-hi, -lo]; }
    else if (LOWER[low] && !hole) { lo = LOWER[low][at]; hi = lo + t; }
    else fail(`${fn}: zone ${text} is not known; holes D, E, F, G, H, JS and shafts d, e, f, g, h, js, k, m, n, p are`);
    return [+(d + lo / 1000).toFixed(4), +(d + hi / 1000).toFixed(4)];
  };
  P.fit = (d, text) => {
    const [h, s] = String(text).split('/');
    if (!s) fail(`fit: give the hole and shaft zones as 'H7/g6', got ${text}`);
    const hole = zone(pos(d, 'size', 'fit'), h, 'fit'), shaft = zone(d, s, 'fit');
    return { hole, shaft, clearance: [+(hole[0] - shaft[1]).toFixed(4), +(hole[1] - shaft[0]).toFixed(4)] };
  };
  P.zone = (d, text) => zone(pos(d, 'size', 'zone'), text, 'zone');
  // Motors and servos, simplified bodies at their real sizes. A stepper's face is at z = 0, its body below and its
  // shaft up from the centre; a servo's shaft is at the origin, its body toward -x, the underside of its ears at z = 0.
  P.MOTORS = { 17: { side: 42.3, pilot: [11, 2], shaft: [2.5, 24], holes: 31, hole: 1.5 }, 23: { side: 56.4, pilot: [19.05, 1.6], shaft: [3.175, 21], holes: 47.14, hole: 2.5 } };
  P.nema = (frame = 17, o = {}) => {
    const m = P.MOTORS[frame] || fail('nema: frame is 17 or 23'), len = o.length || (frame === 17 ? 40 : 56);
    const body = P.cut(P.box(m.side, m.side, len, { r: 3 }).move(0, 0, -len), ...[[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([x, y]) => P.cyl(m.hole, 8).move(x * m.holes / 2, y * m.holes / 2, -6)));
    return P.join(body, P.cyl(m.pilot[0], m.pilot[1]), P.cyl(m.shaft[0], m.shaft[1]));
  };
  P.SERVOS = { sg90: { body: [22.8, 12.2, 22.5], top: 6.8, ears: [32.2, 2.5], horn: 14, shaft: 5.9, torque: 0.176 }, mg996r: { body: [40.7, 19.7, 42.9], top: 10, ears: [54.5, 2.5], horn: 16.4, shaft: 10, torque: 1.08 } };
  P.servo = (kind = 'sg90') => {
    const s = P.SERVOS[String(kind).toLowerCase()] || fail('servo: kind is sg90 or mg996r'), [L, W, H] = s.body, cx = s.shaft - L / 2;
    return P.join(P.box(L, W, H).move(cx, 0, s.top - H), P.box(s.ears[0], W, s.ears[1]).move(cx, 0, 0), P.cyl(W * 0.42, s.horn - s.top - 2).move(0, 0, s.top), P.cyl(2.4, 2).move(0, 0, s.horn - 2));
  };
  // Materials and their density (g/cm3), named in P.part(name, shape, { material }); the measurements give each part's mass.
  P.MATERIALS = { pla: 1.24, petg: 1.27, abs: 1.04, asa: 1.07, tpu: 1.21, nylon: 1.01, pa12: 1.01, resin: 1.15, pom: 1.41, acrylic: 1.18, aluminum: 2.7, aluminium: 2.7, aluminum_6061: 2.7, steel: 7.85, stainless: 8, stainless_304: 8, brass: 8.5, copper: 8.96, plywood: 0.68, mdf: 0.75, wood: 0.6, carbon_fiber: 1.6, rubber: 1.1, glass: 2.5, plastic: 1.04, oak: 0.75, pine: 0.5, beech: 0.7, walnut: 0.65, iron: 7.2, cast_iron: 7.2, titanium: 4.5, zinc: 7.1, ceramic: 2.4, felt: 0.3, cork: 0.24, leather: 0.86, silicone: 1.1, polycarbonate: 1.2, pvc: 1.4 };
  // Shape tools. fillet rounds every outside edge by r, chamfer bevels them (both are the solid shrunk and grown again,
  // by a ball or a diamond; inside corners stay sharp). shell hollows a solid to a wall, open at 'top' or 'bottom' if
  // asked. mirror gives the mirror image across the plane through the origin square to x, y or z.
  P.fillet = (s, r) => shape('round', { r: pos(r, 'radius', 'fillet'), tool: 'ball' }, [s]);
  P.chamfer = (s, c) => shape('round', { r: pos(c, 'size', 'chamfer'), tool: 'diamond' }, [s]);
  // A wall too thick for the part (nothing would be left inside) is thinned to a third of its thinnest side, and said.
  P.shell = (s, wall, o = {}) => {
    let w = pos(wall, 'wall', 'shell');
    const b = boundsOf(s), thin = Math.min(...[0, 1, 2].map((k) => b.max[k] - b.min[k]));
    if (w * 2 >= thin - 0.2) { const took = Math.max(0.6, +(thin / 3).toFixed(1)); motion.assumed.push(`a ${w} mm wall leaves nothing inside a part whose thinnest side is ${+thin.toFixed(1)} mm, so its wall is ${took} mm`); w = took; }
    return shape('shell', { wall: w, open: o.open || '' }, [s]);
  };
  P.mirror = (s, axis = 'x') => { const k = 'xyz'.indexOf(String(axis).toLowerCase()); return k < 0 ? fail("mirror: axis is 'x', 'y' or 'z'") : shape('mirror', { k }, [s]); };
  // loft joins outlines at heights into one skin: P.loft([[P.circle(20), 0], [P.rect(30, 30), 40]]). sweep carries an
  // outline along a path of points ([[x, y, z], ...], or P.arc), square to it all the way.
  const resample = (pts, n) => {
    const ring = ccw(pts), len = [], N = ring.length;
    let total = 0;
    for (let i = 0; i < N; i++) { const a = ring[i], b = ring[(i + 1) % N]; len.push(total); total += Math.hypot(b[0] - a[0], b[1] - a[1]); }
    const cx = ring.reduce((s, p) => s + p[0], 0) / N, cy = ring.reduce((s, p) => s + p[1], 0) / N;
    let start = 0, best = -Infinity;
    ring.forEach(([x, y], i) => { const score = Math.cos(Math.atan2(y - cy, x - cx)) * Math.hypot(x - cx, y - cy); if (score > best) { best = score; start = i; } });
    const out = [];
    for (let k = 0; k < n; k++) {
      const d = (len[start] + (k / n) * total) % total;
      let i = len.findIndex((v, j) => j === N - 1 || len[j + 1] > d);
      const a = ring[i], b = ring[(i + 1) % N], seg = ((i + 1 < N ? len[i + 1] : total) - len[i]) || 1, f = (d - len[i]) / seg;
      out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
    }
    return out;
  };
  const outline = (pr, fn) => (pr && pr.profile) || fail(`${fn}: give an outline from P.rect, P.circle or P.poly`);
  P.loft = (levels) => {
    if (!Array.isArray(levels) || levels.length < 2) fail('loft: give at least two [outline, height] pairs, bottom first');
    const n = 64, rings = levels.map(([pr, z], i) => { num(z, `height ${i + 1}`, 'loft'); return resample(outline(pr, 'loft'), n).map(([x, y]) => [x, y, z]); });
    for (let i = 1; i < rings.length; i++) if (rings[i][0][2] <= rings[i - 1][0][2]) fail('loft: each height must be above the one before');
    return shape('rings', { rings });
  };
  P.arc = (r, from, to, o = {}) => { const n = o.n || Math.max(8, Math.ceil(Math.abs(to - from) / 6)); return Array.from({ length: n + 1 }, (_, i) => { const a = (from + ((to - from) * i) / n) * D2R; return [r * Math.cos(a), r * Math.sin(a), o.rise ? (o.rise * i) / n : 0]; }); };
  P.sweep = (pr, path) => {
    if (!Array.isArray(path) || path.length < 2) fail('sweep: give a path of at least two [x, y, z] points');
    const prof = resample(outline(pr, 'sweep'), 48), pts = Array.from(path, (p, i) => Array.from(p, (v, k) => num(v, `path point ${i + 1} ${'xyz'[k]}`, 'sweep')));
    const tan = pts.map((p, i) => unit3(sub3(pts[Math.min(i + 1, pts.length - 1)], pts[Math.max(i - 1, 0)])));
    let N = Math.abs(tan[0][2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    N = unit3(sub3(N, scale3(tan[0], dot3(N, tan[0]))));
    const rings = pts.map((p, i) => {
      if (i) N = unit3(sub3(N, scale3(tan[i], dot3(N, tan[i]))));
      const B = cross3(tan[i], N);
      return prof.map(([x, y]) => [p[0] + N[0] * x + B[0] * y, p[1] + N[1] * x + B[1] * y, p[2] + N[2] * x + B[2] * y]);
    });
    return shape('rings', { rings });
  };
  // Letters raised from z = 0, reading along +x from the origin, h tall and depth deep: join them to a part, or cut
  // them into it for engraved letters. A to Z, 0 to 9 and - . / : + and space.
  const FONT = { A: '0,0 0,4 2,6 4,4 4,0|0,3 4,3', B: '0,0 0,6 3,6 4,5 3,3 0,3|3,3 4,2 4,1 3,0 0,0', C: '4,1 3,0 1,0 0,1 0,5 1,6 3,6 4,5', D: '0,0 0,6 3,6 4,5 4,1 3,0 0,0', E: '4,0 0,0 0,6 4,6|0,3 3,3', F: '0,0 0,6 4,6|0,3 3,3', G: '4,5 3,6 1,6 0,5 0,1 1,0 3,0 4,1 4,3 2,3', H: '0,0 0,6|4,0 4,6|0,3 4,3', I: '1,0 3,0|2,0 2,6|1,6 3,6', J: '0,1 1,0 3,0 4,1 4,6', K: '0,0 0,6|4,6 0,2|1,3 4,0', L: '0,6 0,0 4,0', M: '0,0 0,6 2,3 4,6 4,0', N: '0,0 0,6 4,0 4,6', O: '1,0 0,1 0,5 1,6 3,6 4,5 4,1 3,0 1,0', P: '0,0 0,6 3,6 4,5 4,4 3,3 0,3', Q: '1,0 0,1 0,5 1,6 3,6 4,5 4,1 3,0 1,0|2,2 4,0', R: '0,0 0,6 3,6 4,5 4,4 3,3 0,3|2,3 4,0', S: '0,1 1,0 3,0 4,1 4,2 3,3 1,3 0,4 0,5 1,6 3,6 4,5', T: '0,6 4,6|2,6 2,0', U: '0,6 0,1 1,0 3,0 4,1 4,6', V: '0,6 2,0 4,6', W: '0,6 1,0 2,3 3,0 4,6', X: '0,0 4,6|0,6 4,0', Y: '0,6 2,3 4,6|2,3 2,0', Z: '0,6 4,6 0,0 4,0', 0: '1,0 0,1 0,5 1,6 3,6 4,5 4,1 3,0 1,0|0,1 4,5', 1: '1,5 2,6 2,0|1,0 3,0', 2: '0,5 1,6 3,6 4,5 4,4 0,0 4,0', 3: '0,5 1,6 3,6 4,5 4,4 3,3 4,2 4,1 3,0 1,0 0,1|2,3 3,3', 4: '3,0 3,6 0,2 4,2', 5: '4,6 0,6 0,3 3,3 4,2 4,1 3,0 0,0', 6: '4,5 3,6 1,6 0,5 0,1 1,0 3,0 4,1 4,2 3,3 0,3', 7: '0,6 4,6 1,0', 8: '1,3 0,4 0,5 1,6 3,6 4,5 4,4 3,3 1,3 0,2 0,1 1,0 3,0 4,1 4,2 3,3', 9: '0,1 1,0 3,0 4,1 4,5 3,6 1,6 0,5 0,4 1,3 4,3', '-': '1,3 3,3', '.': '2,0 2,0.4', '/': '0,0 4,6', ':': '2,1 2,1.4|2,4 2,4.4', '+': '0,3 4,3|2,1 2,5', ' ': '' };
  P.text = (words, h, depth, o = {}) => {
    const s = pos(h, 'height', 'text') / 6, w = o.stroke || Math.max(0.4, s * 0.9), segs = [];
    [...String(words).toUpperCase()].forEach((ch, i) => {
      const glyph = FONT[ch]; if (glyph === undefined) fail(`text: "${ch}" has no letter; A to Z, 0 to 9 and - . / : + are drawn`);
      for (const line of glyph.split('|').filter(Boolean)) {
        const p = line.split(' ').map((xy) => xy.split(',').map(Number)).map(([x, y]) => [(i * 6 + x) * s, y * s]);
        for (let k = 0; k + 1 < p.length; k++) segs.push([...p[k], ...p[k + 1]]);
        if (p.length === 1) segs.push([...p[0], ...p[0]]);
      }
    });
    return shape('text', { segs, w, h: pos(depth, 'depth', 'text') });
  };
  // A link (a bar with rounded ends) from point a to point b in the plane z (height t), with a hole of hole at each end
  // (0.4 of the width when not given, 0 for none); a and b are [x, y] or [x, y, z].
  P.link = (a, b, width, t, o = {}) => {
    const z = o.z ?? (a[2] || 0), hole = o.hole ?? width * 0.4, r = pos(width, 'width', 'link') / 2;
    const ends = [a, b].map((p) => P.cyl(r, pos(t, 'thickness', 'link')).move(p[0], p[1], z));
    const bar = P.hull(...ends);
    return hole ? P.cut(bar, ...[a, b].map((p) => P.cyl(hole / 2, t + 2).move(p[0], p[1], z - 1))) : bar;
  };
  // Where two circles meet (centre c0 radius r0, centre c1 radius r1, in the x-y plane): the point that closes a linkage
  // in the drawing. side +1 is left of the line from c0 to c1, -1 right.
  P.circleCross = (c0, r0, c1, r1, side = 1) => {
    const dx = c1[0] - c0[0], dy = c1[1] - c0[1], d = Math.hypot(dx, dy);
    if (d > r0 + r1 || d < Math.abs(r0 - r1) || d === 0) fail(`circleCross: circles ${r0} and ${r1} with centres ${+d.toFixed(2)} apart never meet: the linkage cannot close`);
    const a = (r0 * r0 - r1 * r1 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, r0 * r0 - a * a));
    return [c0[0] + (a * dx) / d - side * (h * dy) / d, c0[1] + (a * dy) / d + side * (h * dx) / d, c0[2] || 0];
  };
  P.spin = (pts, deg = 360) => (Array.isArray(pts) && pts.length >= 2 ? shape('spin', { pts, deg }) : fail('spin: give [[radius, z], ...] from bottom to top'));
  const many = (fn, list) => { const k = list.flat().filter(Boolean); if (k.length < (fn === 'cut' ? 2 : 1)) fail(`${fn}: give at least ${fn === 'cut' ? 'a shape and one to take away' : 'one shape'}`); return shape(fn, {}, k); };
  P.join = (...s) => many('join', s);
  P.cut = (...s) => many('cut', s);
  P.hull = (...s) => many('hull', s);
  P.place = (s, mine, on, theirs, o = {}) => {
    if (!on || typeof on !== 'object' || Array.isArray(on) || !on.kind) {
      const at = pointOf(mine), turn = pointOf(on);
      if (on === null || on === undefined) return s;
      if (at) return (turn ? s.turn(...turn) : s).move(...at);
      fail(`P.place(s, mine, on, theirs): on must be a part made with P; to put a shape at a point, use s.move(x, y, z)`);
    }
    const a = anchor(s, mine), b = anchor(on, theirs), g = o.gap || 0, sh = o.shift || [0, 0, 0];
    const n = String(theirs).toLowerCase(), dir = [0, 0, 0];
    for (const w of n.split(/[-+\s]+/)) { const k = WORDS[w]; if (k) dir[k[0]] = k[1]; }
    return s.move(b[0] - a[0] + dir[0] * g + sh[0], b[1] - a[1] + dir[1] * g + sh[1], b[2] - a[2] + dir[2] * g + sh[2]);
  };
  P.row = (s, n, step) => P.join(Array.from({ length: n }, (_, i) => s.move(step[0] * i, step[1] * i, step[2] * i)));
  P.grid = (s, nx, ny, dx, dy) => P.join(Array.from({ length: nx * ny }, (_, i) => s.move((i % nx - (nx - 1) / 2) * dx, (Math.floor(i / nx) - (ny - 1) / 2) * dy, 0)));
  P.ring = (s, n, r) => P.join(Array.from({ length: n }, (_, i) => { const a = i / n * 360; return s.turn(0, 0, a).move(r * Math.cos(a * D2R), r * Math.sin(a * D2R), 0); }));
  P.part = (name, s0, o = {}) => {
    // A part given as a shape's part is that part's shape; a part moves and turns like a shape, keeping its name.
    const s = s0 && !s0.kind && s0.shape && s0.shape.kind ? s0.shape : s0;
    if (!s || !s.kind) fail(`part "${name}": give a shape`);
    const material = o.material ? String(o.material).toLowerCase().replace(/[\s-]+/g, '_') : '';
    if (material && !P.MATERIALS[material] && !o.density) fail(`part "${name}": material ${o.material} is not known; there are ${Object.keys(P.MATERIALS).join(', ')}, or give density in g/cm3`);
    const made = { name: String(name), shape: s, tone: o.tone || '', colour: o.colour, material: material || 'pla', density: o.density || P.MATERIALS[material] || P.MATERIALS.pla };
    Object.defineProperties(made, {
      move: { value: (...v) => P.part(name, s.move(...v), o), enumerable: false },
      turn: { value: (...v) => P.part(name, s.turn(...v), o), enumerable: false },
      place: { value: (...v) => P.part(name, s.place(...v), o), enumerable: false }
    });
    return made;
  };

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
      case 'join': case 'marked': return s.kids.flatMap((k) => pieces(k, R2, t2));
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
  // Fillets, chamfers and shells are slow (a solid shrunk and grown again), so each is made once a job and kept,
  // under its own numbers, which every moved copy of it shares.
  const grown = new WeakMap(), grownPlain = new WeakMap();
  const grow = (s, plain) => {
    const { Manifold: Mf } = K, a = s.a, own = [];
    const hold = (m) => { own.push(m); return m; };
    try {
      if (s.kind === 'round') {
        const tool = hold(a.tool === 'ball' ? Mf.sphere(a.r, 16) : Mf.hull([[a.r, 0, 0], [-a.r, 0, 0], [0, a.r, 0], [0, -a.r, 0], [0, 0, a.r], [0, 0, -a.r]]));
        const inner = hold(toSolid(s.kids[0], I, [0, 0, 0], plain).minkowskiDifference(tool));
        if (inner.isEmpty()) fail(`${a.tool === 'ball' ? 'fillet' : 'chamfer'}: ${a.r} mm is more than half the part is thick`);
        return inner.minkowskiSum(tool);
      }
      const outer = toSolid(s.kids[0], I, [0, 0, 0], plain), ball = hold(Mf.sphere(a.wall, 12));
      let inner = hold(outer.minkowskiDifference(ball));
      if (inner.isEmpty()) { const bb = outer.boundingBox(), sz = [0, 1, 2].map((k) => +(bb.max[k] - bb.min[k]).toFixed(1)); fail(`shell: a wall of ${a.wall} mm leaves nothing inside a part ${sz.join(' × ')} mm; its thinnest side, ${Math.min(...sz)} mm, must be more than twice the wall: hollow a larger part, or give a wall under ${+(Math.min(...sz) / 2 - 0.1).toFixed(1)} mm`); }
      const open = String(a.open).toLowerCase(), dz = open === 'top' ? 1 : open === 'bottom' ? -1 : 0;
      if (dz) { const b = outer.boundingBox(), reach = b.max[2] - b.min[2]; inner = hold(Mf.union([inner, hold(Mf.hull([inner, hold(inner.translate([0, 0, dz * reach]))]))])); }
      return outer.subtract(inner);
    } finally { for (const m of own) { try { m.delete(); } catch { /* freed */ } } }
  };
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
      case 'mirror': return place(toSolid(s.kids[0], I, [0, 0, 0], plain).mirror([0, 1, 2].map((k) => (k === a.k ? 1 : 0))));
      case 'round': case 'shell': {
        const cache = plain ? grownPlain : grown;
        if (!cache.has(a)) cache.set(a, grow(s, plain));
        return place(cache.get(a).translate([0, 0, 0]));
      }
      case 'rings': {
        const n = a.rings[0].length, L = a.rings.length, vp = new Float32Array(n * L * 3 + 6), tv = [];
        a.rings.forEach((ring, i) => ring.forEach((p, k) => vp.set(p, (i * n + k) * 3)));
        const c0 = n * L, c1 = c0 + 1, mean = (ring) => [0, 1, 2].map((k) => ring.reduce((s, p) => s + p[k], 0) / n);
        vp.set(mean(a.rings[0]), c0 * 3); vp.set(mean(a.rings[L - 1]), c1 * 3);
        for (let i = 0; i + 1 < L; i++) for (let k = 0; k < n; k++) { const q = (k + 1) % n, A = i * n + k, B = i * n + q, C = (i + 1) * n + q, D = (i + 1) * n + k; tv.push(A, B, C, A, C, D); }
        for (let k = 0; k < n; k++) { const q = (k + 1) % n; tv.push(c0, q, k, c1, (L - 1) * n + k, (L - 1) * n + q); }
        const make = (tris) => { try { return keep(new Mf(new K.Mesh({ numProp: 3, vertProperties: vp, triVerts: new Uint32Array(tris) }))); } catch { return null; } };
        let m = make(tv);
        if (!m || m.status() !== 'NoError' || !(m.volume() > 0)) { const back = []; for (let i = 0; i < tv.length; i += 3) back.push(tv[i], tv[i + 2], tv[i + 1]); m = make(back); }
        if (!m || m.status() !== 'NoError' || !(m.volume() > 0)) fail('loft or sweep: the outlines twist into themselves; keep them simple and the path gentle');
        return place(m);
      }
      case 'mesh': {
        if (!a.solid) {
          // Corners shared between triangles are one vertex, as a closed solid needs.
          const at = new Map(), vp = [], tv = new Uint32Array(a.tri.length);
          for (let i = 0; i < a.tri.length; i++) { const v = a.tri[i], key = [0, 1, 2].map((k) => Math.round(a.pos[v * 3 + k] * 1e4)).join(','); let n = at.get(key); if (n === undefined) { n = vp.length / 3; at.set(key, n); vp.push(a.pos[v * 3], a.pos[v * 3 + 1], a.pos[v * 3 + 2]); } tv[i] = n; }
          let m = null;
          try { m = new Mf(new K.Mesh({ numProp: 3, vertProperties: new Float32Array(vp), triVerts: tv })); } catch { m = null; }
          if (!m || m.status() !== 'NoError' || !(m.volume() > 0)) fail('a ready-made part could not be made into a closed solid');
          try { const lean = m.simplify(0.05); if (lean.status() === 'NoError' && lean.volume() > 0.98 * m.volume()) m = lean; } catch { /* kept as it came */ }
          a.solid = m;
        }
        return place(a.solid.translate([0, 0, 0]));
      }
      case 'torus': { const n = seg(a.R + a.r); return place(keep(keep(K.CrossSection.circle(a.r, Math.max(16, Math.round(seg(a.r) / 2)))).translate([a.R, 0])).revolve(n)); }
      case 'marked': return toSolid(s.kids[0], R2, t2, plain);
      case 'text': return place(Mf.union(a.segs.map(([x1, y1, x2, y2]) => keep(Mf.hull([keep(Mf.cylinder(a.h, a.w / 2, a.w / 2, 10).translate([x1, y1, 0])), keep(Mf.cylinder(a.h, a.w / 2, a.w / 2, 10).translate([x2, y2, 0]))])))));
    }
    fail(`unknown shape ${s.kind}`);
  }
  const need = (fn) => K || fail(`${fn}: needs PartKit(S, { model: ModelKit(wasm) })`);
  P.measure = (part) => { need('measure'); try { const m = K.measure(toSolid(part.shape, I, [0, 0, 0])); return { name: part.name, ...m }; } finally { free(); } };
  // What was cut out of a part: every cut, by what it removed from the part it was cut from. Through on an axis it is a
  // hole (Ø for a cylinder); open on one face a pocket or blind hole, with its depth; open on none a hollow inside. A
  // cutter that removed nothing missed (a placement slip), and a cut that split the part says so.
  const cutsOf = (s, R = I, t = [0, 0, 0]) => {
    const R2 = mul(R, s.R), q = app(R, s.t), t2 = [q[0] + t[0], q[1] + t[1], q[2] + t[2]], out = [];
    if (s.kind === 'shell') out.push({ kind: 'hollowed', text: `hollowed to a ${s.a.wall} mm wall${s.a.open ? `, open at the ${s.a.open}` : ', closed'}` });
    if (s.kind === 'cut') {
      const base = toSolid(s.kids[0], I, [0, 0, 0], true), bb = base.boundingBox(), vol = base.volume(), pieces = base.decompose().length;
      let rest = base;
      for (const kid of s.kids.slice(1)) {
        const cutter = toSolid(kid, I, [0, 0, 0], true), both = keep(rest.intersect(cutter)), gone = both.isEmpty() ? 0 : both.volume();
        const what = kid.label || ({ cyl: 'a cylinder', box: 'a box', cone: 'a cone', tube: 'a tube', ball: 'a ball', twist: 'a thread', extrude: 'an outline', spin: 'a turned shape' }[kid.kind] || 'a shape');
        if (gone < 0.05 && kid.through) continue;
        if (gone < 0.05) { out.push({ kind: 'missed', text: `${what} cut nothing: it misses the part`, miss: true }); continue; }
        const b = both.boundingBox(), eps = 0.05, sides = [0, 1, 2].map((k) => [b.min[k] <= bb.min[k] + eps, b.max[k] >= bb.max[k] - eps]);
        const size = [0, 1, 2].map((k) => b.max[k] - b.min[k]), f = (v) => Math.round(v * 10) / 10;
        const along = sides.findIndex(([lo, hi]) => lo && hi) >= 0 ? sides.findIndex(([lo, hi]) => lo && hi) : [0, 1, 2].find((k) => sides[k][0] || sides[k][1]) ?? 2, [u, w] = [0, 1, 2].filter((m) => m !== along);
        const roundish = Math.abs(size[u] - size[w]) < 0.06 * Math.max(size[u], size[w]) && Math.abs(gone / (size[0] * size[1] * size[2]) - Math.PI / 4) < 0.08;
        const round = kid.kind === 'cyl' || kid.kind === 'twist' ? `Ø${f(2 * (kid.a.r || Math.max(...kid.a.pts.map(([x, y]) => Math.hypot(x, y)))))}` : roundish ? `Ø${f((size[u] + size[w]) / 2)}` : '';
        const forWhat = kid.label ? ` for ${kid.label}` : '';
        const open = sides.flatMap(([lo, hi], k) => [lo ? k * 2 : -1, hi ? k * 2 + 1 : -1]).filter((v) => v >= 0);
        const face = (code) => ['left', 'right', 'front', 'back', 'bottom', 'top'][code];
        if (gone > vol * 0.45) out.push({ kind: 'hollowed', text: `hollowed (${what} cut out${open.length ? `, open at the ${open.map(face).join(' and ')}` : ', closed inside'})` });
        else if (sides.some(([lo, hi]) => lo && hi)) { const k = sides.findIndex(([lo, hi]) => lo && hi); out.push({ kind: round ? 'hole' : 'opening', text: round ? `hole through (${round})${forWhat}` : `opening through ${size.filter((_, m) => m !== k).map(f).join(' × ')} mm${forWhat}`, key: round || size.map(f).join('x') }); }
        else if (open.length) { const k = Math.floor(open[0] / 2); out.push({ kind: round ? 'blind hole' : 'pocket', text: `${round ? `blind hole ${round}` : `pocket ${size.filter((_, m) => m !== k).map(f).join(' × ')} mm`}, ${f(size[k])} mm deep from the ${face(open[0])}${forWhat}`, key: round || size.map(f).join('x') }); }
        else out.push({ kind: 'cavity', text: `hollow inside ${size.map(f).join(' × ')} mm`, key: size.map(f).join('x') });
        rest = keep(rest.subtract(cutter));
      }
      const after = rest.decompose().length;
      if (after > pieces) out.push({ kind: 'split', text: `the cuts split it into ${after} pieces` });
      out.push(...cutsOf(s.kids[0], R2, t2));
      return out;
    }
    for (const k of s.kids) out.push(...cutsOf(k, R2, t2));
    return out;
  };
  // One line a part: the same cuts counted together.
  const cutLine = (list) => {
    const seen = new Map();
    for (const c of list) { const key = c.text; seen.set(key, (seen.get(key) || 0) + 1); }
    return [...seen].map(([text, n]) => (n > 1 ? `${n} × ${text}` : text)).join(', ');
  };
  P.cuts = (part) => { need('cuts'); try { return cutsOf(part.shape || part); } finally { free(); } };
  P.check = (parts) => {
    need('check');
    try {
      const solids = parts.map((p) => toSolid(p.shape, I, [0, 0, 0]));
      const each = parts.map((p, i) => { const m = K.measure(solids[i]), cut = cutsOf(p.shape); return { name: p.name, ...m, material: p.material, mass: +((m.volume * (p.density || 1.24)) / 1000).toFixed(1), cuts: cutLine(cut), missed: cut.filter((c) => c.miss).length, split: cut.some((c) => c.kind === 'split') }; });
      const pairs = [];
      for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
        const bi = solids[i].boundingBox(), bj = solids[j].boundingBox();
        const gap = Math.max(...[0, 1, 2].map((k) => Math.max(bj.min[k] - bi.max[k], bi.min[k] - bj.max[k])));
        if (gap > 2) continue;
        const both = keep(solids[i].intersect(solids[j])), vol = both.isEmpty() ? 0 : both.volume();
        pairs.push({ a: parts[i].name, b: parts[j].name, is: vol > 0.5 ? 'CROSSING' : gap <= 0.01 ? 'TOUCHING' : 'NEAR_GAP', overlap: +vol.toFixed(1), gap: +Math.max(gap, 0).toFixed(2) });
      }
      const linked = new Set(pairs.filter((p) => p.is !== 'NEAR_GAP').flatMap((p) => [p.a, p.b]));
      // A part held by a joint or a loop is held, even where the two leave a running gap.
      const here = new Set(parts.map((p) => p.name));
      for (const j of [...motion.joints, ...motion.loops.map((l) => ({ parent: l.a, child: l.b }))]) if (here.has(j.parent) && here.has(j.child)) { linked.add(j.parent); linked.add(j.child); }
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
      const list = [].concat(parts).map((p) => ({ name: p.name, colour: p.colour, marks: marksOf(p.shape), solid: toSolid(p.shape, I, [0, 0, 0], !!o.plain) }));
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

  // Motion. Parts are built where they stand at home (as drawn); a joint moves its child part, and every part fixed to
  // it or jointed beyond it, from there. A part that is the child of no joint stands still (the ground).
  //   P.hinge(name, parent, child, { at, axis, limits, home })   turns about the line through at along axis, degrees
  //   P.slide(name, parent, child, { at, axis, limits, home })   slides along axis, mm
  //   P.fix(child, parent)                                         moves with its parent
  //   P.gears(j1, j2, teeth1, teeth2, { inside })  P.belt(j1, j2, teeth1, teeth2)  P.screwDrive(turn, slide, lead)
  //   P.rackDrive(turn, slide, pitchRadius)  P.couple(j1, j2, ratio, offset)       one joint driven by another
  //   P.loop(name, a, b, { at, axis })           closes a loop: point at stays on both a and b (axis: a hinge pin)
  //   P.study(name, { joint: [from, to] }, { frames, loop })      a motion run through its positions
  //   P.touch(a, b, { depth })  P.probe(name, part, point)  P.target(label, metric, { min, max })  P.clearance (0.3 mm)
  const motion = { joints: [], couplings: [], loops: [], studies: [], touches: [], probes: [], targets: [], assumed: [] };
  const AXIS_WORDS = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1], '-x': [-1, 0, 0], '-y': [0, -1, 0], '-z': [0, 0, -1] };
  P.clearance = 0.3;
  const named = (x, what, fn) => (typeof x === 'string' && x ? x : x && typeof x.name === 'string' ? x.name : fail(`${fn}: ${what} must be a part or its name`));
  const vec = (v, what, fn, dflt) => (v === undefined || v === null ? dflt : Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && isFinite(n)) ? Array.from(v, Number) : fail(`${fn}: ${what} must be [x, y, z], got ${JSON.stringify(v)}`));
  const joint = (kind, name, parent, child, o = {}) => {
    const fn = kind === 'fix' ? 'fix' : kind;
    if (typeof name !== 'string' || !name) fail(`${fn}: give the joint a name first, such as P.${fn}('elbow', 'upper arm', 'forearm', { at: [0, 0, 100] })`);
    // The same fixing given twice is one fixing; any other joint given an existing name is numbered, and said.
    if (motion.joints.some((j) => j.name === name)) {
      const same = motion.joints.find((j) => j.name === name);
      if (kind === 'fix' && same.kind === 'fix' && same.child === named(child, 'the child', fn)) return name;
      let n = 2; while (motion.joints.some((j) => j.name === `${name} ${n}`)) n += 1;
      motion.assumed.push(`a second joint called "${name}" is named "${name} ${n}"`); name = `${name} ${n}`;
    }
    const axis = typeof o.axis === 'string' && AXIS_WORDS[o.axis.trim().toLowerCase()] ? AXIS_WORDS[o.axis.trim().toLowerCase()] : vec(o.axis, 'axis', fn, [0, 0, 1]);
    if (!Math.hypot(...axis)) fail(`${fn}: axis cannot be [0, 0, 0]`);
    const limits = o.limits === undefined || o.limits === null ? null : Array.isArray(o.limits) && o.limits.length === 2 ? [num(o.limits[0], 'limits[0]', fn), num(o.limits[1], 'limits[1]', fn)] : fail(`${fn}: limits are [lowest, highest]`);
    // Limits written high first ([0, -5]) are the same range: read low to high, and said.
    if (limits && limits[0] > limits[1]) { motion.assumed.push(`${name}: limits ${JSON.stringify(limits)} read as [${limits[1]}, ${limits[0]}]`); limits.reverse(); }
    if (limits && limits[0] === limits[1]) fail(`${fn}: limits must go from the lower to the higher, got ${JSON.stringify(limits)}`);
    // A point given as {x, y, z} is read; one that cannot be read (a word, a function not called) is worked out where
    // the two parts meet, and said.
    const readAt = (v) => { if (v === undefined || v === null) return null; const p = pointOf(v); if (p) return p; if (v && typeof v === 'object' && ['x', 'y', 'z'].every((k) => typeof v[k] === 'number')) return [v.x, v.y, v.z]; motion.assumed.push(`${name}: its at (${typeof v === 'function' ? 'a function, not a point' : JSON.stringify(v)}) is not a point, so it is worked out where its parts meet`); return null; };
    const at = readAt(o.at);
    motion.joints.push({ name, kind, parent: named(parent, 'the parent', fn), child: named(child, 'the child', fn), at: at || [0, 0, 0], axis: unit3(axis), limits, home: o.home === undefined ? 0 : num(o.home, 'home', fn), guessAt: !at && kind !== 'fix', guessAxis: (o.axis === undefined || o.axis === null) && kind !== 'fix' });
    return name;
  };
  P.hinge = (name, parent, child, o) => joint('hinge', name, parent, child, o);
  P.slide = (name, parent, child, o) => joint('slide', name, parent, child, o);
  P.fix = (child, parent) => joint('fix', `fix ${named(child, 'the child', 'fix')}`, parent, child, {});
  const couple = (kind, driver, driven, ratio, offset = 0) => {
    for (const [j, what] of [[driver, 'the driving joint'], [driven, 'the driven joint']]) if (typeof j !== 'string') fail(`${kind}: ${what} is a joint's name, from P.hinge or P.slide`);
    motion.couplings.push({ kind, driver, driven, ratio: num(ratio, 'ratio', kind), offset: num(offset, 'offset', kind) });
  };
  P.couple = (driver, driven, ratio = 1, offset = 0) => couple('couple', driver, driven, ratio, offset);
  P.gears = (driver, driven, t1, t2, o = {}) => couple('gears', driver, driven, ((o.inside ? 1 : -1) * pos(t1, 'teeth1', 'gears')) / pos(t2, 'teeth2', 'gears'));
  P.belt = (driver, driven, t1, t2) => couple('belt', driver, driven, pos(t1, 'teeth1', 'belt') / pos(t2, 'teeth2', 'belt'));
  P.screwDrive = (turn, slide, lead) => couple('screw', turn, slide, num(lead, 'lead', 'screwDrive') / 360);
  P.rackDrive = (turn, slide, r) => couple('rack', turn, slide, (Math.PI * num(r, 'pitch radius', 'rackDrive')) / 180);
  P.loop = (name, a, b, o = {}) => { motion.loops.push({ name: String(name), a: named(a, 'the first part', 'loop'), b: named(b, 'the second part', 'loop'), at: vec(o.at, 'at', 'loop') || fail('loop: give at, the point both parts hold'), axis: o.axis ? unit3(vec(o.axis, 'axis', 'loop')) : null }); return name; };
  P.study = (name, drive, o = {}) => {
    if (!drive || typeof drive !== 'object' || Array.isArray(drive) || !Object.keys(drive).length) fail("study: give the joints it drives, such as P.study('open', { lid: [0, 110] })");
    for (const [j, v] of Object.entries(drive)) if (!(typeof v === 'number' || (Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number')))) fail(`study: ${j} must be [from, to] or one value, got ${JSON.stringify(v)}`);
    const frames = Math.round(o.frames || 36);
    if (frames < 2 || frames > 120) fail('study: frames must be 2 to 120');
    motion.studies.push({ name: String(name), drive, frames, loop: o.loop === 'pingpong' ? 'pingpong' : 'once' });
  };
  P.touch = (a, b, o = {}) => { motion.touches.push({ a: named(a, 'the first part', 'touch'), b: named(b, 'the second part', 'touch'), depth: o.depth === null ? null : o.depth ?? 0.1 }); };
  P.probe = (name, part, point) => { motion.probes.push({ name: String(name), part: named(part, 'the part', 'probe'), point: vec(point, 'point', 'probe') || fail('probe: give the point') }); };
  P.target = (label, metric, o = {}) => { if (o.min === undefined && o.max === undefined) fail('target: give min, max or both'); motion.targets.push({ label: String(label), metric: String(metric), min: o.min, max: o.max }); };
  P.motionGiven = () => motion.joints.length > 0 || motion.loops.length > 0;

  // Rigid moves as { R, t }; a hinge turns about its line by the change from home, a slide moves along its axis.
  const ID = { R: I, t: [0, 0, 0] };
  const then = (A, B) => ({ R: mul(A.R, B.R), t: (() => { const q = app(A.R, B.t); return [q[0] + A.t[0], q[1] + A.t[1], q[2] + A.t[2]]; })() });
  const turnAbout = (axis, deg, at) => {
    const th = deg * D2R, c = Math.cos(th), s = Math.sin(th), C = 1 - c, [x, y, z] = axis;
    const R = [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C];
    const q = app(R, at);
    return { R, t: [at[0] - q[0], at[1] - q[1], at[2] - q[2]] };
  };
  const moveOf = (j, q) => (j.kind === 'hinge' ? turnAbout(j.axis, q - j.home, j.at) : j.kind === 'slide' ? { R: I, t: scale3(j.axis, q - j.home) } : ID);
  const onPoint = (T, p) => { const q = app(T.R, p); return [q[0] + T.t[0], q[1] + T.t[1], q[2] + T.t[2]]; };
  const near = (word, list) => { const w = String(word).toLowerCase(); const hit = list.find((n) => n.toLowerCase().includes(w) || w.includes(n.toLowerCase())); return hit ? ` (did you mean "${hit}"?)` : ` (the parts are ${list.map((n) => `"${n}"`).join(', ')})`; };

  // Runs every study: drives its joints over its positions, closes the loops, and checks at each position every pair of
  // parts that move against each other: an overlap deeper than allowed is a collision, a gap under P.clearance is tight.
  P.moveThrough = (parts, opts = {}) => {
    need('moveThrough');
    const names = parts.map((p) => p.name), has = new Set(names), joints = motion.joints, byName = new Map(joints.map((j) => [j.name, j]));
    const problems = [];
    for (const j of joints) for (const side of ['parent', 'child']) if (!has.has(j[side])) problems.push(`joint "${j.name}": there is no part "${j[side]}"${near(j[side], names)}`);
    for (const l of motion.loops) for (const side of ['a', 'b']) if (!has.has(l[side])) problems.push(`loop "${l.name}": there is no part "${l[side]}"${near(l[side], names)}`);
    for (const t of [...motion.touches, ...motion.probes]) for (const one of [t.a, t.b, t.part].filter(Boolean)) if (!has.has(one)) problems.push(`there is no part "${one}"${near(one, names)}`);
    const childOf = new Map();
    // A part fixed to a second part as well as hanging from a joint: the extra fixing is left out and said.
    for (const j of [...joints]) { const first = joints.find((x) => x !== j && x.child === j.child); if (first && (j.kind === 'fix' || first.kind === 'fix') && joints.indexOf(first) < joints.indexOf(j)) { const drop = j.kind === 'fix' ? j : first; joints.splice(joints.indexOf(drop), 1); motion.assumed.push(`${drop.child} was also fixed to ${drop.parent}; it hangs from ${(drop === j ? first : j).parent} already, so that fixing was left out`); } }
    for (const j of joints) {
      if (j.parent === j.child) problems.push(`joint "${j.name}" joins "${j.child}" to itself`);
      if (childOf.has(j.child)) problems.push(`"${j.child}" is the child of two joints, "${childOf.get(j.child).name}" and "${j.name}": a part hangs from one joint; close a loop with P.loop instead`);
      else childOf.set(j.child, j);
    }
    const driven = new Map();
    for (const c of motion.couplings) {
      for (const n of [c.driver, c.driven]) if (!byName.has(n) || byName.get(n).kind === 'fix') problems.push(`P.${c.kind === 'couple' ? 'couple' : c.kind === 'screw' ? 'screwDrive' : c.kind === 'rack' ? 'rackDrive' : c.kind}: there is no hinge or slide called "${n}"${byName.size ? ` (the joints are ${[...byName.keys()].filter((k) => byName.get(k).kind !== 'fix').map((k) => `"${k}"`).join(', ')})` : ''}`);
      if (driven.has(c.driven)) problems.push(`"${c.driven}" is driven by two couplings`);
      driven.set(c.driven, c);
      if (['screw', 'rack'].includes(c.kind) && byName.get(c.driven)?.kind === 'hinge') problems.push(`P.${c.kind}Drive: "${c.driven}" must be a slide`);
    }
    // Joints that go round in a circle through a fixed joint: that fixed joint only holds parts already held, so it is
    // left out and said; a circle of moving joints still needs P.loop.
    for (let round = 0; round < 8; round++) {
      let cut = null;
      for (const n of names) { const seen = new Set([n]), path = []; let at = childOf.get(n); while (at) { path.push(at); if (seen.has(at.parent)) { cut = path.find((j) => j.kind === 'fix'); break; } seen.add(at.parent); at = childOf.get(at.parent); } if (cut) break; }
      if (!cut) break;
      motion.joints.splice(motion.joints.indexOf(cut), 1); childOf.delete(cut.child);
      motion.assumed.push(`${cut.child} fixed to ${cut.parent} made the joints go round in a circle, so that fixing was left out (${cut.child} is held already)`);
    }
    // A circle of moving joints with no loop meant (a fork hung on the plate and the plate hung on the fork): the part made
    // first in the circle (the base, usually) stays put, so the joint hanging it is left out, and said.
    if (!motion.loops.length) for (let round = 0; round < 8; round++) {
      let circle = null;
      for (const n of names) { const seen = [n], path = []; let at = childOf.get(n); while (at) { path.push(at); if (seen.includes(at.parent)) { circle = path; break; } seen.push(at.parent); at = childOf.get(at.parent); } if (circle) break; }
      if (!circle) break;
      const root = names.find((n) => circle.some((j) => j.child === n));
      const drop = circle.find((j) => j.child === root);
      if (!drop) break;
      motion.joints.splice(motion.joints.indexOf(drop), 1); childOf.delete(drop.child);
      motion.assumed.push(`${drop.name} hung ${drop.child} from ${drop.parent}, which made the joints go round in a circle; ${drop.child} was made first, so it stays put and that joint was left out`);
    }
    for (const n of names) { const seen = new Set([n]); let at = childOf.get(n); while (at) { if (seen.has(at.parent)) { problems.push(`the joints go round in a circle at "${n}": close loops with P.loop`); break; } seen.add(at.parent); at = childOf.get(at.parent); } }
    for (const s of motion.studies) for (const j of Object.keys(s.drive)) { if (!byName.has(j) || byName.get(j).kind === 'fix') problems.push(`study "${s.name}": there is no hinge or slide called "${j}"`); else if (driven.has(j)) problems.push(`study "${s.name}" drives "${j}", which "${driven.get(j).driver}" already drives: drive "${driven.get(j).driver}" instead`); }
    if (problems.length) return { ok: false, problems };
    const boxOf = new Map(parts.map((p) => [p.name, boundsOf(p.shape)]));
    const where = (v) => `(${v.map((x) => +x.toFixed(1)).join(', ')})`;
    for (const j of joints) {
      if (!j.guessAt && !j.guessAxis) continue;
      const a = boxOf.get(j.parent), b = boxOf.get(j.child);
      const lo = [0, 1, 2].map((k) => Math.max(a.min[k], b.min[k])), hi = [0, 1, 2].map((k) => Math.min(a.max[k], b.max[k]));
      const meet = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2), span = [0, 1, 2].map((k) => Math.max(0, hi[k] - lo[k]));
      if (j.guessAxis) {
        const size = [0, 1, 2].map((k) => b.max[k] - b.min[k]), pairs = [[0, 1, 2], [0, 2, 1], [1, 2, 0]];
        const round = pairs.find(([u, v]) => Math.abs(size[u] - size[v]) < 0.04 * Math.max(size[u], size[v]) && size[u] > size[pairs.find((q) => q[0] === u && q[1] === v)[2]] * 0.6);
        const parentSize = [0, 1, 2].map((k) => a.max[k] - a.min[k]);
        const flat = span.findIndex((v) => v < 0.05);
        const k = j.kind === 'slide' ? parentSize.indexOf(Math.max(...parentSize)) : round ? round[2] : flat >= 0 ? flat : span.indexOf(Math.max(...span));
        j.axis = [0, 0, 0]; j.axis[k] = 1;
      }
      if (j.guessAt) j.at = meet;
      motion.assumed.push(`${j.name} ${j.kind === 'slide' ? 'slides along' : 'turns about'} ${'xyz'[j.axis.findIndex((v) => Math.abs(v) > 0.9)] || 'its axis'}${j.kind === 'slide' ? '' : ` through ${where(j.at)}`}, where ${j.child} meets ${j.parent}; give ${[j.guessAt && 'origin', j.guessAxis && 'axis'].filter(Boolean).join(' and ')} to change it`);
      j.guessAt = false; j.guessAxis = false;
    }

    const memo = new Map();
    const poseOf = (q) => {
      memo.clear();
      const T = (n) => { if (memo.has(n)) return memo.get(n); const j = childOf.get(n); const v = j ? then(T(j.parent), moveOf(j, q[j.name] ?? j.home)) : ID; memo.set(n, v); return v; };
      return new Map(names.map((n) => [n, T(n)]));
    };
    const follow = (q) => { for (let k = 0; k <= motion.couplings.length; k++) for (const c of motion.couplings) { const a = byName.get(c.driver), b = byName.get(c.driven); q[c.driven] = b.home + c.ratio * ((q[c.driver] ?? a.home) - a.home) + c.offset; } return q; };
    const chain = (n) => { const out = []; let j = childOf.get(n); while (j) { out.push(j.name); j = childOf.get(j.parent); } return out; };
    const loopJoints = new Set(motion.loops.flatMap((l) => [...chain(l.a), ...chain(l.b)]).filter((n) => byName.get(n).kind !== 'fix'));
    const residual = (q) => {
      const T = poseOf(follow(q)), r = [];
      for (const l of motion.loops) {
        const pa = onPoint(T.get(l.a), l.at), pb = onPoint(T.get(l.b), l.at);
        r.push(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
        if (l.axis) { const c = cross3(app(T.get(l.a).R, l.axis), app(T.get(l.b).R, l.axis)); r.push(c[0] * 50, c[1] * 50, c[2] * 50); }
      }
      return r;
    };
    const norm = (r) => Math.hypot(...r);
    // Levenberg-Marquardt over the loop's joints not driven, starting from the last position, so a linkage keeps its branch.
    const solve = (q, free) => {
      if (!free.length || !motion.loops.length) return norm(residual(q));
      let r = residual(q), err = norm(r), lambda = 1e-3;
      for (let it = 0; it < 60 && err > 1e-6; it++) {
        const Jc = free.map((f) => { const q2 = { ...q, [f]: q[f] + 1e-4 }; return residual(q2).map((v, i) => (v - r[i]) / 1e-4); });
        const n = free.length, A = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, k) => Jc[i].reduce((s, v, m) => s + v * Jc[k][m], 0))), g = Jc.map((col) => col.reduce((s, v, m) => s + v * r[m], 0));
        let better = false;
        for (let tries = 0; tries < 8 && !better; tries++) {
          const M = A.map((row, i) => row.map((v, k) => v + (i === k ? lambda * (1 + v) : 0))), b = g.map((v) => -v);
          for (let i = 0; i < n; i++) { let p = i; for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k; [M[i], M[p]] = [M[p], M[i]]; [b[i], b[p]] = [b[p], b[i]]; const d = M[i][i] || 1e-12; for (let k = i + 1; k < n; k++) { const f = M[k][i] / d; for (let m = i; m < n; m++) M[k][m] -= f * M[i][m]; b[k] -= f * b[i]; } }
          const dx = Array(n).fill(0); for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let k = i + 1; k < n; k++) s -= M[i][k] * dx[k]; dx[i] = s / (M[i][i] || 1e-12); }
          const q2 = { ...q }; free.forEach((f, i) => { q2[f] += dx[i]; });
          const r2 = residual(q2), e2 = norm(r2);
          if (e2 < err) { Object.assign(q, q2); r = r2; err = e2; lambda = Math.max(1e-7, lambda / 3); better = true; } else lambda *= 4;
        }
        if (!better) break;
      }
      return err;
    };

    // The studies to run: those given, or one for each joint that can move on its own (its limits, a whole turn for a
    // hinge without them; a slide without limits is left), and one for each loop, driven at its first hinge.
    let studies = motion.studies;
    const defaults = !studies.length;
    if (defaults) {
      studies = [];
      const loopDriven = new Set();
      for (const l of motion.loops) { const j = [...chain(l.a), ...chain(l.b)].map((n) => byName.get(n)).filter((x) => x.kind === 'hinge' && !driven.has(x.name) && !loopDriven.has(x.name)).sort((x, y) => (childOf.has(x.parent) ? 1 : 0) - (childOf.has(y.parent) ? 1 : 0))[0]; if (j) { loopDriven.add(j.name); studies.push({ name: `turn ${j.name}`, drive: { [j.name]: j.limits || [j.home, j.home + 360] }, frames: 36, loop: 'once' }); } }
      for (const j of joints) {
        if (j.kind === 'fix' || driven.has(j.name) || loopJoints.has(j.name)) continue;
        if (j.limits) studies.push({ name: `move ${j.name}`, drive: { [j.name]: j.limits }, frames: 24, loop: 'once' });
        else if (j.kind === 'hinge') studies.push({ name: `turn ${j.name}`, drive: { [j.name]: [j.home, j.home + 360] }, frames: 24, loop: 'once' });
      }
    }

    // Which pairs are checked and how: parts of one rigid body never; the two parts a joint or loop names, and parts
    // that touch at home across a joint, only for passing into each other; gears a coupling meshes, and pairs given
    // P.touch, up to their depth; every other pair must also keep P.clearance.
    const bodyOf = new Map();
    const root = (n) => { let at = n; while (childOf.get(at)?.kind === 'fix') at = childOf.get(at).parent; return childOf.has(at) ? at : '(ground)'; };
    for (const n of names) bodyOf.set(n, root(n));
    const key = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
    const carried = new Set([...joints.filter((j) => j.kind !== 'fix').map((j) => key(j.parent, j.child)), ...motion.loops.map((l) => key(l.a, l.b))]);
    const linkedBodies = new Set([...joints.filter((j) => j.kind !== 'fix').map((j) => key(bodyOf.get(j.parent), bodyOf.get(j.child))), ...motion.loops.map((l) => key(bodyOf.get(l.a), bodyOf.get(l.b)))]);
    const allowed = new Map();
    for (const c of motion.couplings) if (['gears', 'rack', 'screw'].includes(c.kind)) allowed.set(key(byName.get(c.driver).child, byName.get(c.driven).child), 0.25);
    for (const t of motion.touches) allowed.set(key(t.a, t.b), t.depth);
    const clear = num(P.clearance, 'P.clearance', 'moveThrough'), tol = 0.5;
    const listed = () => ({ joints: joints.map((j) => ({ name: j.name, kind: j.kind, parent: j.parent, child: j.child, at: j.at, axis: j.axis.map((v) => +v.toFixed(3)), home: j.home, limits: j.limits })), couplings: motion.couplings.map((c) => ({ ...c })), clearance: clear });
    if (!studies.length) return { ok: true, studies: [], issues: motion.assumed.map((text) => ({ code: 'assumed', fault: false, text: `Assumed: ${text}.` })), targets: [], ...listed() };

    try {
      const home = parts.map((p) => toSolid(p.shape, I, [0, 0, 0]));
      const boxes = home.map((m) => m.boundingBox());
      const idx = new Map(names.map((n, i) => [n, i]));
      const pairs = [];
      for (let i = 0; i < names.length; i++) for (let k = i + 1; k < names.length; k++) {
        if (bodyOf.get(names[i]) === bodyOf.get(names[k])) continue;
        const kk = key(names[i], names[k]);
        if (allowed.has(kk) && allowed.get(kk) === null) continue;
        pairs.push({ i, k, key: kk, how: allowed.has(kk) ? 'allowed' : carried.has(kk) ? 'carried' : 'clear' });
      }
      // A pair touching at home across a joint is carried (a pin in its hole, a wheel on its axle).
      for (const pr of pairs) if (pr.how === 'clear' && linkedBodies.has(key(bodyOf.get(names[pr.i]), bodyOf.get(names[pr.k])))) {
        const g = home[pr.i].minGap(home[pr.k], clear + 0.01);
        if (g <= clear) pr.how = 'carried';
      }
      // A joint must sit on its parts: a loop's point within 5 mm of both parts, a hinge's line through or near both.
      const lo = [0, 1, 2].map((m) => Math.min(...boxes.map((b) => b.min[m]))), hi = [0, 1, 2].map((m) => Math.max(...boxes.map((b) => b.max[m])));
      const reach = Math.hypot(...sub3(hi, lo)) + 10, offPart = [];
      const dot = (p) => keep(K.Manifold.sphere(0.05, 6).translate(p));
      const line = (j) => { const c = keep(K.Manifold.cylinder(2 * reach, 0.05, 0.05, 6).translate([0, 0, -reach])), z = [0, 0, 1], ax = j.axis, v = cross3(z, ax), s = Math.hypot(...v), c0 = dot3(z, ax); const R = s < 1e-9 ? (c0 > 0 ? I : [1, 0, 0, 0, -1, 0, 0, 0, -1]) : turnAbout(unit3(v), Math.atan2(s, c0) / D2R, [0, 0, 0]).R; return keep(c.transform(mat4(R, j.at))); };
      // A part around the line (a ring, an eye with a large bore) holds it too: the line's point is inside the hull of
      // the part's shadow seen along the line.
      const around = (j, at) => {
        const z = [0, 0, 1], v = cross3(j.axis, z), sn = Math.hypot(...v), R = sn < 1e-9 ? (dot3(z, j.axis) > 0 ? I : [1, 0, 0, 0, -1, 0, 0, 0, -1]) : turnAbout(unit3(v), Math.atan2(sn, dot3(j.axis, z)) / D2R, [0, 0, 0]).R;
        const m = keep(keep(home[at].translate(j.at.map((x) => -x))).transform(mat4(R, [0, 0, 0]))), cs = m.project(), h = cs.hull(), polys = h.toPolygons();
        cs.delete(); h.delete();
        return polys.some((poly) => { let c = false; for (let a = 0, b = poly.length - 1; a < poly.length; b = a++) { const [xa, ya] = poly[a], [xb, yb] = poly[b]; if ((ya > 0) !== (yb > 0) && 0 < ((xb - xa) * (0 - ya)) / (yb - ya) + xa) c = !c; } return c; });
      };
      const off = (j, n) => { const at = idx.get(n); if (!j.axis) return home[at].minGap(dot(j.at), 5.01) > 5; return home[at].minGap(line(j), 5.01) > 5 && !around(j, at); };
      const where = (j) => `[${j.at.map((v) => +v.toFixed(2)).join(', ')}]`;
      for (const l of motion.loops) for (const n of [l.a, l.b]) if (off(l, n)) offPart.push({ fault: true, text: `loop "${l.name}": ${l.axis ? `its pin's line through ${where(l)} passes` : `its point ${where(l)} is`} more than 5 mm from ${n}. It must be where the two parts really join (the pin's centre); work it out with P.circleCross, and build both parts to meet there.` });
      for (const j of joints) if (j.kind === 'hinge') for (const n of [j.parent, j.child]) if (off(j, n)) offPart.push({ fault: false, text: `hinge "${j.name}": its line through ${where(j)} passes more than 5 mm from ${n}. A hinge turns about a pin through both parts: check at and axis.` });
      const boxAt = (b, T) => { const lo = [1e18, 1e18, 1e18], hi = [-1e18, -1e18, -1e18]; for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) { const p = onPoint(T, [x, y, z]); for (let m = 0; m < 3; m++) { lo[m] = Math.min(lo[m], p[m]); hi[m] = Math.max(hi[m], p[m]); } } return { lo, hi }; };
      const rel = (A, B) => { const inv = { R: [A.R[0], A.R[3], A.R[6], A.R[1], A.R[4], A.R[7], A.R[2], A.R[5], A.R[8]] }; inv.t = scale3(app(inv.R, A.t), -1); const T = then(inv, B); return [...T.R, ...T.t].map((v) => Math.round(v * 1e4)).join(','); };
      const cache = new Map();
      const out = { ok: true, studies: [], issues: [...motion.assumed.map((text) => ({ code: 'assumed', fault: false, text: `Assumed: ${text}.` })), ...offPart.map((o) => ({ code: 'off_part', ...o }))], first: null, tight: null };
      const r3 = (v) => +v.toFixed(3);
      for (const st of studies) {
        const sweep = Object.entries(st.drive).map(([j, v]) => [j, Array.isArray(v) ? v : [v, v]]);
        const q = {};
        for (const j of joints) if (j.kind !== 'fix') q[j.name] = j.home;
        const free = [...loopJoints].filter((n) => !(n in st.drive) && !driven.has(n));
        const S = { name: st.name, drive: Object.fromEntries(sweep), frames: [], hits: [], loopOpen: null, limits: null, tight: null, probes: Object.fromEntries(motion.probes.map((p) => [p.name, []])), turns: Object.fromEntries(names.map((n) => [n, []])) };
        const N = st.frames;
        for (let f = 0; f < N; f++) {
          const u = st.loop === 'pingpong' ? 1 - Math.abs((2 * f) / N - 1) : N === 1 ? 0 : f / (N - 1);
          for (const [j, [a, b]] of sweep) q[j] = a + (b - a) * u;
          const err = solve(q, free);
          follow(q);
          const values = Object.fromEntries(Object.entries(q).map(([j, v]) => [j, r3(v)]));
          const drives = Object.fromEntries(sweep.map(([j]) => [j, r3(q[j])]));
          S.frames.push(values);
          if (err > 0.05 && !S.loopOpen) S.loopOpen = { frame: f, drives, gap: +err.toFixed(2) };
          for (const j of joints) if (j.limits && !(j.name in st.drive) && (q[j.name] < j.limits[0] - 1e-6 || q[j.name] > j.limits[1] + 1e-6) && !S.limits) S.limits = { joint: j.name, value: r3(q[j.name]), limits: j.limits, frame: f, drives };
          const T = poseOf(q);
          for (const p of motion.probes) S.probes[p.name].push(onPoint(T.get(p.part), p.point));
          for (const n of names) { const R = T.get(n).R; S.turns[n].push(Math.acos(Math.max(-1, Math.min(1, (R[0] + R[4] + R[8] - 1) / 2))) / D2R); }
          if (err > 0.05) continue;
          for (const pr of pairs) {
            const A = T.get(names[pr.i]), B = T.get(names[pr.k]);
            const ba = boxAt(boxes[pr.i], A), bb = boxAt(boxes[pr.k], B);
            const apart = Math.max(...[0, 1, 2].map((m) => Math.max(bb.lo[m] - ba.hi[m], ba.lo[m] - bb.hi[m])));
            if (apart > clear) continue;
            const ck = `${pr.key}|${rel(A, B)}`;
            let seen = cache.get(ck);
            if (!seen) {
              const ma = keep(home[pr.i].transform(mat4(A.R, A.t))), mb = keep(home[pr.k].transform(mat4(B.R, B.t)));
              const both = keep(ma.intersect(mb)), vol = both.isEmpty() ? 0 : both.volume();
              const depth = vol > 0 ? (2 * vol) / Math.max(1e-9, both.surfaceArea()) : 0;
              const b = vol > 0 ? both.boundingBox() : null;
              const gap = vol > tol || pr.how !== 'clear' ? 0 : ma.minGap(mb, clear + 0.01);
              seen = { vol, depth, gap, at: b ? b.min.map((v, m) => r3((v + b.max[m]) / 2)) : null };
              cache.set(ck, seen);
              for (const m of [ma, mb, both]) { try { m.delete(); } catch { /* freed */ } }
              made = made.filter((m) => m !== ma && m !== mb && m !== both);
            }
            const limit = pr.how === 'allowed' ? allowed.get(pr.key) : 0;
            const hit = seen.vol > tol && (pr.how !== 'allowed' || seen.depth > limit);
            if (hit) {
              const h = { study: st.name, frame: f, drives, a: names[pr.i], b: names[pr.k], depth: +seen.depth.toFixed(2), volume: +seen.vol.toFixed(1), at: seen.at };
              const prev = S.hits.find((x) => x.a === h.a && x.b === h.b);
              if (!prev) S.hits.push(h); else if (h.depth > prev.depth) Object.assign(prev, { worst: h.depth });
              if (!out.first) out.first = h;
            } else if (pr.how === 'clear' && seen.vol <= tol && seen.gap < clear - 1e-6) {
              if (!S.tight || seen.gap < S.tight.gap) S.tight = { frame: f, drives, a: names[pr.i], b: names[pr.k], gap: +seen.gap.toFixed(2) };
            }
          }
        }
        const ranges = {};
        for (const j of Object.keys(S.frames[0] || {})) { const v = S.frames.map((x) => x[j]); ranges[j] = [Math.min(...v), Math.max(...v)]; }
        S.ranges = ranges;
        out.studies.push(S);
      }
      // Running room: where a part moves in or against the part it is joined to (a shaft in its bearing, a piston in its
      // block, a wheel on its pin, a fork under its plate), the space the smaller one sweeps through, relative to the
      // larger, is given back to be cut out of the larger. The bore, the cylinder and the clearance come from the motion.
      if (opts.cuts) {
        out.cuts = [];
        const volOf = new Map(names.map((n, i) => [n, home[i].volume()])), done = new Set();
        const movedPairs = new Set();
        // A part hinged straight onto the part it hits (a rod on its crank pin catching the crank's web) only needs moving
        // along its hinge, beside what it hits: it is moved by the depth they share along that axis, and said.
        out.shifts = [];
        const posed = (n, T) => { const sp = parts[idx.get(n)].shape, A = T.get(n), at = app(A.R, sp.t); return keep(toSolid(moved(sp, A.R, [at[0] + A.t[0] - sp.t[0], at[1] + A.t[1] - sp.t[1], at[2] + A.t[2] - sp.t[2]]), I, [0, 0, 0])); };
        const shifted = new Set();
        for (const S of out.studies) for (const h of S.hits) {
          // What it turns on, or what that is fixed to (a rod on a crank pin, the pin on the crankshaft).
          const up = (n) => { const x = childOf.get(n); if (!x) return []; const out = [x.parent]; let y = childOf.get(x.parent); while (y && y.kind === 'fix' && out.length < 4) { out.push(y.parent); y = childOf.get(y.parent); } return out; };
          const hingeOf = (n) => { const x = childOf.get(n); return x && x.kind === 'hinge' ? x : null; };
          const j = [h.a, h.b].map((n) => (hingeOf(n) && up(n).includes(n === h.a ? h.b : h.a) ? hingeOf(n) : null)).find(Boolean);
          if (!j || shifted.has(j.child)) continue;
          try {
            const T = poseOf({ ...S.frames[h.frame] }), both = keep(posed(h.a, T).intersect(posed(h.b, T)));
            if (both.isEmpty()) continue;
            const ax = app(T.get(j.child).R, j.axis), bb = both.boundingBox(), cb = posed(j.child, T).boundingBox();
            const span = (b) => { const ends = [0, 1].flatMap((i) => [0, 1].flatMap((k) => [0, 1].map((m) => (i ? b.max[0] : b.min[0]) * ax[0] + (k ? b.max[1] : b.min[1]) * ax[1] + (m ? b.max[2] : b.min[2]) * ax[2]))); return [Math.min(...ends), Math.max(...ends)]; };
            const [lo, hi] = span(bb), [clo, chi] = span(cb);
            const other = j.child === h.a ? h.b : h.a, grow = ax.map((v) => Math.abs(v) * 30);
            const around = keep(toSolid(P.box(bb.max[0] - bb.min[0] + 2 * grow[0], bb.max[1] - bb.min[1] + 2 * grow[1], bb.max[2] - bb.min[2] + 2 * grow[2]).move((bb.min[0] + bb.max[0]) / 2, (bb.min[1] + bb.max[1]) / 2, bb.min[2] - grow[2]), I, [0, 0, 0]));
            const piece = keep(posed(other, T).intersect(around)), [olo, ohi] = piece.isEmpty() ? [lo, hi] : span(piece.boundingBox());
            if (olo < lo - 0.5 && ohi > hi + 0.5) continue;
            const side = (clo + chi) / 2 >= (lo + hi) / 2 ? 1 : -1, by = +(hi - lo + 0.3).toFixed(2);
            if (by > 0.6 * (chi - clo) + 20) continue;
            shifted.add(j.child);
            const rest = j.axis.map((v) => +(v * by * side).toFixed(2));
            movedPairs.add(key(h.a, h.b));
            out.shifts.push({ part: j.child, from: j.child === h.a ? h.b : h.a, by: rest });
          } catch { /* left as a collision */ }
        }
        for (const S of out.studies) for (const h of S.hits) {
          const kk = key(h.a, h.b);
          if (done.has(kk) || movedPairs.has(kk) || !linkedBodies.has(key(bodyOf.get(h.a), bodyOf.get(h.b)))) continue;
          done.add(kk);
          const [big, small] = volOf.get(h.a) >= volOf.get(h.b) ? [h.a, h.b] : [h.b, h.a];
          // Every pose the two take in every study, each once.
          const sp = parts[idx.get(small)].shape, shapes = [], poses = new Set(), turns = [];
          for (const fr of out.studies.flatMap((x) => x.frames)) {
            const T = poseOf({ ...fr }), A = T.get(big), B = T.get(small), r = rel(A, B);
            if (poses.has(r)) continue; poses.add(r);
            const inv = { R: [A.R[0], A.R[3], A.R[6], A.R[1], A.R[4], A.R[7], A.R[2], A.R[5], A.R[8]] }; inv.t = scale3(app(inv.R, A.t), -1);
            const X = then(inv, B), at = app(X.R, sp.t);
            turns.push(X.R);
            shapes.push(moved(sp, X.R, [at[0] + X.t[0] - sp.t[0], at[1] + X.t[1] - sp.t[1], at[2] + X.t[2] - sp.t[2]]));
          }
          // Only a part that moves along itself (a shaft turning in place, a piston sliding on its axis) is given room:
          // its sweep is little more than itself and takes little of the part it moves in. A link swinging across
          // another, or a lid closing onto a peg, sweeps far more, and stays a fault: those parts are in each other's way.
          const cutter = shapes.length > 1 ? P.join(...shapes) : shapes[0];
          try {
            const cm = keep(toSolid(cutter, I, [0, 0, 0])), inside = keep(home[idx.get(big)].intersect(cm));
            const sweepVol = cm.volume(), takes = inside.isEmpty() ? 0 : inside.volume();
            // A rod swinging on its pin inside a piston sweeps far more than itself, but only its end is ever in the
            // piston: what counts is the sweep within the larger part's reach against the smaller part's own share there.
            const bb = home[idx.get(big)].boundingBox(), reach = keep(toSolid(P.box(bb.max[0] - bb.min[0] + 1, bb.max[1] - bb.min[1] + 1, bb.max[2] - bb.min[2] + 1).move((bb.min[0] + bb.max[0]) / 2, (bb.min[1] + bb.max[1]) / 2, bb.min[2] - 0.5), I, [0, 0, 0]));
            const sweepIn = keep(cm.intersect(reach)), restIn = keep(home[idx.get(small)].intersect(reach));
            // ...and only while it rocks a little on its pin (a rod in its piston), never one that turns right round.
            const rock = Math.max(0, ...turns.map((R) => { let tr = 0; for (let i = 0; i < 9; i++) tr += turns[0][i] * R[i]; return (Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2))) * 180) / Math.PI; }));
            const near = rock <= 60 && (sweepIn.isEmpty() ? 0 : sweepIn.volume()) <= 4 * Math.max(restIn.isEmpty() ? 0 : restIn.volume(), 1);
            if ((sweepVol > 3 * volOf.get(small) && !near) || takes > 0.25 * volOf.get(big)) continue;
          } catch { continue; }
          out.cuts.push({ part: big, by: small, study: out.studies.filter((x) => x.hits.some((y) => key(y.a, y.b) === kk)).map((x) => x.name).join('", "'), cutter });
        }
      }
      const say = (d) => Object.entries(d).map(([j, v]) => `${j} = ${v}${byName.get(j)?.kind === 'slide' ? ' mm' : '°'}`).join(', ');
      for (const S of out.studies) {
        if (S.loopOpen) out.issues.push({ code: 'loop_open', fault: true, text: `In "${S.name}" the loop cannot close at ${say(S.loopOpen.drives)}: its parts end ${S.loopOpen.gap} mm apart. Check the loop's point and the links' lengths (P.circleCross works out the point that closes it), or drive a shorter range.` });
        for (const h of S.hits) out.issues.push({ code: 'collision', fault: true, text: `In "${S.name}" ${h.a} and ${h.b} pass into each other at ${say(h.drives)} (position ${h.frame + 1} of ${S.frames.length}), ${h.worst || h.depth} mm deep, ${h.volume} mm³, around [${h.at.join(', ')}]. Give them room there (move or shorten one, put links in different layers), limit the joint, or P.touch them if they are meant to press together.` });
        if (S.limits) out.issues.push({ code: 'joint_limit', fault: false, text: `In "${S.name}" ${S.limits.joint} goes to ${S.limits.value}, past its limits ${JSON.stringify(S.limits.limits)}, at ${say(S.limits.drives)}.` });
        if (S.tight) out.issues.push({ code: 'tight', fault: false, text: `In "${S.name}" ${S.tight.a} and ${S.tight.b} come within ${S.tight.gap} mm at ${say(S.tight.drives)}, under the ${clear} mm parts that move need.` });
      }
      const still = joints.filter((j) => j.kind !== 'fix' && !driven.has(j.name) && !out.studies.some((S) => S.ranges[j.name] && S.ranges[j.name][1] - S.ranges[j.name][0] > 1e-6)).map((j) => j.name);
      if (still.length) out.issues.push({ code: 'held', fault: false, text: `${still.join(', ')} ${still.length === 1 ? 'is' : 'are'} not moved by any study${defaults ? ' (a slide needs limits to be moved)' : ''}.` });
      // Targets: span/min/max of a joint, the clearance, a part's turn, a probe's travel, path or distance, the mass.
      for (const t of motion.targets) {
        const [kind, arg = ''] = t.metric.split(':'), all = out.studies;
        let value = null;
        if (['span', 'min', 'max'].includes(kind)) { const r = all.map((S) => S.ranges[arg]).filter(Boolean); if (r.length) value = kind === 'span' ? Math.max(...r.map(([a, b]) => b - a)) : kind === 'min' ? Math.min(...r.map((x) => x[0])) : Math.max(...r.map((x) => x[1])); }
        else if (kind === 'clearance') value = out.first ? -out.first.depth : Math.min(clear, ...all.map((S) => (S.tight ? S.tight.gap : clear)));
        else if (kind === 'rot') { const v = all.map((S) => S.turns[arg]).filter(Boolean).flat(); if (v.length) value = Math.max(...v); }
        else if (kind === 'delta') { const [p, ax] = arg.split('.'), k = 'xyz'.indexOf(ax); const v = all.map((S) => S.probes[p]).filter(Boolean); if (v.length && k >= 0) value = Math.max(...v.map((pts) => Math.max(...pts.map((x) => x[k])) - Math.min(...pts.map((x) => x[k])))); }
        else if (kind === 'path') { const v = all.map((S) => S.probes[arg]).filter(Boolean); if (v.length) value = Math.max(...v.map((pts) => pts.reduce((s, x, i) => s + (i ? Math.hypot(...sub3(x, pts[i - 1])) : 0), 0))); }
        else if (kind === 'min_dist' || kind === 'max_dist') { const [p1, p2] = arg.split(','); const d = all.flatMap((S) => (S.probes[p1] && S.probes[p2] ? S.probes[p1].map((x, i) => Math.hypot(...sub3(x, S.probes[p2][i]))) : [])); if (d.length) value = kind === 'min_dist' ? Math.min(...d) : Math.max(...d); }
        if (value === null) { out.issues.push({ code: 'target', fault: true, text: `Target "${t.label}": ${t.metric} cannot be measured; metrics are span:joint, min:joint, max:joint, clearance, rot:part, delta:probe.x, path:probe, min_dist:probe1,probe2, max_dist:probe1,probe2.` }); continue; }
        const met = (t.min === undefined || value >= t.min - 1e-9) && (t.max === undefined || value <= t.max + 1e-9);
        t.value = +value.toFixed(3); t.met = met;
        if (!met) out.issues.push({ code: 'target', fault: true, text: `Target "${t.label}" is missed: ${t.metric} is ${t.value}, ${t.min !== undefined && value < t.min ? `under ${t.min}` : `over ${t.max}`}.` });
      }
      out.targets = motion.targets.map((t) => ({ label: t.label, metric: t.metric, value: t.value, met: t.met }));
      out.ok = !out.issues.some((i) => i.fault);
      out.studies = out.studies.map((S) => ({ name: S.name, drive: S.drive, frames: S.frames, ranges: S.ranges, hits: S.hits }));
      return { ...out, ...listed() };
    } finally { free(); }
  };
  // Detail as linework: marks drawn on a part's faces (knurls, coils, ticks, grooves), carried with the part wherever it
  // is moved, drawn by the viewer and the sheet and written into the OBJ as lines. They change no solid.
  const marked = (s, kind, lines) => shape('marked', { kind, lines }, [s]);
  const around = (s) => { const b = boundsOf(s); return { b, cx: (b.min[0] + b.max[0]) / 2, cy: (b.min[1] + b.max[1]) / 2, r: Math.min(b.max[0] - b.min[0], b.max[1] - b.min[1]) / 2 + 0.02 }; };
  P.knurl = (s, o = {}) => {
    const { b, cx, cy, r } = around(s), pitch = o.pitch || 1.5, n = Math.max(12, Math.round((2 * Math.PI * r) / pitch)), z0 = o.from ?? b.min[2], z1 = o.to ?? b.max[2], lines = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 2 * Math.PI, at = (t, z) => [cx + r * Math.cos(t), cy + r * Math.sin(t), z];
      if (o.style === 'diamond') { const tw = ((z1 - z0) / r) * 0.5; lines.push(Array.from({ length: 9 }, (_, k) => at(a + (tw * k) / 8, z0 + ((z1 - z0) * k) / 8)), Array.from({ length: 9 }, (_, k) => at(a - (tw * k) / 8, z0 + ((z1 - z0) * k) / 8))); }
      else lines.push([at(a, z0), at(a, z1)]);
    }
    return marked(s, 'knurl', lines);
  };
  P.coil = (s, o = {}) => {
    const { b, cx, cy, r } = around(s), turns = o.turns || Math.max(3, Math.round((b.max[2] - b.min[2]) / (r * 0.6))), steps = turns * 24;
    return marked(s, 'coil', [Array.from({ length: steps + 1 }, (_, k) => { const t = (k / 24) * 2 * Math.PI; return [cx + r * Math.cos(t), cy + r * Math.sin(t), b.min[2] + ((b.max[2] - b.min[2]) * k) / steps]; })]);
  };
  // Ticks on the top face: radial round its edge (a dial), or a ruler along its front edge.
  P.ticks = (s, o = {}) => {
    const { b, cx, cy, r } = around(s), n = o.count || 24, z = b.max[2] + 0.02, lines = [];
    if (o.kind === 'ruler') { const len = b.max[0] - b.min[0], y = b.min[1]; for (let i = 0; i <= n; i++) { const x = b.min[0] + (len * i) / n, l = i % 5 === 0 ? (o.length || 4) : (o.length || 4) / 2; lines.push([[x, y, z], [x, y + l, z]]); } }
    else for (let i = 0; i < n; i++) { const a = (i / n) * 2 * Math.PI, l = i % (o.every || 6) === 0 ? (o.length || r * 0.18) : (o.length || r * 0.18) / 2; lines.push([[cx + r * Math.cos(a), cy + r * Math.sin(a), z], [cx + (r - l) * Math.cos(a), cy + (r - l) * Math.sin(a), z]]); }
    return marked(s, 'ticks', lines);
  };
  // A groove line inset from the edges of the top face (or every face of a box with all).
  P.groove = (s, o = {}) => {
    const { b } = around(s), d = o.inset || 2, lines = [];
    const ring = (k, v) => { const [u, w] = [0, 1, 2].filter((m) => m !== k); const c = [[b.min[u] + d, b.min[w] + d], [b.max[u] - d, b.min[w] + d], [b.max[u] - d, b.max[w] - d], [b.min[u] + d, b.max[w] - d]]; return [...c, c[0]].map(([a, e]) => { const p = [0, 0, 0]; p[u] = a; p[w] = e; p[k] = v; return p; }); };
    lines.push(ring(2, b.max[2] + 0.02));
    if (o.all) lines.push(ring(2, b.min[2] - 0.02), ring(0, b.min[0] - 0.02), ring(0, b.max[0] + 0.02), ring(1, b.min[1] - 0.02), ring(1, b.max[1] + 0.02));
    return marked(s, 'groove', lines);
  };
  // A screw seen from above: its drive as a ring and a dot.
  const headMark = (s, r, z) => marked(s, 'screw', [Array.from({ length: 17 }, (_, i) => [r * Math.cos((i / 16) * 2 * Math.PI), r * Math.sin((i / 16) * 2 * Math.PI), z + 0.02]), Array.from({ length: 7 }, (_, i) => [r * 0.25 * Math.cos((i / 6) * 2 * Math.PI), r * 0.25 * Math.sin((i / 6) * 2 * Math.PI), z + 0.02])]);
  const socket = P.socketScrew, button = P.buttonScrew, hexNut = P.hexNut;
  P.socketScrew = (s, length) => { const z = size(s, 'socketScrew'); return headMark(socket(s, length), z.head[0] * 0.38, z.head[1]); };
  P.buttonScrew = (s, length) => { const z = size(s, 'buttonScrew'); return headMark(button(s, length), z.button[0] * 0.3, z.button[1]); };
  P.hexNut = (s) => { const z = size(s, 'hexNut'); return marked(hexNut(s), 'nut', [Array.from({ length: 25 }, (_, i) => [z.d * 0.62 * Math.cos((i / 24) * 2 * Math.PI), z.d * 0.62 * Math.sin((i / 24) * 2 * Math.PI), z.nut[1] + 0.02])]); };
  // Every mark of a shape, in world millimetres.
  const marksOf = (s, R = I, t = [0, 0, 0]) => {
    const R2 = mul(R, s.R), q = app(R, s.t), t2 = [q[0] + t[0], q[1] + t[1], q[2] + t[2]];
    const own = s.kind === 'marked' ? s.a.lines.map((line) => line.map((p) => { const w = app(R2, p); return [w[0] + t2[0], w[1] + t2[1], w[2] + t2[2]]; })) : [];
    return [...own, ...(s.kind === 'cut' ? marksOf(s.kids[0], R2, t2) : s.kids.flatMap((k) => marksOf(k, R2, t2)))];
  };
  P.marks = (part) => marksOf(part.shape || part);
  // What a part is made of, for the detail pass: whether its edges are rounded, whether it is square-edged, its marks.
  P.describe = (part) => {
    const kinds = new Set(), marks = new Set();
    const walk = (s) => { kinds.add(s.kind); if (s.kind === 'marked') marks.add(s.a.kind); if (s.kind === 'box' && s.a.r > 0) kinds.add('round'); s.kids.forEach(walk); };
    walk(part.shape || part);
    return { rounded: ['round', 'hull', 'spin', 'ball', 'cyl', 'cone', 'tube', 'torus'].some((k) => kinds.has(k)) && !kinds.has('box') || kinds.has('round'), square: kinds.has('box') || kinds.has('extrude'), marks: [...marks] };
  };
  // A pipe, cable, belt or hose routed along the structure: a swept tube from a port on one part to a port on another,
  // out from each port, past the parts it follows (clamped there), never through a part (the checks say so if it does).
  //   P.route(from, 'right', to, 'top', { radius, via: [[part, 'top'], ...], clamps: true, gap }) -> { tube, clamps: [...] }
  const NORMALS = { left: [-1, 0, 0], right: [1, 0, 0], front: [0, -1, 0], back: [0, 1, 0], bottom: [0, 0, -1], top: [0, 0, 1] };
  const normalOf = (name) => { const n = [0, 0, 0]; for (const w of String(name).toLowerCase().split(/[-+\s]+/)) { const v = NORMALS[w]; if (v) for (let k = 0; k < 3; k++) n[k] += v[k]; } return Math.hypot(...n) ? unit3(n) : [0, 0, 1]; };
  P.route = (from, fromAt, to, toAt, o = {}) => {
    const r = pos(o.radius || 3, 'radius', 'route'), gap = o.gap ?? 2, out = r + gap + (o.reach || 6);
    const a = anchor(from, fromAt), b = anchor(to, toAt), na = normalOf(fromAt), nb = normalOf(toAt);
    const pts = [a, a.map((v, k) => v + na[k] * out)];
    const clampsAt = [];
    for (const [part, side] of [].concat(o.via || []).map((v) => (Array.isArray(v) ? v : [v, 'top']))) {
      const p = anchor(part, side), n = normalOf(side), q = p.map((v, k) => v + n[k] * (r + gap));
      pts.push(q); clampsAt.push({ at: q, n, part });
    }
    pts.push(b.map((v, k) => v + nb[k] * out), b);
    // Corners rounded by cutting each one twice (Chaikin), ends kept.
    let path = pts;
    for (let pass = 0; pass < 3; pass++) { const next = [path[0]]; for (let i = 0; i + 1 < path.length; i++) { const p = path[i], q = path[i + 1]; if (i > 0) next.push(p.map((v, k) => v * 0.75 + q[k] * 0.25)); if (i + 2 < path.length) next.push(p.map((v, k) => v * 0.25 + q[k] * 0.75)); } next.push(path.at(-1)); path = next; }
    const tube = P.sweep(P.circle(r, 20), path);
    const clamps = o.clamps === false ? [] : clampsAt.map(({ at, n }) => {
      const band = P.cut(P.box(r * 2 + 3, 4, r + 2 + gap + r).move(0, 0, -(r + gap)), P.cyl(r, 10).turn(90, 0, 0).move(0, 5, 0));
      const up = n, flat = Math.abs(up[2]) > 0.9 ? band : band.turn(up[0] ? 0 : -90 * Math.sign(up[1]), up[0] ? 90 * Math.sign(up[0]) : 0, 0);
      const i = path.reduce((best, p, k) => (Math.hypot(...sub3(p, at)) < Math.hypot(...sub3(path[best], at)) ? k : best), 0), d = sub3(path[Math.min(i + 1, path.length - 1)], path[Math.max(i - 1, 0)]);
      return flat.turn(0, 0, (Math.atan2(d[1], d[0]) / D2R) - 90).move(at[0], at[1], at[2]);
    });
    return { tube, clamps, path, ends: [a, b] };
  };
  // A drawing sheet: the object's front, top and right side views (third angle: top above the front, side to its right),
  // each part's outline drawn on its own so the joins show, its marks, the overall sizes, a bill of materials and a
  // title block. Laid out once as lines and words, then written as SVG (theme colours) or PDF (black on white).
  const turnPoint = (p, [rx, ry, rz]) => {
    let [x, y, z] = p;
    const a = rx * D2R, b = ry * D2R, c = rz * D2R;
    [y, z] = [y * Math.cos(a) - z * Math.sin(a), y * Math.sin(a) + z * Math.cos(a)];
    [x, z] = [x * Math.cos(b) + z * Math.sin(b), -x * Math.sin(b) + z * Math.cos(b)];
    [x, y] = [x * Math.cos(c) - y * Math.sin(c), x * Math.sin(c) + y * Math.cos(c)];
    return [x, y, z];
  };
  const SHEET_VIEWS = { front: [[-90, 0, 0]], top: [], side: [[0, 0, -90], [-90, 0, 0]] };
  const sheetLayout = (parts, o = {}) => {
    const out = projections(parts), list = [].concat(parts);
    const markLines = Object.fromEntries(Object.entries(SHEET_VIEWS).map(([view, turns]) => [view, list.flatMap((p) => marksOf(p.shape).map((line) => line.map((q) => { let v = q; for (const t of turns) v = turnPoint(v, t); return [v[0], -v[1]]; })))]));
    const box = (v) => { const pts = out[v].flat(2); return pts.length ? [Math.min(...pts.map((q) => q[0])), Math.min(...pts.map((q) => q[1])), Math.max(...pts.map((q) => q[0])), Math.max(...pts.map((q) => q[1]))] : [0, 0, 1, 1]; };
    const b = { front: box('front'), top: box('top'), side: box('side') };
    const wd = (k) => b[k][2] - b[k][0], ht = (k) => b[k][3] - b[k][1];
    const gap = Math.max(12, 0.25 * Math.max(wd('front'), ht('front'), wd('side'))), pad = gap * 0.9;
    const at = { top: [pad - b.top[0], pad - b.top[1]], front: [pad - b.front[0], pad + ht('top') + gap - b.front[1]], side: [pad + wd('front') + gap - b.side[0], pad + ht('top') + gap - b.side[1]] };
    const viewsW = pad * 2 + wd('front') + gap + wd('side'), viewsH = pad * 2 + ht('top') + gap + ht('front');
    const font = Math.max(viewsW, viewsH) / 60, sw = Math.max(viewsW, viewsH) / 500, items = [];
    const line = (pts, w = sw, op = 1, closed = false) => items.push({ pts, w, op, closed });
    const text = (words, x, y, o2 = {}) => items.push({ text: String(words), x, y, size: o2.size || font, anchor: o2.anchor || 'start', op: o2.op ?? 1 });
    for (const v of ['top', 'front', 'side']) {
      for (const polys of out[v]) for (const poly of polys) line(poly.map(([x, y]) => [x + at[v][0], y + at[v][1]]), sw, 1, true);
      for (const m of markLines[v]) line(m.map(([x, y]) => [x + at[v][0], y + at[v][1]]), sw * 0.5, 0.7);
    }
    const dim = (x1, y1, x2, y2, value, side) => {
      const hor = y1 === y2, d = font * 1.4 * side, a = hor ? [x1, y1 + d, x2, y2 + d] : [x1 + d, y1, x2 + d, y2];
      line([[x1, y1], [a[0], a[1]]], sw * 0.5, 0.6); line([[x2, y2], [a[2], a[3]]], sw * 0.5, 0.6); line([[a[0], a[1]], [a[2], a[3]]], sw * 0.5, 0.6);
      text(String(Math.round(value * 10) / 10), (a[0] + a[2]) / 2 + (hor ? 0 : d * 0.5), (a[1] + a[3]) / 2 + (hor ? (side > 0 ? font * 1.1 : -font * 0.4) : font * 0.35), { anchor: hor ? 'middle' : side > 0 ? 'start' : 'end' });
    };
    for (const [v, words] of [['top', 'Top'], ['front', 'Front'], ['side', 'Right side']]) text(words, b[v][0] + at[v][0], b[v][1] + at[v][1] - font * 0.6, { op: 0.6 });
    const F = (k, i) => b.front[i] + at.front[k];
    dim(F(0, 0), F(1, 3), F(0, 2), F(1, 3), wd('front'), 1);
    dim(F(0, 0), F(1, 1), F(0, 0), F(1, 3), ht('front'), -1);
    dim(b.side[0] + at.side[0], b.side[3] + at.side[1], b.side[2] + at.side[0], b.side[3] + at.side[1], wd('side'), 1);
    // Bill of materials and title block, under the views.
    let H = viewsH, W = viewsW;
    const rows = o.bom || [];
    const title = String(o.title || '').replace(/[<&>"]/g, '');
    if (rows.length || title) {
      const rowH = font * 1.6, cols = [0, 0.38, 0.5, 0.68].map((f) => pad + f * (W - 2 * pad)), top = H;
      const head = ['Part', 'Count', 'Material', 'Size (mm)'];
      line([[pad, top], [W - pad, top]], sw * 0.6, 0.8);
      head.forEach((h, i) => text(h, cols[i], top + rowH * 0.75, { op: 0.6 }));
      rows.forEach((r, k) => { const y = top + rowH * (k + 1.75); [r.name, String(r.count), r.material, r.size].forEach((cell, i) => text(clipText(cell, i === 0 ? 28 : 18), cols[i], y)); });
      H = top + rowH * (rows.length + 2);
      line([[pad, H], [W - pad, H]], sw * 0.6, 0.8);
      text(title || 'Object', pad, H + font * 1.4, { size: font * 1.3 });
      text([o.facts, 'sizes in mm', 'third angle'].filter(Boolean).join(' · '), W - pad, H + font * 1.4, { anchor: 'end', op: 0.6 });
      H += font * 2.4;
    }
    return { W, H, items, font, sw };
  };
  const clipText = (t, n) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));
  const sheetSvg = (L) => {
    const f = (n) => +n.toFixed(2), esc = (t) => t.replace(/[<&>"]/g, '');
    const body = L.items.map((it) => (it.text !== undefined
      ? `<text x="${f(it.x)}" y="${f(it.y)}" font-size="${f(it.size)}" text-anchor="${it.anchor}"${it.op < 1 ? ` opacity="${it.op}"` : ''}>${esc(it.text)}</text>`
      : `<path d="M${it.pts.map(([x, y]) => `${f(x)} ${f(y)}`).join('L')}${it.closed ? 'Z' : ''}" stroke-width="${f(it.w)}"${it.op < 1 ? ` opacity="${it.op}"` : ''}/>`)).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f(L.W)} ${f(L.H)}" width="100%" style="color:var(--text-color,#222);background:var(--background-color,#fff)">` +
      `<style>path{fill:none;stroke:currentColor;stroke-linejoin:round}text{font-family:var(--font-family,sans-serif);fill:currentColor}</style>${body}</svg>`;
  };
  // PDF: one A4 or A3 landscape page, the layout scaled to fit, Helvetica for the words.
  const sheetPdf = (L) => {
    const big = Math.max(L.W / L.H, L.H / L.W) > 1.6 || Math.max(L.W, L.H) > 600, pw = big ? 1190.55 : 841.89, ph = big ? 841.89 : 595.28, m = 28;
    const k = Math.min((pw - 2 * m) / L.W, (ph - 2 * m) / L.H), ox = (pw - L.W * k) / 2, oy = (ph + L.H * k) / 2;
    const X = (x) => (ox + x * k).toFixed(2), Y = (y) => (oy - y * k).toFixed(2), esc = (t) => t.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, (c) => (c === '×' ? 'x' : c === '·' ? '-' : c === '…' ? '...' : '?'));
    const ops = ['1 J 1 j'];
    for (const it of L.items) {
      if (it.text !== undefined) { const size = it.size * k, w = it.text.length * size * 0.5, dx = it.anchor === 'middle' ? -w / 2 : it.anchor === 'end' ? -w : 0; ops.push(`${it.op < 1 ? '0.4 g' : '0 g'} BT /F1 ${size.toFixed(2)} Tf ${(Number(X(it.x)) + dx).toFixed(2)} ${Y(it.y)} Td (${esc(it.text)}) Tj ET`); }
      else ops.push(`${it.op < 1 ? '0.45 G' : '0 G'} ${(it.w * k).toFixed(3)} w ${it.pts.map(([x, y], i) => `${X(x)} ${Y(y)} ${i ? 'l' : 'm'}`).join(' ')} ${it.closed ? 's' : 'S'}`);
    }
    const stream = ops.join('\n');
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`, `<< /Length ${new TextEncoder().encode(stream).length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    let pdf = '%PDF-1.4\n';
    const at = [];
    objs.forEach((o2, i) => { at.push(new TextEncoder().encode(pdf).length); pdf += `${i + 1} 0 obj\n${o2}\nendobj\n`; });
    const xref = new TextEncoder().encode(pdf).length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return new TextEncoder().encode(pdf);
  };
  // The bill of materials: each part with how many pieces it is, its material and its size.
  P.bom = (parts) => { need('bom'); const c = P.check([].concat(parts)); return c.parts.map((p) => ({ name: p.name, count: Math.max(1, p.pieces), material: p.material || 'pla', size: p.size.map((v) => Math.round(v * 10) / 10).join(' × '), mass: p.mass })); };
  P.sheet = (parts, o = {}) => { need('sheet'); return sheetSvg(sheetLayout(parts, o)); };
  P.sheetPdf = (parts, o = {}) => { need('sheet'); return sheetPdf(sheetLayout(parts, o)); };
  // The parts form: an object described as steps (the shapes library's spec, with Solidline's own kinds, relations and
  // joints), turned into parts here. Every mistake names its step, never a line.
  //   { name, steps: [ {make, shape, ...fields, at, turn, on: {part, face, offset}, through, between},
  //                    {do: hollow|cut|join|round|chamfer|holes|row|around|mirror|text|studs, ...},
  //                    {joint: hinge|slide|fixed|gear|belt|screw|rack, between: [a, b], axis, origin, limits},
  //                    {study, drive, frames}, {target, metric, min, max} ], materials: {part: {preset}} }
  const PRESETS = { steel: 'steel', 'brushed steel': 'steel', chrome: 'steel', 'stainless steel': 'stainless', aluminium: 'aluminium', aluminum: 'aluminium', brass: 'brass', copper: 'copper', gold: 'copper', 'black plastic': 'abs', 'white plastic': 'abs', 'colored plastic': 'abs', 'coloured plastic': 'abs', plastic: 'pla', rubber: 'rubber', oak: 'wood', walnut: 'wood', pine: 'wood', bamboo: 'wood', wood: 'wood', plywood: 'plywood', mdf: 'mdf', glass: 'glass', acrylic: 'acrylic', nylon: 'nylon' };
  const FACES = { top: ['bottom', 'top'], bottom: ['top', 'bottom'], left: ['right', 'left'], right: ['left', 'right'], front: ['back', 'front'], back: ['front', 'back'] };
  const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
  const JOINT_WORDS = { swivel: 'hinge', pivot: 'hinge', revolute: 'hinge', rotate: 'hinge', rotating: 'hinge', turn: 'hinge', turning: 'hinge', hinged: 'hinge', rotary: 'hinge', prismatic: 'slide', linear: 'slide', slider: 'slide', sliding: 'slide', rail: 'slide', rigid: 'fixed', fix: 'fixed', glued: 'fixed', glue: 'fixed', weld: 'fixed', welded: 'fixed', bolted: 'fixed', screwed: 'fixed', gears: 'gear', pulley: 'belt', chain: 'belt', leadscrew: 'screw', 'lead screw': 'screw', pinion: 'rack', pin: 'hinge', pinned: 'hinge', axle: 'hinge', rotation: 'hinge', spin: 'hinge', spinning: 'hinge', revolve: 'hinge', bearing: 'hinge', joint: 'hinge', slot: 'slide', track: 'slide', fixed_joint: 'fixed', attached: 'fixed', attach: 'fixed', mount: 'fixed', mounted: 'fixed', press: 'fixed', 'press fit': 'fixed' };
  // A field a model may write by another name, read as the one the shape takes (said in the report).
  const FIELD_WORDS = { r: 'radius', rad: 'radius', d: 'diameter', dia: 'diameter', h: 'height', len: 'length', l: 'length', thickness: 'thick', w: 'width', z: 'teeth', n: 'teeth', m: 'module', od: 'outer', id: 'inner', r1: 'bottom', r2: 'top', dimensions: 'size', dims: 'size' };
  const HEIGHTISH = ['height', 'length', 'thick', 'depth', 'width'];
  const WANTS = { box: ['size'], cylinder: ['radius', 'height'], pin: ['radius', 'length'], rod: ['radius', 'length'], sphere: ['radius'], cone: ['bottom', 'top', 'height'], tube: ['outer', 'inner', 'height'], torus: ['major', 'minor'], gear: ['teeth', 'module', 'thick'], 'ring gear': ['teeth', 'module', 'thick'], rack: ['teeth', 'module', 'thick', 'height'], pulley: ['teeth', 'width'], fork: ['gap', 'arm', 'height'], bolt: ['diameter', 'length'], nut: ['diameter'], thread: ['diameter', 'length'], screw: ['size', 'length'], 'lead screw': ['length'], extrusion: ['length'], text: ['text', 'size', 'depth'], link: ['from', 'to', 'width', 'thickness'] };
  const EXAMPLE = { box: '{"make": "base", "shape": "box", "size": [120, 80, 10]}', cylinder: '{"make": "post", "shape": "cylinder", "radius": 6, "height": 80, "on": {"part": "base"}}', pin: '{"make": "axle", "shape": "pin", "radius": 3, "length": 30, "turn": [0, 90, 0]}', sphere: '{"make": "ball", "shape": "sphere", "radius": 10}', cone: '{"make": "shade", "shape": "cone", "bottom": 40, "top": 15, "height": 50}', tube: '{"make": "pipe", "shape": "tube", "outer": 10, "inner": 8, "height": 60}', gear: '{"make": "gear", "shape": "gear", "teeth": 20, "module": 2, "thick": 8, "bore": 6}', fork: '{"make": "fork", "shape": "fork", "gap": 14, "arm": 4, "height": 40, "hole": 3}', bolt: '{"make": "bolt", "shape": "bolt", "diameter": 8, "length": 30}', screw: '{"make": "screw", "shape": "screw", "size": "M4", "length": 10}' };
  // The shape's own fields filled from the names a model used; what was read and how goes in the report.
  const fieldsOf = (st, assumed, where) => {
    const out = { ...st }, said = [];
    for (const [alias, real] of Object.entries(FIELD_WORDS)) if (out[alias] !== undefined && out[real] === undefined && !['make', 'shape', 'joint', 'do'].includes(alias) && !(alias === 'd' && out.shape === 'box') && !(alias === 'z' && out.shape !== 'gear' && out.shape !== 'ring gear')) { out[real] = out[alias]; said.push(`${alias} as ${real}`); }
    const metric = (v) => { const m = /^\s*M(\d+(?:\.\d+)?)\s*$/i.exec(String(v ?? '')); return m ? Number(m[1]) : null; };
    if (out.diameter === undefined && metric(out.size) !== null && !['screw', 'hex nut', 'hexNut', 'washer'].includes(out.shape)) { out.diameter = metric(out.size); said.push(`${out.size} as diameter ${out.diameter}`); }
    if (typeof out.diameter === 'string' && metric(out.diameter) !== null) { const v = metric(out.diameter); said.push(`${out.diameter} as diameter ${v}`); out.diameter = v; }
    const wants = WANTS[out.shape] || [];
    if (wants.includes('radius') && out.radius === undefined && typeof out.diameter === 'number') { out.radius = out.diameter / 2; said.push(`radius ${out.radius} from diameter ${out.diameter}`); }
    if (wants.includes('diameter') && out.diameter === undefined && typeof out.radius === 'number') { out.diameter = out.radius * 2; said.push(`diameter ${out.diameter} from radius ${out.radius}`); }
    for (const need of wants.filter((f) => HEIGHTISH.includes(f) && out[f] === undefined)) { const from = HEIGHTISH.find((f) => f !== need && typeof out[f] === 'number' && !wants.includes(f)); if (from) { out[need] = out[from]; said.push(`${from} as ${need}`); } }
    if (out.shape === 'box' && out.size === undefined && ['width', 'depth', 'height'].every((f) => typeof (out[f] ?? out[f[0]]) === 'number')) { out.size = [out.width ?? out.w, out.depth ?? out.d, out.height ?? out.h]; said.push('width, depth and height as size'); }
    if (out.shape === 'box' && typeof out.size === 'string') { const n = (out.size.match(/-?\d+(?:\.\d+)?/g) || []).map(Number); if (n.length === 3) { out.size = n; said.push('size read from its text'); } }
    if (out.shape === 'tube' && out.outer === undefined && typeof out.radius === 'number') { out.outer = out.radius; said.push('radius as outer'); }
    if (out.at !== undefined && !Array.isArray(out.at)) { const p = pointOf(out.at); if (p) out.at = p; }
    if (said.length) assumed.push(`${where}: read ${said.join(', ')}`);
    return out;
  };
  const NOT_HERE = { surface: 'a height-map surface', organic: 'organic blobs', script: 'a build123d script', blend: 'blending parts into one smooth skin', ribs: 'ribs', seam: 'a seam' };
  // A shape's name as a model may write it: case, dashes and spaces dropped, other names mapped, a slip of one letter forgiven.
  const SHAPES = ['box', 'mesh', 'cylinder', 'sphere', 'cone', 'tube', 'torus', 'turned', 'extruded', 'along', 'stations', 'route', 'pin', 'rod', 'gear', 'ring gear', 'rack', 'pulley', 'fork', 'bearing', 'bolt', 'nut', 'thread', 'screw', 'hex nut', 'washer', 'lead screw', 'lead nut', 'extrusion', 'motor', 'servo', 'text', 'link'];
  const SHAPE_WORDS = { key: 'box', wedge: 'box', bar: 'box', beam: 'box', strip: 'box', tab: 'box', bracket: 'box', base: 'box', frame: 'box', rod: 'cylinder', spindle: 'cylinder', roller: 'cylinder', drum: 'cylinder', wheel: 'cylinder', knob: 'cylinder', button: 'cylinder', puck: 'cylinder', collar: 'tube', spacer: 'tube', hub: 'tube', cup: 'tube', bead: 'sphere', cyl: 'cylinder', disc: 'cylinder', disk: 'cylinder', shaft: 'cylinder', column: 'cylinder', post: 'cylinder', dowel: 'pin', axle: 'pin', plate: 'box', slab: 'box', block: 'box', cube: 'box', board: 'box', panel: 'box', cuboid: 'box', rectangle: 'box', ring: 'tube', bushing: 'tube', bush: 'tube', sleeve: 'tube', pipe: 'tube', ball: 'sphere', globe: 'sphere', spurgear: 'gear', cog: 'gear', cogwheel: 'gear', gearwheel: 'gear', frustum: 'cone', hexnut: 'nut', hexbolt: 'bolt', capscrew: 'screw', socketscrew: 'screw', sockethead: 'screw', ringgear: 'ring gear', internalgear: 'ring gear', leadscrew: 'lead screw', leadnut: 'lead nut', revolve: 'turned', revolved: 'turned', lathe: 'turned', extrude: 'extruded', extrusionprofile: 'extruded', sweep: 'along', swept: 'along', loft: 'stations', cable: 'route', hose: 'route', wire: 'route', clevis: 'fork', stepper: 'motor', nema: 'motor', label: 'text', bar: 'link' };
  const squash = (t) => String(t || '').toLowerCase().replace(/[-_\s]+/g, '');
  const oneOff = (a, b) => {
    if (a === b) return true;
    if (a.length === b.length) { const d = [...a].map((c, i) => (c !== b[i] ? i : -1)).filter((i) => i >= 0); return d.length === 1 || (d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]]); }
    if (Math.abs(a.length - b.length) > 1) return false;
    const [l, sh] = a.length > b.length ? [a, b] : [b, a];
    for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === sh) return true;
    return false;
  };
  const shapeName = (given) => {
    const key = squash(given), exact = SHAPES.find((one) => squash(one) === key);
    if (exact) return exact;
    if (SHAPE_WORDS[key]) return SHAPE_WORDS[key];
    const near = [...SHAPES.map((one) => [squash(one), one]), ...Object.entries(SHAPE_WORDS)].find(([k]) => key.length > 3 && oneOff(key, k));
    return near ? near[1] : given;
  };
  const JOINT_KINDS = ['hinge', 'slide', 'fixed', 'gear', 'belt', 'screw', 'rack'];
  const jointWord = (w) => { const k = String(w || '').toLowerCase().trim(); return JOINT_KINDS.includes(k) ? k : JOINT_WORDS[k] || null; };
  // A step as a model wrote it, read as a make, a do or a joint: {part: 'base', shape}, {name, shape}, {nut: {...}};
  // a joint as {type: 'hinge'}, {kind}, with parent/child, parts, from/to or a/b.
  const DO_WORDS = ['holes', 'hollow', 'cut', 'join', 'round', 'chamfer', 'pocket', 'row', 'around', 'mirror', 'studs', 'knurl', 'coil', 'ticks', 'groove'];
  // Steps put in the order their parts need: a part made on, between or through another comes after it, wherever the
  // model wrote it; everything else keeps its place.
  const neededOrder = (steps) => {
    const nameOf = (st) => (st && typeof st === 'object' ? st.make ?? ((st.shape !== undefined || st.type !== undefined) ? st.part ?? st.name : undefined) : undefined);
    const made = new Set(steps.map(nameOf).filter((n) => n !== undefined).map(String));
    const needs = (st) => { if (!st || typeof st !== 'object') return []; const on = st.on === undefined ? [] : [typeof st.on === 'string' ? st.on : st.on?.part]; return [...on, ...[].concat(st.between || []), ...(st.do !== undefined || (st.make !== undefined && DO_WORDS.includes(String(st.make).toLowerCase())) ? [st.part] : [])].filter((n) => n !== undefined && made.has(String(n))).map(String); };
    const out = [], done = new Set(), left = [...steps];
    while (left.length) {
      const i = left.findIndex((st) => needs(st).every((n) => done.has(n) || n === String(nameOf(st))));
      const st = left.splice(i >= 0 ? i : 0, 1)[0];
      out.push(st); if (nameOf(st) !== undefined) done.add(String(nameOf(st)));
    }
    return out;
  };
  const stepOf = (raw, said) => {
    if (!raw || typeof raw !== 'object') return raw || {};
    // An operation written as a make ({"make": "holes", "part": "plate", ...}) is that operation.
    if (raw.make !== undefined && raw.shape === undefined && raw.do === undefined && DO_WORDS.includes(String(raw.make).toLowerCase())) { said.push(`"make": "${raw.make}" read as "do": "${raw.make}"`); const { make, ...rest } = raw; return { ...rest, do: String(make).toLowerCase() }; }
    if (raw.make !== undefined || raw.do !== undefined || raw.study !== undefined || raw.target !== undefined) return raw;
    const pairOf = (o) => o.between ?? (o.parent !== undefined || o.child !== undefined ? [o.parent, o.child] : o.parts ?? (o.from !== undefined && o.to !== undefined ? [o.from, o.to] : o.a !== undefined && o.b !== undefined ? [o.a, o.b] : undefined));
    if (raw.joint !== undefined) return pairOf(raw) !== undefined && raw.between === undefined ? { ...raw, between: pairOf(raw) } : raw;
    const kind = jointWord(raw.type) || jointWord(raw.kind) || (raw.parent !== undefined && raw.child !== undefined && !raw.shape ? 'hinge' : null);
    if (kind && pairOf(raw) !== undefined) { said.push(`read as a ${kind} joint`); return { ...raw, joint: raw.type || raw.kind || kind, between: pairOf(raw) }; }
    const name = raw.part ?? raw.name ?? raw.id;
    if (name !== undefined && (raw.shape !== undefined || raw.type !== undefined)) { said.push(`read as making ${name}`); return { ...raw, make: name, shape: raw.shape ?? raw.type }; }
    const keys = Object.keys(raw);
    if (keys.length === 1 && raw[keys[0]] && typeof raw[keys[0]] === 'object' && !Array.isArray(raw[keys[0]])) { said.push(`read as making ${keys[0]}`); return { shape: keys[0], ...raw[keys[0]], make: raw[keys[0]].name ?? keys[0] }; }
    return raw;
  };
  // How far a part stands off the face of the part it was placed on (negative when set into it, as a screw is).
  const gapOf = (s, base, face) => {
    if (!s || !base) return null;
    const a = boundsOf(s), b = boundsOf(base), k = { top: 2, bottom: 2, left: 0, right: 0, front: 1, back: 1 }[face], up = ['top', 'right', 'back'].includes(face);
    return k === undefined ? null : up ? a.min[k] - b.max[k] : b.min[k] - a.max[k];
  };
  P.build = (spec) => {
    if (!spec || typeof spec !== 'object' || !Array.isArray(spec.steps) || !spec.steps.length) fail('the form needs steps: [{make, shape, ...}, ...]');
    const parts = new Map(), info = new Map(), relations = [], throughs = [], jointSteps = [], leave = {}, assumed = [], placedBy = new Map(), betweenOf = new Map();
    const at = (k) => `step ${k + 1}`;
    const names = (v) => (v === undefined || v === null ? [] : (Array.isArray(v) ? v : [v]).flatMap((x) => (typeof x === 'string' && !parts.has(x.trim()) ? x.split(/\s*(?:,|;|&|\band\b)\s*/) : [x])).map((x) => String(x).trim()).filter(Boolean));
    // A make placed at a list of points (four screw holes) is one part at each point, numbered.
    { const out = []; let spread = false; for (const st of spec.steps) { const offs = st && typeof st.on === 'object' && Array.isArray(st.on?.offset) && st.on.offset.length > 1 && st.on.offset.every((p) => Array.isArray(p) && (p.length === 2 || p.length === 3)) ? st.on.offset : null;
      if (st && st.make !== undefined && offs) { spread = true; offs.forEach((p, i) => out.push({ ...st, make: `${st.make} ${i + 1}`, on: { ...st.on, offset: [p[0], p[1], p[2] ?? 0] } })); continue; }
      if (st && st.make !== undefined && Array.isArray(st.at) && st.at.length > 1 && st.at.every((p) => Array.isArray(p) && (p.length === 2 || p.length === 3))) { spread = true; st.at.forEach((p, i) => { const copy = { ...st, make: `${st.make} ${i + 1}` }; if (st.on !== undefined) { delete copy.at; copy.on = { ...(typeof st.on === 'string' ? { part: st.on } : st.on), offset: [p[0], p[1], p[2] ?? 0] }; } else copy.at = p.length === 2 ? [p[0], p[1], 0] : p; out.push(copy); }); } else out.push(st); } if (spread) { assumed.push('a part placed at a list of points is made once at each point, numbered'); spec = { ...spec, steps: out }; } }
    { const ordered = neededOrder(spec.steps); if (ordered.some((st, i) => st !== spec.steps[i])) { assumed.push('steps put in the order their parts need (a part made on, between or through another comes after it)'); spec = { ...spec, steps: ordered }; } }
    spec.steps.forEach((given, k) => {
      const said = [], read = stepOf(given, said);
      if (said.length) assumed.push(`${at(k)}: ${said.join(', ')}`);
      // A part with no shape is the shape its fields describe: radius and height a cylinder, outer and inner a tube, size a box.
      if (read && read.make !== undefined && read.shape === undefined && read.do === undefined) { const f = read; const guess = f.teeth !== undefined ? 'gear' : (f.outer !== undefined && f.inner !== undefined) ? 'tube' : (f.bottom !== undefined && f.top !== undefined) ? 'cone' : (f.radius ?? f.r ?? f.diameter ?? f.d) !== undefined && (f.height ?? f.h ?? f.length ?? f.width) !== undefined ? 'cylinder' : (f.radius ?? f.r) !== undefined ? 'sphere' : f.size !== undefined ? 'box' : null; if (guess) { read.shape = guess; assumed.push(`${at(k)} (make ${read.make}): no shape given, read as a ${guess} from its fields`); } }
      if (read && read.make !== undefined && read.shape !== undefined) { const shape = shapeName(read.shape); if (shape !== read.shape) { assumed.push(`${at(k)} (make ${read.make}): shape "${read.shape}" read as ${shape}`); read.shape = shape; } }
      const raw = read;
      const st = raw && raw.make !== undefined ? fieldsOf(raw, assumed, `${at(k)} (make ${raw.make})`) : raw || {};
      // "on" with no part in it (null, none, ground) stands the part on the ground.
      if (st && st.on && typeof st.on === 'object' && !Array.isArray(st.on) && (st.on.part === null || st.on.part === undefined || /^(?:|none|null|ground|floor|nothing)$/i.test(String(st.on.part).trim()))) { delete st.on; assumed.push(`${at(k)}${st.make ? ` (make ${st.make})` : ''}: on names no part, so it stands on the ground`); }
      const here = (msg) => fail(`${at(k)}${st.make ? ` (make ${st.make})` : st.do ? ` (do ${st.do})` : st.joint ? ` (joint ${st.joint})` : ''}: ${msg}`);
      const need = (name, fn) => (parts.has(name) ? parts.get(name) : here(`there is no part "${name}" yet${parts.size ? ` (made so far: ${[...parts.keys()].map((n) => `"${n}"`).join(', ')})` : ''}; ${fn}`));
      const field = (key, test = (v) => typeof v === 'number' && isFinite(v) && v > 0) => (test(st[key]) ? st[key] : here(`${key} must be ${key === 'size' ? '[x, y, z]' : 'a number above 0'}, got ${JSON.stringify(st[key])}${WANTS[st.shape] ? `. A ${st.shape} takes ${WANTS[st.shape].join(', ')}${EXAMPLE[st.shape] ? `, such as ${EXAMPLE[st.shape]}` : ''}` : ''}`));
      // A point given as a part's name ("crank pin", or {part: "crank pin"}) is that part's centre as it stands, and said.
      const partPoint = (v, what) => {
        const named = typeof v === 'string' ? v : v && typeof v === 'object' && !Array.isArray(v) && typeof v.part === 'string' ? v.part : null;
        const hit = named && [...parts.keys()].find((n) => n.toLowerCase() === named.trim().toLowerCase());
        if (!hit) return null;
        const b = boundsOf(parts.get(hit).shape), c = b.min.map((m, i) => +((m + b.max[i]) / 2).toFixed(2));
        assumed.push(`${at(k)}: ${what} "${named}" read as the centre of ${hit}, [${c.join(', ')}]`);
        return c;
      };
      const n3 = (v, what) => (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number' && isFinite(x)) ? Array.from(v, Number) : partPoint(v, what) || here(`${what} must be [x, y, z], got ${JSON.stringify(v)}`));
      try {
        if (st.make !== undefined) {
          let name = String(st.make).trim();
          if (!name) here('give the part a name');
          // A second part of the same name (two bolts both called bolt) is numbered, and said.
          if (parts.has(name)) { let n = 2; while (parts.has(`${name} ${n}`)) n += 1; assumed.push(`${at(k)}: a second part called "${name}" is named "${name} ${n}"`); name = `${name} ${n}`; st.make = name; }
          if (NOT_HERE[st.shape]) here(`Solidline has no ${NOT_HERE[st.shape]}: use shape_build for that, or build it from simpler shapes`);
          let s, meta = {};
          const usual = [];
          // A round part given a size list ([diameter, height], or [w, d, h]) has its radius and height read from it, and said.
          if (['cylinder', 'pin', 'rod'].includes(st.shape) && st.radius === undefined && st.diameter === undefined && Array.isArray(st.size) && st.size.length >= 2 && st.size.every((v) => Number(v) > 0)) {
            const z = st.size.map(Number), d = z.length >= 3 ? Math.max(z[0], z[1]) : z[0];
            st.radius = +(d / 2).toFixed(2); st[st.shape === 'cylinder' ? 'height' : 'length'] = z.at(-1);
            usual.push(`radius ${st.radius} and ${st.shape === 'cylinder' ? 'height' : 'length'} ${z.at(-1)} from its size ${JSON.stringify(st.size)}`);
          }
          // A round part given only its radius is as tall as it is wide, a usual proportion, and said.
          if (['cylinder', 'cone', 'tube'].includes(st.shape) && st.height === undefined && typeof (st.radius ?? st.outer ?? st.bottom) === 'number') { st.height = +((st.radius ?? st.outer ?? st.bottom) * 2).toFixed(1); usual.push(`height ${st.height} (as tall as it is wide)`); }
          if (st.shape === 'pin' && st.length === undefined && typeof st.radius === 'number') { st.length = +(st.radius * 8).toFixed(1); usual.push(`length ${st.length} (eight times its radius)`); }
          if (['bolt', 'thread'].includes(st.shape) && st.diameter === undefined && st.size === undefined && typeof st.d !== 'number') { const bolt = [...info.values()].reverse().find((x) => x.step && ['bolt', 'thread', 'screw'].includes(x.step.shape) && typeof x.step.diameter === 'number'); st.diameter = bolt ? bolt.step.diameter : 6; usual.push(`diameter ${st.diameter} (${bolt ? `as ${bolt.step.make}` : 'M6, a usual size'})`); }
          if ((st.shape === 'gear' || st.shape === 'ring gear') && st.thick === undefined && st.module > 0) { st.thick = 5 * st.module; usual.push(`thick ${st.thick} (5 × module)`); }
          if (st.shape === 'fork' && st.height > 0) {
            if (st.gap === undefined) { const held = spec.steps.slice(k + 1).map((x) => stepOf(x, [])).find((x) => x && x.between !== undefined && names(x.between).includes(name)); const width = held ? (held.height ?? held.h ?? held.width ?? (Array.isArray(held.size) ? held.size[0] : undefined)) : undefined; st.gap = width > 0 ? width + 2 * P.CLEAR : st.height / 3; usual.push(`gap ${+st.gap.toFixed(2)} (${width > 0 ? `${held.make}'s width and a running gap each side` : 'a third of its height'})`); }
            if (st.arm === undefined) { st.arm = +(st.height / 6).toFixed(2); usual.push(`arm ${st.arm} (a sixth of its height)`); }
          }
          if (st.shape === 'nut' && st.diameter === undefined) { const bolt = [...info.values()].reverse().find((x) => x.step && ['bolt', 'thread', 'screw'].includes(x.step.shape)); const d = bolt ? bolt.step.diameter ?? (SIZES[String(bolt.step.size).toUpperCase()] || {}).d : undefined; if (d > 0) { st.diameter = d; usual.push(`diameter ${d} (its bolt's)`); } }
          if (st.shape === 'bolt' && st.length === undefined && st.diameter > 0) { const through = names(st.through).filter((n) => parts.has(n)); const long = through.length ? through.reduce((t, n) => { const b = boundsOf(parts.get(n).shape); return t + (b.max[2] - b.min[2]); }, 0) + st.diameter : 4 * st.diameter; st.length = +long.toFixed(1); usual.push(`length ${st.length} (${through.length ? 'through what it fastens' : '4 × its diameter'})`); }
          if (usual.length) assumed.push(`${at(k)} (make ${name}): took ${usual.join(', ')}`);
          switch (st.shape) {
            case 'box': { const [x, y, z] = n3(st.size, 'size'); s = P.box(x, y, z, { r: st.round || 0 }); break; }
            case 'mesh': { if (!st.mesh || !st.mesh.pos) here(`the ready-made part ${st.part || ''} was not made: ${st.meshProblem || 'its script did not run'}`); s = P.mesh(st.mesh.pos, st.mesh.tri); break; }
            case 'cylinder': case 'pin': case 'rod': s = P.cyl(field('radius'), field(st.height !== undefined || st.length === undefined ? (st.shape === 'cylinder' ? 'height' : st.height !== undefined ? 'height' : 'length') : 'length')); meta.axis = true; break;
            case 'sphere': s = P.ball(field('radius')).move(0, 0, -st.radius); break;
            case 'cone': s = P.cone(field('bottom', (v) => typeof v === 'number' && v >= 0), field('top', (v) => typeof v === 'number' && v >= 0), field('height')); break;
            case 'tube': s = P.tube(field('outer'), field('inner'), field('height')); break;
            case 'torus': s = shape('torus', { R: field('major'), r: field('minor') }); break;
            case 'turned': s = P.spin(st.outline || here('give outline: [[r, z], ...] from bottom to top'), st.degrees || 360); break;
            case 'extruded': s = P.extrude(P.poly(st.outline || here('give outline: [[x, y], ...]')), field('depth')); break;
            case 'along': {
              const sec = st.section || {}, prof = sec.circle ? P.circle(sec.circle[0] / 2) : sec.rect ? P.rect(sec.rect[0], sec.rect[1]) : sec.rounded ? P.rect(sec.rounded[0], sec.rounded[1], sec.rounded[2]) : sec.oval ? { profile: Array.from({ length: 32 }, (_, i) => [sec.oval[0] / 2 * Math.cos(i / 16 * Math.PI), sec.oval[1] / 2 * Math.sin(i / 16 * Math.PI)]) } : here('section is {circle: [d]}, {rect: [w, h]}, {oval: [w, h]} or {rounded: [w, h, r]}');
              const path = st.path || {};
              let pts = path.points;
              if (path.arc) { const { from, through, to } = path.arc; pts = arcThrough(n3(from, 'arc from'), n3(through, 'arc through'), n3(to, 'arc to')); }
              if (!Array.isArray(pts) || pts.length < 2) here('path is {points: [[x, y, z], ...]} or {arc: {from, through, to}}');
              s = P.sweep(prof, pts); break;
            }
            case 'stations': {
              const ax = st.axis || 'z', secs = st.sections || here('give sections: [{at, shape, size}, ...]');
              const levels = secs.map((c, i) => { const [w, h] = c.size || here(`section ${i + 1} needs size`), off = c.offset || [0, 0]; const pr = c.shape === 'circle' ? P.circle(w / 2) : c.shape === 'oval' ? { profile: Array.from({ length: 32 }, (_, j) => [w / 2 * Math.cos(j / 16 * Math.PI), (h ?? w) / 2 * Math.sin(j / 16 * Math.PI)]) } : P.rect(w, h ?? w, c.shape === 'rounded' ? Math.min(w, h ?? w) * 0.2 : 0); return [{ profile: pr.profile.map(([u, v]) => [u + off[0], v + off[1]]) }, c.at]; });
              s = P.loft(levels);
              if (ax === 'x') s = s.turn(0, 90, 0); else if (ax === 'y') s = s.turn(-90, 0, 0);
              break;
            }
            case 'gear': if (st.module === undefined) { const other = spec.steps.find((x) => x && x !== st && /gear/i.test(String(x.shape || '')) && Number(x.module) > 0); st.module = other ? Number(other.module) : 2; assumed.push(`${at(k)} (make ${name}): took module ${st.module} (${other ? `the module of ${other.make}, which it meshes with` : 'a usual size'})`); }
              s = P.gear(field('teeth'), field('module'), field('thick'), { bore: st.bore, meshes: st.meshes }); meta = { teeth: st.teeth, module: st.module }; break;
            case 'ring gear': case 'ringGear': s = P.ringGear(field('teeth'), field('module'), field('thick')); meta = { teeth: st.teeth, module: st.module, inside: true }; break;
            case 'rack': s = P.rack(field('teeth'), field('module'), field('thick'), field('height')); meta = { module: st.module }; break;
            case 'pulley': s = P.pulley(field('teeth'), field('width'), st.bore); meta = { teeth: st.teeth }; break;
            case 'fork': s = P.fork(field('gap'), field('arm'), field('height'), { depth: st.depth, hole: st.hole }); meta.axle = [0, 0, (st.hole || 0) + st.arm]; meta.hole = !!st.hole; if (!st.hole) meta.axle = [0, 0, st.height / 2]; break;
            case 'bearing': { const b = st.catalogue ? P.bearing(String(st.catalogue)) : P.bearing(field('outer'), field('inner'), field('width')); s = b.outer; meta.inner = b.inner; break; }
            case 'bolt': s = P.bolt(field('diameter'), field('length')); meta.axis = true; break;
            case 'nut': s = P.nut(field('diameter')); break;
            case 'thread': s = P.thread(field('diameter'), field('length'), { inside: st.inside }); meta.axis = true; break;
            case 'screw': s = (st.head === 'button' ? P.buttonScrew : P.socketScrew)(st.size || here("give size, such as 'M3'"), field('length')); meta.axis = true; break;
            case 'hex nut': case 'hexNut': s = P.hexNut(st.size || here("give size, such as 'M3'")); break;
            case 'washer': s = P.washer(st.size || here("give size, such as 'M3'")); break;
            case 'lead screw': case 'leadScrew': s = P.leadScrew(field('length')); meta.axis = true; break;
            case 'lead nut': case 'leadNut': s = P.leadNut(); break;
            case 'extrusion': s = P.extrusion(field('length'), st.profile || '2020'); break;
            case 'motor': s = P.nema(st.frame || 17, { length: st.length }); break;
            case 'servo': s = P.servo(st.kind || 'sg90'); break;
            case 'text': s = P.text(st.text || here('give text'), field('size'), field('depth')); break;
            case 'route': {
              const end = (e, what) => { const o2 = typeof e === 'string' ? { part: e } : e || {}; return [need(String(o2.part || here(`${what} needs a part`)), `make the part it ${what === 'from' ? 'starts' : 'ends'} at first`).shape, o2.at || o2.face || 'top', String(o2.part)]; };
              const [fa, fat, fname] = end(st.from, 'from'), [ta, tat, tname] = end(st.to, 'to');
              const via = [].concat(st.via || []).map((v) => { const o2 = typeof v === 'string' ? { part: v } : v; return [need(String(o2.part), 'make the parts it follows first').shape, o2.at || o2.face || 'top', String(o2.part)]; });
              const r = P.route(fa, fat, ta, tat, { radius: st.radius || 3, via: via.map(([sh, side]) => [sh, side]), clamps: st.clamps !== false, gap: st.gap });
              s = r.tube;
              meta.route = { ends: [fname, tname], via: via.map((v) => v[2]) };
              meta.clamps = r.clamps.map((c, i) => ({ shape: c, on: via[i][2] }));
              break;
            }
            case 'link': s = P.link(n3(st.from, 'from'), n3(st.to, 'to'), field('width'), field('thickness'), { hole: st.hole }); break;
            default: here(`shape "${st.shape}" is not known; shapes are box, cylinder, sphere, cone, tube, torus, turned, extruded, along, stations, route, pin, gear, ring gear, rack, pulley, fork, bearing, bolt, nut, thread, screw, hex nut, washer, lead screw, lead nut, extrusion, motor, servo, text, link`);
          }
          if (st.turn !== undefined) { const [rx, ry, rz] = n3(st.turn, 'turn'); s = s.turn(rx, ry, rz); }
          if (typeof st.on === 'string' && !parts.has(st.on) && names(st.on).length > 1) { assumed.push(`${at(k)} (make ${name}): on "${st.on}" read as on ${names(st.on)[0]}`); st.on = names(st.on)[0]; }
          // On a ground that was never made (base, floor, table): it stands on z = 0.
          { const ground = st.on === undefined ? null : String(typeof st.on === 'string' ? st.on : st.on.part); if (ground && !parts.has(ground) && /^(?:base|ground|floor|table|desk|world|origin)$/i.test(ground)) { assumed.push(`${at(k)} (make ${name}): there is no part ${ground}, so it stands on the ground`); delete st.on; } }
          // A face named by its axis (-x, +z, negative-y) is that face; "center" means centred on the part, as between.
          if (st.on !== undefined && typeof st.on === 'object' && st.on.face !== undefined) {
            const f0 = String(st.on.face).toLowerCase().replace(/\s+/g, ''), axisFace = { '-x': 'left', '+x': 'right', '-y': 'front', '+y': 'back', '-z': 'bottom', '+z': 'top', x: 'right', y: 'back', z: 'top' };
            const m = /^(negative|minus|neg|-)?-?(positive|plus|pos|\+)?-?([xyz])(-|\+)?$/.exec(f0);
            const mapped = m ? axisFace[`${m[1] || m[4] === '-' ? '-' : '+'}${m[3]}`] : { up: 'top', down: 'bottom', above: 'top', below: 'bottom', under: 'bottom', side: 'right', inside: 'center', middle: 'center', centre: 'center' }[f0];
            if (mapped && mapped !== 'center') { assumed.push(`${at(k)} (make ${name}): face "${st.on.face}" read as ${mapped}`); st.on = { ...st.on, face: mapped }; }
            else if (f0 === 'center' || mapped === 'center') { assumed.push(`${at(k)} (make ${name}): on ${st.on.part}'s centre read as centred on it`); st.between = st.on.part; delete st.on; }
          }
          if (st.on !== undefined) {
            const on = typeof st.on === 'string' ? { part: st.on } : st.on, face = String(on.face || 'top').toLowerCase();
            if (!FACES[face]) here(`face must be top, bottom, left, right, front or back, got ${on.face}`);
            const base = need(String(on.part), 'make the part it stands on first');
            // A gear or pulley is centred by its axis, not its outline (an odd number of teeth is lopsided).
            const axisOff = /gear|pulley/i.test(String(st.shape)) ? (() => { const b0 = boundsOf(s), c = b0.min.map((v, m) => (v + b0.max[m]) / 2), o = onShape(s, [0, 0, 0]), nf = normalOf(face), d = sub3(c, o); return sub3(d, nf.map((v) => v * dot3(d, nf))); })() : [0, 0, 0];
            s = P.place(s, FACES[face][0], base.shape, FACES[face][1], { shift: on.offset ? n3(Array.isArray(on.offset) && on.offset.length === 2 ? [...on.offset, 0] : on.offset, 'on offset') : [0, 0, 0] }).move(...axisOff);
            if (/^(?:screw|bolt)$/.test(String(st.shape)) && st.shape === 'screw') { const n = normalOf(face), seat = onShape(s, [0, 0, 0]), at0 = anchor(s, FACES[face][0]), d = dot3(sub3(at0, seat), n); s = s.move(n[0] * d, n[1] * d, n[2] * d); }
            relations.push({ kind: 'on', a: name, b: String(on.part), face, lift: on.offset ? Math.max(0, dot3(n3(Array.isArray(on.offset) && on.offset.length === 2 ? [...on.offset, 0] : on.offset, 'on offset'), normalOf(face))) : 0 });
            leave[name] = normalOf(face);
          }
          if (st.between !== undefined && !names(st.between).some((n) => parts.has(n) || !spec.steps.some((x) => x && String(x.make) === n && names(x.between || []).includes(String(name))))) assumed.push(`${at(k)} (make ${name}): between ${names(st.between).join(' and ')} left out, since ${names(st.between).length > 1 ? 'they are' : 'it is'} made between this part; it stays where it is`);
          if (st.between !== undefined && names(st.between).some((n) => parts.has(n) || !spec.steps.some((x) => x && String(x.make) === n && names(x.between || []).includes(String(name))))) {
            // Between a part made later that is itself between this one (a circle no order meets): that one is left out
            // here, and this part stays where it is; the later one is centred on it.
            const later = names(st.between).filter((n) => !parts.has(n) && spec.steps.some((x) => x && String(x.make) === n && names(x.between || []).includes(String(name))));
            if (later.length) assumed.push(`${at(k)} (make ${name}): between ${later.join(' and ')} left out, since ${later.length > 1 ? 'they are' : 'it is'} made between this part; it stays where it is`);
            const list = names(st.between).filter((n) => !later.includes(n)), mid = anchor(s, 'center');
            for (const n of list) need(n, 'make the parts it goes between first');
            betweenOf.set(name, list);
            const fi = list.length === 1 ? info.get(list[0]) : null;
            if (fi && fi.axle) {
              const fork = parts.get(list[0]), goal = onShape(fork.shape, fi.axle);
              s = s.move(goal[0] - mid[0], goal[1] - mid[1], goal[2] - mid[2]);
              leave[name] = scale3(unit3(sub3(onShape(fork.shape, [0, 0, 0]), onShape(fork.shape, [0, 0, 1]))), 1);
            } else {
              const centres = list.map((n) => anchor(parts.get(n).shape, 'center')), goal = [0, 1, 2].map((m) => centres.reduce((t, c) => t + c[m], 0) / centres.length);
              s = s.move(goal[0] - mid[0], goal[1] - mid[1], goal[2] - mid[2]);
              assumed.push(`${at(k)} (make ${name}): between ${list.join(' and ')} read as centred ${list.length === 1 ? `on ${list[0]}` : 'midway between them'}`);
            }
            for (const n of list) relations.push({ kind: 'between', a: name, b: n });
          }
          const throughList = names(st.through).filter((n) => parts.has(n));
          if (throughList.length && meta.axis && st.on === undefined && st.at === undefined && st.between === undefined) {
            const axis = unit3(sub3(onShape(s, [0, 0, 1]), onShape(s, [0, 0, 0]))), k3 = axis.map(Math.abs).indexOf(Math.max(...axis.map(Math.abs)));
            const boxes = throughList.map((n) => boundsOf(parts.get(n).shape)), lo = [0, 1, 2].map((m) => Math.max(...boxes.map((b) => b.min[m]))), hi = [0, 1, 2].map((m) => Math.min(...boxes.map((b) => b.max[m])));
            const from = Math.min(...boxes.map((b) => b.min[k3])), to = Math.max(...boxes.map((b) => b.max[k3]));
            const goal = [0, 1, 2].map((m) => (lo[m] + hi[m]) / 2), mid = anchor(s, 'center'); void from; void to;
            s = s.move(goal[0] - mid[0], goal[1] - mid[1], goal[2] - mid[2]);
            assumed.push(`${at(k)} (make ${name}): put through ${throughList.join(' and ')} where they meet, at (${goal.map((v) => +v.toFixed(1)).join(', ')})`);
          }
          if (st.at !== undefined) {
            const [x, y, z] = n3(st.at, 'at');
            if (st.on !== undefined && !st.between) {
              // On a face, at says where on it: its middle goes there along the face, and it stays against the face.
              const face = String((typeof st.on === 'string' ? 'top' : st.on.face) || 'top').toLowerCase(), k2 = { top: 2, bottom: 2, left: 0, right: 0, front: 1, back: 1 }[face], mid = anchor(s, 'center');
              const d = [x - mid[0], y - mid[1], z - mid[2]]; d[k2] = 0;
              s = s.move(d[0], d[1], d[2]);
              assumed.push(`${at(k)} (make ${name}): at ${JSON.stringify([x, y, z])} read as where on ${typeof st.on === 'string' ? st.on : st.on.part}'s ${face} it sits`);
            } else s = s.move(x, y, z);
          }
          parts.set(name, { name, shape: s });
          if (st.on !== undefined && !st.between) { const rel = { on: String(typeof st.on === 'string' ? st.on : st.on.part), face: String((typeof st.on === 'string' ? 'top' : st.on.face) || 'top').toLowerCase() }; rel.gap0 = gapOf(s, parts.get(rel.on)?.shape, rel.face); placedBy.set(name, rel); }
          info.set(name, { ...meta, step: st, k });
          if (meta.axis && /^(?:pin|rod|bolt|thread|screw|lead screw|leadScrew)$/.test(String(st.shape))) leave[name] = unit3(sub3(onShape(s, [0, 0, 1]), onShape(s, [0, 0, 0])));
          if (meta.clamps) meta.clamps.forEach((c, i) => { const cn = `${name} clamp ${i + 1}`; parts.set(cn, { name: cn, shape: c.shape }); info.set(cn, { k }); relations.push({ kind: 'on', a: cn, b: c.on }); });
          if (meta.route) relations.push({ kind: 'route', a: name, ends: meta.route.ends, via: [...meta.route.via, ...(meta.clamps || []).map((_, i) => `${name} clamp ${i + 1}`)] });
          if (meta.inner) { const inner = `${name} inner`; parts.set(inner, { name: inner, shape: moveLike(meta.inner, s) }); info.set(inner, { k }); relations.push({ kind: 'on', a: inner, b: name }); }
          if (st.through !== undefined) {
            const list = names(st.through);
            // A part made later may be named: holes are cut once every part is made.
            for (const t of list) { if (!spec.steps.some((x) => x && String(x.make) === t)) need(t, 'make the parts it goes through first'); throughs.push({ pin: name, part: t, k }); relations.push({ kind: 'through', a: name, b: t }); }
          }
        } else if (st.do !== undefined) {
          const op = String(st.do);
          if (NOT_HERE[op]) here(`Solidline has no ${NOT_HERE[op]}: use shape_build for that`);
          // A step that names no part works on the part made last (a cut written just after the part it cuts), and says so.
          const one = (key = 'part') => {
            const named = st[key] ?? (key === 'from' ? st.part : key === 'part' ? st.from : undefined);
            if (named !== undefined && named !== null && String(named).trim()) return need(String(named), 'make it first');
            const last = [...info.entries()].reverse().find(([, x]) => x.step && x.step.make !== undefined)?.[0];
            if (!last) here(`give ${key}: the part it works on`);
            assumed.push(`${at(k)} (do ${op}): no ${key} was named, so it works on ${last}, the part made last`);
            return need(last, 'make it first');
          };
          const swap = (name, s) => parts.set(name, { ...parts.get(name), shape: s });
          switch (op) {
            case 'hollow': { const p = one(), open = [].concat(st.open || []).map((f) => String(f).toLowerCase()); if (open.some((f) => !['top', 'bottom'].includes(f)) || open.length > 1) here('Solidline opens a hollow part at its top or its bottom, one of them'); swap(p.name, P.shell(p.shape, field('wall'), { open: open[0] })); break; }
            case 'cut': { const p = one('from'), w = [].concat(st.with || here('give with: [parts to cut away]')).map((n) => need(String(n), 'make it first')); swap(p.name, P.cut(p.shape, ...w.map((x) => { const c = moved(x.shape, I, [0, 0, 0]); c.label = x.name; return c; }))); for (const x of w) parts.delete(x.name); break; }
            case 'join': { const list = [].concat(st.parts || here('give parts: [...] to join')).map((n) => need(String(n), 'make it first')), into = String(st.into || list[0].name); for (const x of list) parts.delete(x.name); parts.set(into, { name: into, shape: P.join(...list.map((x) => x.shape)) }); info.set(into, info.get(list[0].name) || { k }); for (const r of relations) { if (list.some((x) => x.name === r.a)) r.a = into; if (list.some((x) => x.name === r.b)) r.b = into; } break; }
            case 'round': case 'chamfer': { const p = one(); if (st.where && st.where !== 'all') here(`Solidline ${op === 'round' ? 'rounds' : 'bevels'} every outside edge: give where "all" or leave it out`); swap(p.name, op === 'round' ? P.fillet(p.shape, field('radius')) : P.chamfer(p.shape, field('size'))); break; }
            case 'holes': {
              const p = one(), b = boundsOf(p.shape), face = String(st.face || 'top').toLowerCase(), d = field('diameter');
              if (!FACES[face]) here('face must be top, bottom, left, right, front or back');
              // Where the holes go, however it was written: one point [x, y], a list of points, 0 or "center" for the middle,
              // or points as {x, y}; each read as [u, v] across the face.
              const spot = (v) => (Array.isArray(v) ? [Number(v[0]) || 0, Number(v[1]) || 0] : v && typeof v === 'object' ? [Number(v.x ?? v.u) || 0, Number(v.y ?? v.v) || 0] : [0, 0]);
              if (st.at !== undefined && st.at !== null && !(Array.isArray(st.at) && st.at.length && st.at.every((x) => Array.isArray(x) || (x && typeof x === 'object')))) {
                const was = JSON.stringify(st.at);
                st.at = Array.isArray(st.at) && st.at.length >= 2 && st.at.every((x) => typeof x === 'number') ? [st.at] : [[0, 0]];
                assumed.push(`do holes on ${st.part || st.from || "the part"}: at ${was} read as ${JSON.stringify(st.at)}`);
              }
              if (Array.isArray(st.at)) st.at = st.at.map(spot);
              const spots = st.at ? st.at : st.grid ? Array.from({ length: st.grid.count[0] * st.grid.count[1] }, (_, i) => [((i % st.grid.count[0]) - (st.grid.count[0] - 1) / 2) * st.grid.spacing[0], (Math.floor(i / st.grid.count[0]) - (st.grid.count[1] - 1) / 2) * st.grid.spacing[1]]) : st.around ? Array.from({ length: st.around.count }, (_, i) => [st.around.radius * Math.cos(i / st.around.count * 2 * Math.PI), st.around.radius * Math.sin(i / st.around.count * 2 * Math.PI)]) : [[0, 0]];
              const k = { top: 2, bottom: 2, left: 0, right: 0, front: 1, back: 1 }[face], sign = ['top', 'right', 'back'].includes(face) ? 1 : -1;
              const deep = st.depth === 'through' || st.depth === undefined ? b.max[k] - b.min[k] + 2 : field('depth');
              const [u, v] = [0, 1, 2].filter((m) => m !== k), mid = b.min.map((x, m) => (x + b.max[m]) / 2);
              const cutters = spots.map(([du, dv]) => { const c = mid.slice(); c[u] += du; c[v] += dv; c[k] = sign > 0 ? b.max[k] + 1 - deep : b.min[k] - 1; const cyl = P.cyl(d / 2, deep + 1); return (k === 2 ? cyl : k === 0 ? cyl.turn(0, 90, 0) : cyl.turn(-90, 0, 0)).move(c[0], c[1], c[2]); });
              swap(p.name, P.cut(p.shape, ...cutters)); break;
            }
            case 'row': { const p = one(), sp = n3(st.spacing, 'spacing'); if (st.separate) { for (let i = 1; i < field('count'); i++) parts.set(`${p.name}_${i + 1}`, { name: `${p.name}_${i + 1}`, shape: p.shape.move(sp[0] * i, sp[1] * i, sp[2] * i) }); } else swap(p.name, P.row(p.shape, field('count'), sp)); break; }
            case 'around': { const p = one(); if ((st.axis || 'z') !== 'z') here('Solidline copies around the z axis'); swap(p.name, P.ring(p.shape, field('count'), st.radius || 0)); break; }
            case 'mirror': { const p = one(), pl = String(st.plane || 'yz').toLowerCase(), axis = { yz: 'x', xz: 'y', xy: 'z' }[pl] || here('plane is yz, xz or xy'); const m = P.mirror(p.shape, axis); if (st.separate) parts.set(`${p.name}_2`, { name: `${p.name}_2`, shape: m }); else swap(p.name, st.keep === false ? m : P.join(p.shape, m)); break; }
            case 'text': { const p = one(), b = boundsOf(p.shape); if ((st.face || 'top') !== 'top') here('Solidline writes on the top face'); const t = P.text(String(st.text || here('give text')), field('size'), field('depth')), tb = boundsOf(t), mid = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2]; const placed = t.move(mid[0] - (tb.min[0] + tb.max[0]) / 2, mid[1] - (tb.min[1] + tb.max[1]) / 2, st.raised === false ? b.max[2] - st.depth : b.max[2]); swap(p.name, st.raised === false ? P.cut(p.shape, placed.move(0, 0, 0.01)) : P.join(p.shape, placed)); break; }
            case 'pocket': {
              const p = one(), b = boundsOf(p.shape), face = String(st.face || 'top').toLowerCase(), k = { top: 2, bottom: 2, left: 0, right: 0, front: 1, back: 1 }[face];
              if (k === undefined) here('face must be top, bottom, left, right, front or back');
              const deep = field('depth'), sign = ['top', 'right', 'back'].includes(face) ? 1 : -1, [u, v] = [0, 1, 2].filter((m) => m !== k), [du, dv] = st.at || [0, 0];
              const tool = st.diameter ? P.cyl(st.diameter / 2, deep + 1) : P.box(...(Array.isArray(st.size) && st.size.length === 2 ? [st.size[0], st.size[1]] : here('give size [w, d] or diameter')), deep + 1, { r: st.round || 0 });
              const c = b.min.map((x, m) => (x + b.max[m]) / 2); c[u] += du; c[v] += dv; c[k] = sign > 0 ? b.max[k] - deep : b.min[k] - 1;
              const placed = (k === 2 ? tool : k === 0 ? tool.turn(0, 90, 0) : tool.turn(-90, 0, 0)).move(c[0], c[1], c[2]);
              if (st.name) placed.label = String(st.name);
              swap(p.name, P.cut(p.shape, placed)); break;
            }
            case 'knurl': case 'coil': case 'ticks': case 'groove': { const p = one(); swap(p.name, P[op](p.shape, st)); break; }
            case 'studs': { const p = one(), b = boundsOf(p.shape), g = st.grid || { count: [1, 1], spacing: [0, 0] }, stud = P.cyl(field('diameter') / 2, field('height')); swap(p.name, P.join(p.shape, P.grid(stud, g.count[0], g.count[1], g.spacing[0], g.spacing[1]).move((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, b.max[2]))); break; }
            default: here(`operation "${op}" is not known; Solidline does hollow, cut, join, round, chamfer, holes, pocket, row, around, mirror, text, studs, knurl, coil, ticks and groove`);
          }
        } else if (st.joint !== undefined) jointSteps.push({ st, k, here });
        else if (st.study !== undefined) P.study(String(st.study), st.drive, { frames: st.frames, loop: st.loop });
        else if (st.target !== undefined) P.target(String(st.target), String(st.metric || here('give metric')), { min: st.min, max: st.max });
        else here('a step is {make: ...}, {do: ...}, {joint: ...}, {study: ...} or {target: ...}');
      } catch (e) { if (/^step \d+/.test(e.message)) throw e; here(e.message); }
    });

    // Joints: hinges and slides between two parts (parent first); a hinge with no origin turns about the pin that goes
    // through both. Couplings name the two parts and find their joints.
    const jointOf = new Map();
    const pinBetween = (a, b) => throughs.map((t) => t.pin).find((p) => throughs.some((t) => t.pin === p && t.part === a) && throughs.some((t) => t.pin === p && t.part === b)) || [a, b].find((p) => throughs.some((t) => t.pin === p && t.part === (p === a ? b : a)));
    const couplingKind = (st) => ['gear', 'belt', 'screw', 'rack'].includes(jointWord(st.joint) || String(st.joint).toLowerCase());
    // Two gears placed at the distance they mesh at, with no gear joint between them: they are joined, and said.
    if (!jointSteps.some(({ st }) => couplingKind(st))) {
      const gears = [...info.entries()].filter(([n, i]) => Number(i.teeth) > 0 && Number(i.module) > 0 && !i.inside && parts.has(n)).map(([n, i]) => ({ n, i, c: onShape(parts.get(n).shape, [0, 0, 0]), ax: unit3(sub3(onShape(parts.get(n).shape, [0, 0, 1]), onShape(parts.get(n).shape, [0, 0, 0]))) }));
      for (let a = 0; a < gears.length; a++) for (let b = a + 1; b < gears.length; b++) {
        const A = gears[a], B = gears[b];
        if (Number(A.i.module) !== Number(B.i.module) || Math.abs(dot3(A.ax, B.ax)) < 0.99) continue;
        const d = sub3(B.c, A.c), along = dot3(d, A.ax), apart = Math.hypot(...sub3(d, A.ax.map((v) => v * along))), want = Number(A.i.module) * (Number(A.i.teeth) + Number(B.i.teeth)) / 2;
        const onlyPair = gears.length === 2;
        if ((Math.abs(along) < Math.max(Number(A.i.step?.thick) || 0, 5) && Math.abs(apart - want) < Number(A.i.module) * 0.6) || onlyPair) {
          const k = spec.steps.length; assumed.push(Math.abs(apart - want) < Number(A.i.module) * 0.6 ? `${A.n} and ${B.n} sit where they mesh, so they are joined as gears` : `${A.n} and ${B.n} are the only gears, so they are joined as gears; they are ${+apart.toFixed(1)} mm apart and mesh at ${+want.toFixed(1)}, so move one`);
          jointSteps.push({ st: { joint: 'gear', between: [A.n, B.n] }, k, here: (m) => fail(`gears ${A.n} and ${B.n}: ${m}`) });
        }
      }
    }
    jointSteps.sort((a, b) => Number(couplingKind(a.st)) - Number(couplingKind(b.st)) || a.k - b.k);
    for (const { st, k, here } of jointSteps) {
      try {
        // A joint naming only the part that moves hangs it from the part it is on or between.
        const one = names(st.between).length === 1 ? names(st.between)[0] : names(st.between).length === 0 ? String(st.part ?? st.child ?? st.name ?? '') : null;
        const holder = one ? placedBy.get(one)?.on ?? betweenOf.get(one)?.[0] : null;
        if (one && holder && parts.has(one)) { assumed.push(`${at(k)}: joint for ${one} hung from ${holder}, the part it is on`); st.between = [holder, one]; }
        const said = String(st.joint).toLowerCase().trim(), kind = jointWord(said) || said, listed = names(st.between), pair = listed.length === 2 ? listed : here(`between is [the part it hangs from, the part that moves]${listed.length ? `; got ${listed.join(', ')}` : ''}`);
        for (const n of pair) if (!parts.has(n)) here(`there is no part "${n}" (the parts are ${[...parts.keys()].map((x) => `"${x}"`).join(', ')})`);
        if (kind !== said) assumed.push(`${at(k)}: joint "${said}" read as ${kind}`);
        if ((kind === 'hinge' || kind === 'slide') && motion.joints.some((j) => j.child === pair[1] && j.kind !== 'fix')) { assumed.push(`${at(k)}: ${pair[1]} already turns on ${motion.joints.find((j) => j.child === pair[1]).parent}; this second ${kind} in ${pair[0]} is the same axis held at its other end, so it was left out`); continue; }
        if (kind === 'hinge' || kind === 'slide') {
          const pin = pinBetween(pair[0], pair[1]);
          let axis = typeof st.axis === 'string' ? AXES[st.axis.toLowerCase()] || here('axis is x, y, z or [x, y, z]') : st.axis;
          let origin = st.origin || st.at;
          // A shaft, axle or pin that is itself the moving part turns about its own length.
          const childStep = info.get(pair[1])?.step;
          if (!pin && (!axis || !origin) && /pin|axle|shaft|rod|cylinder|tube|spindle|bolt/i.test(`${childStep?.shape || ''} ${pair[1]}`)) { const cs = parts.get(pair[1]).shape, lo0 = onShape(cs, [0, 0, 0]), hi0 = onShape(cs, [0, 0, 1]); axis = axis || unit3(sub3(hi0, lo0)); if (!origin) { const b1 = boundsOf(cs); origin = b1.min.map((v, m) => (v + b1.max[m]) / 2); } }
          if (pin && (!axis || !origin)) { const s = parts.get(pin).shape, lo = onShape(s, [0, 0, 0]), hi = onShape(s, [0, 0, 1]); axis = axis || unit3(sub3(hi, lo)); if (!origin) { const b = boundsOf(s); origin = b.min.map((v, m) => (v + b.max[m]) / 2); } }
          const name = String(st.name || pair[1]);
          // A pin through both: it turns with neither, so it is fixed to the first part.
          joint(kind, name, pair[0], pair[1], { at: origin ? pointOf(origin) || origin : null, axis: axis || undefined, limits: st.limits, home: st.home });
          jointOf.set(pair[1], name);
          if (pin && pin !== pair[0] && pin !== pair[1] && !motion.joints.some((j) => j.child === pin)) joint('fix', `fix ${pin}`, pair[0], pin, {});
        } else if (kind === 'fixed') { joint('fix', `fix ${pair[1]}`, pair[0], pair[1], {}); }
        else if (['gear', 'belt', 'screw', 'rack'].includes(kind)) {
          // A gear made on a shaft turns with the shaft: it takes the joint of the part it rides on.
          const ridden = (n) => {
            const up = (m) => motion.joints.find((j) => j.kind === 'fix' && j.child === m)?.parent ?? placedBy.get(m)?.on ?? (betweenOf.get(m)?.length === 1 ? betweenOf.get(m)[0] : undefined);
            for (let m = n, hop = 0; m && hop < 8; m = up(m), hop += 1) if (jointOf.has(m)) { if (m !== n) assumed.push(`${at(k)} (${kind}): ${n} turns with ${m}, the part it is on`); return jointOf.get(m); }
            // Else it turns with the hinged part it sits round: the same axis, through the same point.
            const sh = parts.get(n)?.shape; if (!sh) return null;
            const lo = onShape(sh, [0, 0, 0]), ax = unit3(sub3(onShape(sh, [0, 0, 1]), lo));
            // A gear on a shaft that sits between two parts, neither with a hinge: the shaft turns in them about its own axis.
            // A shaft named itself in the joint, held between parts or on one, turns in them the same way.
            const selfHeld = (betweenOf.get(n)?.length > 1 || (placedBy.has(n) && !betweenOf.has(n))) && !motion.joints.some((j) => j.child === n);
            const shaft = selfHeld ? n : betweenOf.get(n)?.length === 1 ? betweenOf.get(n)[0] : null, holders = shaft ? betweenOf.get(shaft) || [placedBy.get(shaft)?.on].filter(Boolean) : [];
            if (shaft && holders.length && !jointOf.has(shaft) && !motion.joints.some((j) => j.child === shaft)) {
              const ss = parts.get(shaft).shape, holdersOf = selfHeld ? (betweenOf.get(n) || [placedBy.get(n)?.on]) : holders, b0 = boundsOf(ss), mid0 = b0.min.map((v, m) => (v + b0.max[m]) / 2), sax = unit3(sub3(onShape(ss, [0, 0, 1]), onShape(ss, [0, 0, 0])));
              joint('hinge', shaft, String(holdersOf[0]), shaft, { at: mid0, axis: sax });
              jointOf.set(shaft, shaft);
              assumed.push(`${at(k)} (${kind}): ${shaft} turns in ${holdersOf.join(' and ')} about its own axis${shaft === n ? '' : `, and ${n} with it`}; give ${shaft} a hinge to change it`);
              return shaft;
            }
            for (const [child, name] of jointOf) { const j = motion.joints.find((x) => x.name === name); if (!j?.at || !j.axis || j.kind !== 'hinge') continue; const a = unit3(j.axis), d = sub3(lo, j.at), off = Math.hypot(...sub3(d, a.map((v) => v * dot3(d, a)))); if (Math.abs(dot3(a, ax)) > 0.99 && off < 1) { assumed.push(`${at(k)} (${kind}): ${n} turns with ${child}, on the same axis`); return name; } }
            return null;
          };
          const [ja, jb] = pair.map((n) => ridden(n) || here(`"${n}" turns on no hinge or slide yet: give it a hinge, or make it on a part that has one`));
          // A joint may name the shafts: its teeth and shapes are the gears that ride on them.
          const gearOf = (n) => (info.get(n)?.teeth ? n : [...info.keys()].find((g) => info.get(g)?.teeth && ((betweenOf.get(g) || [])[0] === n || placedBy.get(g)?.on === n || motion.joints.some((j) => j.kind === 'fix' && j.child === g && j.parent === n))) || n);
          const [ga, gb] = pair.map(gearOf), ia = info.get(ga) || {}, ib = info.get(gb) || {};
          if (kind === 'gear' && !(ia.inside || ib.inside)) {
            // Two upright gears side by side: the second turns so its gaps take the first one's teeth.
            const A = parts.get(ga).shape, B = parts.get(gb).shape, za = Number(st.teeth?.[0] || ia.teeth), zb = Number(st.teeth?.[1] || ib.teeth);
            const ca = onShape(A, [0, 0, 0]), cb = onShape(B, [0, 0, 0]), ua = sub3(onShape(A, [0, 0, 1]), ca), ub = sub3(onShape(B, [0, 0, 1]), cb);
            if (za > 0 && zb > 0 && Math.abs(unit3(ua)[2]) > 0.99 && Math.abs(unit3(ub)[2]) > 0.99) {
              const sa = Math.sign(ua[2]), sb = Math.sign(ub[2]), xa = sub3(onShape(A, [1, 0, 0]), ca), xb = sub3(onShape(B, [1, 0, 0]), cb);
              // A gear made with meshes already turns its teeth half a tooth inside its own frame.
              const half = (inf, z) => (inf.step?.meshes && z % 2 === 0 ? Math.PI / z : 0);
              const toB = Math.atan2(cb[1] - ca[1], cb[0] - ca[0]), alpha = za * (sa * (toB - Math.atan2(xa[1], xa[0])) - half(ia, za));
              const now = zb * (sb * (toB + Math.PI - Math.atan2(xb[1], xb[0])) - half(ib, zb)), pitch = 2 * Math.PI / zb;
              let turn = (sb * (now - (Math.PI - alpha)) / zb) % pitch; if (turn > pitch / 2) turn -= pitch; if (turn < -pitch / 2) turn += pitch;
              const m = Number(ia.module || ib.module), apart = Math.hypot(cb[0] - ca[0], cb[1] - ca[1]), want = m * (za + zb) / 2 + P.CLEAR;
              if (m > 0 && Math.abs(apart - want) > 0.05 && Math.abs(apart - want) < m * 2) assumed.push(`${at(k)} (gear): ${pair[0]} and ${pair[1]} are ${+apart.toFixed(2)} mm apart, centre to centre; gears of module ${m} with ${za} and ${zb} teeth run at ${+want.toFixed(2)} (with ${P.CLEAR} mm of play): move ${pair[1]}${placedBy.has(pair[1]) || motion.joints.some((j) => j.child === pair[1]) ? ' and the shaft it is on' : ''} ${+(want - apart).toFixed(2)} mm ${want > apart ? 'farther from' : 'closer to'} ${pair[0]}`);
              if (Math.abs(turn) > 1e-4) { parts.get(gb).shape = B.turn(0, 0, turn * 180 / Math.PI); assumed.push(`${at(k)} (gear): ${gb} turned ${(turn * 180 / Math.PI).toFixed(1)}° so its teeth mesh with ${ga}'s`); }
            }
          }
          if (kind === 'gear') P.gears(ja, jb, st.teeth?.[0] || ia.teeth || here('give teeth: [first, second]'), st.teeth?.[1] || ib.teeth || here('give teeth: [first, second]'), { inside: !!(ia.inside || ib.inside) });
          else if (kind === 'belt') P.belt(ja, jb, st.teeth?.[0] || ia.teeth || here('give teeth: [first, second]'), st.teeth?.[1] || ib.teeth || here('give teeth: [first, second]'));
          else if (kind === 'screw') P.screwDrive(ja, jb, st.lead || P.LEAD);
          else P.rackDrive(ja, jb, st.radius || (ia.teeth && ia.module ? (ia.teeth * ia.module) / 2 : here('give radius, the gear\'s pitch radius')));
        } else here(`joint "${said}" is not known; joints are hinge (also pivot, swivel), slide (also linear), fixed, gear, belt, screw or rack`);
      } catch (e) { if (/^step \d+/.test(e.message)) throw e; here(e.message); }
    }
    for (const [name, { on, face, gap0 }] of placedBy) {
      if (!parts.has(name) || !parts.has(on) || gap0 === null) continue;
      const k = { top: 2, bottom: 2, left: 0, right: 0, front: 1, back: 1 }[face], up = ['top', 'right', 'back'].includes(face);
      const gap = gapOf(parts.get(name).shape, parts.get(on).shape, face), change = gap - gap0;
      if (Math.abs(change) > 0.01 && Math.abs(change) < 1e4) {
        const d = [0, 0, 0]; d[k] = up ? -change : change;
        // It takes along every part placed on it (a bearing's inner ring, a lamp on its arm).
        const carried = new Set([name]);
        for (let grew = true; grew;) { grew = false; for (const r of relations) if ((r.kind === 'on' || r.kind === 'between') && carried.has(r.b) && !carried.has(r.a) && r.a !== on) { carried.add(r.a); grew = true; } }
        for (const n of carried) if (parts.has(n)) parts.set(n, { ...parts.get(n), shape: parts.get(n).shape.move(d[0], d[1], d[2]) });
        assumed.push(`${name} was put back against ${on}'s ${face} after ${on} changed${carried.size > 1 ? `, with ${[...carried].slice(1).join(', ')}` : ''}`);
      }
    }
    // A part made on another moves with it, unless a joint already moves it (or it carries the other).
    const parentOf = (n) => motion.joints.find((j) => j.child === n)?.parent;
    const above = (a, b) => { for (let at = parentOf(b), guard = 0; at && guard < 99; at = parentOf(at), guard++) if (at === a) return true; return false; };
    for (const r of relations) if ((r.kind === 'on' || r.kind === 'between') && parts.has(r.a) && parts.has(r.b) && !parentOf(r.a) && !above(r.a, r.b) && r.a !== r.b) joint('fix', `fix ${r.a}`, r.b, r.a, {});
    // Holes for what goes through: a part that turns on the pin gets a running gap, one fixed to it a tight fit.
    for (const { pin, part, k } of throughs) {
      const pi = info.get(pin), loose = jointOf.has(part) || jointOf.has(pin);
      let cutter = parts.get(pin).shape;
      if (loose && pi?.axis) cutter = pinCutter(pi.step, cutter) || cutter;
      cutter = moved(cutter, I, [0, 0, 0]); cutter.label = pin; cutter.through = true;
      parts.set(part, { ...parts.get(part), shape: P.cut(parts.get(part).shape, cutter) });
    }
    const materials = spec.materials || {};
    const list = [...parts.values()].map((p) => { const m = materials[p.name] || {}, preset = String(m.preset || '').toLowerCase(), mat = PRESETS[preset] || (P.MATERIALS[preset] ? preset : ''); return P.part(p.name, p.shape, { material: mat || undefined, colour: m.color }); });
    list.relations = relations;
    list.assumed = assumed;
    list.leave = leave;
    list.order = [...parts.keys()];
    return list;
  };
  // The same pin made a running gap larger, wherever it was placed, to cut the hole it turns in.
  const pinCutter = (st, pin) => {
    const own = st.radius || (st.diameter ? st.diameter / 2 : 0) || (st.size && SIZES[String(st.size).toUpperCase()] ? SIZES[String(st.size).toUpperCase()].d / 2 : 0), r = own + P.CLEAR, h = (st.height ?? st.length ?? 0) + 2;
    if (!own || !h) return null;
    const c = P.cyl(r, h), q = app(pin.R, [0, 0, /screw/.test(String(st.shape)) ? -(h - 1) : -1]);
    c.R = pin.R; c.t = [pin.t[0] + q[0], pin.t[1] + q[1], pin.t[2] + q[2]];
    return c;
  };
  const onShape = (s, p) => { const q = app(s.R, p); return [q[0] + s.t[0], q[1] + s.t[1], q[2] + s.t[2]]; };
  const moveLike = (inner, outer) => { const n = shape(inner.kind, inner.a, inner.kids); n.R = outer.R; n.t = outer.t.slice(); return n; };
  const arcThrough = (a, b, c) => {
    const ab = sub3(b, a), ac = sub3(c, a), nrm = cross3(ab, ac), n2 = dot3(nrm, nrm);
    if (n2 < 1e-12) return [a, b, c];
    const centre = a.map((v, m) => v + (cross3(nrm, ab)[m] * dot3(ac, ac) + cross3(ac, nrm)[m] * dot3(ab, ab)) / (2 * n2));
    const r = Math.hypot(...sub3(a, centre)), u = unit3(sub3(a, centre)), w = unit3(cross3(unit3(nrm), u));
    const ang = (p) => { const d = sub3(p, centre); let t = Math.atan2(dot3(d, w), dot3(d, u)); if (t < 0) t += 2 * Math.PI; return t; };
    const tb = ang(b), tc = ang(c), end = tb <= tc ? tc : tc - 2 * Math.PI, n = Math.max(8, Math.ceil(Math.abs(end) / (Math.PI / 30)));
    return Array.from({ length: n + 1 }, (_, i) => { const t = (end * i) / n; return centre.map((v, m) => v + r * (Math.cos(t) * u[m] + Math.sin(t) * w[m])); });
  };
  return P;
}
if (typeof module !== 'undefined') module.exports = { ModelKit, PartKit };
